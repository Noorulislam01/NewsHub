import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import ePub from 'epubjs';
import { supabase } from '../../shared/supabase/client.js';
import { apiUrl } from '../../shared/apiBase.js';
import { getUserGeminiKey } from '../../shared/aiKey.js';
import MarkdownText from '../../shared/MarkdownText.jsx';

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// pdf.js starts a private worker thread for each document and shuts it down together with
// that document, so every book opened had to load and compile the whole worker script
// before a single page could be parsed — the pause between tapping a book and its page
// appearing. A spare thread is kept running here instead and handed to each document, and
// a replacement is booted as soon as the previous one is retired, so that startup cost
// lands while the shelf is idle rather than while the reader waits on it.
let spareReaderPdfWorker = null;

function createReaderPdfWorker() {
  if (typeof Worker === 'undefined') return null;
  try {
    const port = new Worker(pdfWorkerUrl, { type: 'module' });
    return { port, worker: pdfjs.PDFWorker.create({ port }) };
  } catch {
    // Let pdf.js start its own worker from GlobalWorkerOptions.workerSrc instead.
    return null;
  }
}

function warmReaderPdfWorker() {
  spareReaderPdfWorker ||= createReaderPdfWorker();
  return spareReaderPdfWorker;
}

function takeReaderPdfWorker() {
  const slot = spareReaderPdfWorker || createReaderPdfWorker();
  spareReaderPdfWorker = null;
  return slot;
}

// A destroyed document leaves its port unanswerable, and pdf.js never ends a worker it was
// handed, so the thread is closed here. Unless the reader is going away for good, a fresh
// spare is started immediately for the next book.
function retireReaderPdfWorker(slot, rearm = true) {
  try { slot?.port?.terminate?.(); } catch { /* the thread has already gone */ }
  if (rearm) {
    warmReaderPdfWorker();
  } else {
    try { spareReaderPdfWorker?.port?.terminate?.(); } catch { /* the thread has already gone */ }
    spareReaderPdfWorker = null;
  }
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_PAGE_TEXT = 14000;
// Below this many non-space characters a page is treated as image-only and OCR runs.
const OCR_MIN_TEXT_CHARS = 16;
// iOS Safari refuses to draw any 2D canvas whose bitmap area exceeds 16,777,216 px and
// leaves it blank. Stay just under that hard limit (the rounded-up bitmap dimensions must
// not step over it); otherwise zooming the page in produced the black band that grew up
// from the bottom of the PDF on iOS.
const MAX_CANVAS_PIXELS = 16_000_000;
// The PDF page can be magnified well past fit-to-width so small print stays readable. These
// bounds are shared by the pinch gesture and the zoom-in button so the two can never disagree
// about how far the page may be stretched. The bitmap itself is capped by MAX_CANVAS_PIXELS,
// so the extra magnification costs sharpness rather than memory.
const PDF_MIN_ZOOM = 0.6;
// A page narrower than a phone screen only trades readable text for empty margins, so the mobile
// reader stops zooming out at Fit. Vertical scroll is the one exception: there, pulling back a
// single step below Fit (0.8 is 1/1.25, exactly what the − button steps to) keeps a little more of
// the column in view. Page flip keeps Fit as its floor, as it always had. A wide screen keeps the
// smaller floor in both modes, where seeing a whole page below fit width is a real thing to want.
const PDF_MOBILE_MIN_ZOOM = 1;
const PDF_MOBILE_SCROLL_MIN_ZOOM = 0.8;
const PDF_MAX_ZOOM = 5;
// iOS (WebKit) suppresses its native selection UI for ranges applied from script, so the
// draggable selection handles never appear and the reader cannot stretch a highlight the
// way Android's Chrome allows. Only iOS needs the focus workaround in
// revealIosSelectionHandles, so it is detected once here. iPadOS 13+ reports a desktop
// "MacIntel" platform, spotted by its extra touch points.
const IS_IOS_WEBKIT = typeof navigator !== 'undefined'
  && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1));
export const READER_PROGRESS_STORAGE_KEY = 'onh_book_reader_progress_v1';
export const READER_PREFS_STORAGE_KEY = 'onh_book_reader_prefs_v1';
export const READER_DICTIONARY_SOURCES_EVENT = 'onh-reader-dictionary-sources-change';
const PINNED_FOLDERS_STORAGE_KEY = 'onh_book_pinned_folders_v1';
const MAX_PINNED_FOLDERS = 3;
const BOOK_LIST_COLUMNS = 'id,title,storage_path,file_size,page_count,created_at,format';
// The bookmark column is requested first so its value loads with the bookshelf; if the
// bookmark migration has not run yet the selection is retried without it (see loadBooks).
const BOOK_LIST_COLUMNS_WITH_BOOKMARK = `${BOOK_LIST_COLUMNS},bookmark_page`;

function bookBookmarkPage(book) {
  const page = Number(book?.bookmark_page);
  return Number.isInteger(page) && page > 0 ? page : null;
}

// Word lookups can use several dictionaries at once. Every active source is queried in
// parallel and its meaning is shown in its own block, so one unreliable source can never
// hide the results from the others.
function stripDictionaryHtml(value) {
  const holder = document.createElement('div');
  holder.innerHTML = String(value || '');
  return (holder.textContent || '').replace(/\s+/g, ' ').trim();
}

// Wiktionary translation tables ({{t|xx|...}}, {{tt|xx|...}}, {{t+|xx|...}}) are keyed by
// language code, so a single extractor serves every target language (Urdu, Hindi, …).
function extractLanguageTranslations(wikitext, code) {
  const found = [];
  const pattern = new RegExp(`\\{\\{t[^|}]*\\|${code}\\|([^}|]+)`, 'g');
  let match;
  while ((match = pattern.exec(String(wikitext || '')))) {
    const value = match[1].replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2').replace(/<[^>]+>/g, '').replace(/'{2,}/g, '').trim();
    if (value && !found.includes(value)) found.push(value);
    if (found.length >= 8) break;
  }
  return found;
}

const DATAMUSE_POS = { n: 'noun', v: 'verb', adj: 'adjective', adv: 'adverb' };

async function fetchFreeDictionary(word, signal) {
  const response = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`, { signal });
  if (!response.ok) return null;
  const entries = await response.json();
  const definitions = (entries || []).flatMap(entry => (entry.meanings || []).flatMap(meaning => (meaning.definitions || []).map(item => ({ partOfSpeech: meaning.partOfSpeech, definition: item.definition, example: item.example })))).filter(item => item.definition).slice(0, 5);
  if (!definitions.length) return null;
  return { phonetic: entries?.[0]?.phonetic || entries?.[0]?.phonetics?.find(item => item.text)?.text || '', definitions };
}

async function fetchWiktionaryDefinitions(word, signal) {
  const response = await fetch(`https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(word)}`, { signal });
  if (!response.ok) return null;
  const data = await response.json();
  const definitions = (data?.en || []).flatMap(block => (block.definitions || []).map(item => ({ partOfSpeech: block.partOfSpeech, definition: stripDictionaryHtml(item.definition), example: item.examples?.[0] ? stripDictionaryHtml(item.examples[0]) : '' }))).filter(item => item.definition).slice(0, 5);
  if (!definitions.length) return null;
  return { phonetic: '', definitions };
}

async function fetchDatamuseDefinitions(word, signal) {
  const response = await fetch(`https://api.datamuse.com/words?sp=${encodeURIComponent(word)}&md=d&max=3`, { signal });
  if (!response.ok) return null;
  const data = await response.json();
  const definitions = (Array.isArray(data) ? data : []).flatMap(item => item.defs || []).map(entry => {
    const [pos, ...rest] = String(entry).split('\t');
    return { partOfSpeech: DATAMUSE_POS[pos] || pos, definition: rest.join(' ').trim() };
  }).filter(item => item.definition).slice(0, 5);
  if (!definitions.length) return null;
  return { phonetic: '', definitions };
}

// Wiktionary keeps most translations on a /translations subpage rather than the main
// entry. The main page is checked first for any inline {{t|ur|...}} templates, then the
// subpage is fetched so words that moved their translations there still resolve.
async function fetchWiktionaryRevisions(title, signal) {
  const response = await fetch(`https://en.wiktionary.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&titles=${encodeURIComponent(title)}&format=json&formatversion=2&origin=*`, { signal });
  if (!response.ok) return '';
  const data = await response.json();
  const page = data?.query?.pages?.[0];
  return page && page.missing === undefined ? page.revisions?.[0]?.slots?.main?.content || '' : '';
}

async function fetchWiktionaryTranslation(word, code, signal) {
  const [mainContent, subpageContent] = await Promise.all([
    fetchWiktionaryRevisions(word, signal).catch(() => ''),
    fetchWiktionaryRevisions(`${word}/translations`, signal).catch(() => '')
  ]);
  const found = extractLanguageTranslations(mainContent, code);
  if (found.length) return found;
  return extractLanguageTranslations(subpageContent, code);
}

// Wiktionary only stores an Urdu translation for some words, so a machine translation is
// used as a backup. The crowd-sourced memory can return junk, so only clean, short,
// Urdu-script results are kept.
async function fetchUrduMachineTranslation(word, signal) {
  const response = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(word)}&langpair=en|ur`, { signal });
  if (!response.ok) return [];
  const data = await response.json();
  const text = String(data?.responseData?.translatedText || '').trim();
  if (!text || /[A-Za-z]/.test(text) || text.length > 40 || text.split(/\s+/).length > 3) return [];
  return /[\u0600-\u06FF]/.test(text) ? [text] : [];
}

// Urdu has no free "definition" dictionary, so the English definition is translated to give
// an actual Urdu explanation of the word rather than only a one-word equivalent.
async function fetchUrduMeaning(definition, signal) {
  if (!definition) return '';
  const response = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(definition)}&langpair=en|ur`, { signal });
  if (!response.ok) return '';
  const data = await response.json();
  const text = String(data?.responseData?.translatedText || '').trim();
  return text && !/[A-Za-z]/.test(text) && /[\u0600-\u06FF]/.test(text) ? text : '';
}

// Urdu Wiktionary (ur.wiktionary.org) lists real Urdu meanings for English headwords,
// grouped by part of speech — the closest thing to a free Urdu "lughat" without an API key.
function parseUrduWiktionaryExtract(extract) {
  const definitions = [];
  let language = '';
  let partOfSpeech = '';
  for (const rawLine of String(extract || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = line.match(/^(={2,})\s*(.+?)\s*\1$/);
    if (heading) {
      const title = heading[2].trim();
      if (heading[1].length === 2) { language = title; partOfSpeech = ''; } else { partOfSpeech = title; }
      continue;
    }
    if (language && language !== 'انگریزی') continue;
    if (/[A-Za-z]/.test(line) || !/[\u0600-\u06FF]/.test(line)) continue;
    const definition = line.replace(/^\([^)]*\)\s*/, '').replace(/[۔.\s]+$/, '').trim();
    if (definition) definitions.push({ partOfSpeech, definition });
  }
  return definitions;
}

async function fetchUrduWiktionary(word, signal) {
  const response = await fetch(`https://ur.wiktionary.org/w/api.php?action=query&prop=extracts&explaintext=1&titles=${encodeURIComponent(word)}&format=json&origin=*`, { signal });
  if (!response.ok) return null;
  const data = await response.json();
  const page = Object.values(data?.query?.pages || {})[0];
  if (!page || page.missing !== undefined) return null;
  const definitions = parseUrduWiktionaryExtract(page.extract).slice(0, 5);
  if (!definitions.length) return null;
  return { phonetic: '', definitions };
}

// Merriam-Webster Collegiate Dictionary API
// Requires MERRIAM_WEBSTER_API_KEY environment variable
async function fetchMerriamWebster(word, signal) {
  const apiKey = import.meta.env.VITE_MERRIAM_WEBSTER_API_KEY;
  if (!apiKey) return null;

  try {
    const response = await fetch(`https://www.dictionaryapi.com/api/v3/references/collegiate/json/${encodeURIComponent(word)}?key=${apiKey}`, { signal });
    if (!response.ok) return null;

    const data = await response.json();
    if (!Array.isArray(data) || data.length === 0) return null;

    const exactMatch = data.find(entry => {
      const headword = entry?.hwi?.hw?.replace(/\*/g, '')?.toLowerCase();
      return headword === word.toLowerCase();
    });

    const entry = exactMatch || data[0];
    const definitions = [];
    const phonetic = entry?.hwi?.hw?.replace(/\*/g, '·') || '';
    const shortDefs = entry?.shortdef || [];

    if (shortDefs.length > 0) {
      const partOfSpeech = entry?.fl || 'unknown';
      shortDefs.slice(0, 5).forEach(def => {
        definitions.push({ partOfSpeech, definition: def });
      });
    }

    const audio = entry?.hwi?.prs?.[0]?.sound?.audio;
    const audioUrl = audio ? `https://media.merriam-webster.com/audio/prons/en/us/mp3/${audio[0]}/${audio}.mp3` : null;

    if (!definitions.length) return null;

    return {
      phonetic,
      definitions,
      audioUrl,
      matchedWord: entry?.hwi?.hw?.replace(/\*/g, '') || word
    };
  } catch {
    return null;
  }
}

// The chooser groups its sources so the picked target language is obvious at a glance:
// English → English sources define the word, the Hindi/Urdu groups translate it.
export const DICTIONARY_GROUPS = [
  { id: 'english-english', label: 'English → English' },
  { id: 'english-hindi', label: 'English → Hindi' },
  { id: 'english-urdu', label: 'English → Urdu' }
];

export const DICTIONARY_SOURCES = [
  {
    id: 'merriam-webster',
    label: 'Merriam-Webster',
    group: 'english-english',
    async lookup(word, signal) {
      const apiKey = import.meta.env.VITE_MERRIAM_WEBSTER_API_KEY;
      if (!apiKey) {
        return {
          phonetic: '',
          definitions: [{
            partOfSpeech: 'Setup Required',
            definition: 'Merriam-Webster API key not configured. Add VITE_MERRIAM_WEBSTER_API_KEY to your .env file.'
          }],
          translations: []
        };
      }

      const result = await fetchMerriamWebster(word, signal);
      if (!result) {
        return {
          phonetic: '',
          definitions: [{
            partOfSpeech: 'Error',
            definition: 'Failed to fetch definition.'
          }],
          translations: []
        };
      }

      const definitions = result.definitions;
      if (result.matchedWord && result.matchedWord.toLowerCase() !== word.toLowerCase()) {
        definitions.unshift({
          partOfSpeech: 'Note',
          definition: `Showing results for "${result.matchedWord}" (close match to "${word}")`
        });
      }

      return {
        phonetic: result.phonetic,
        definitions,
        audioUrl: result.audioUrl,
        translations: []
      };
    }
  },
  { id: 'free-dictionary', label: 'Free Dictionary', group: 'english-english', lookup: fetchFreeDictionary },
  { id: 'wiktionary', label: 'Wiktionary', group: 'english-english', lookup: fetchWiktionaryDefinitions },
  { id: 'datamuse', label: 'Datamuse', group: 'english-english', lookup: fetchDatamuseDefinitions },
  { id: 'urdu-wiktionary', label: 'Urdu Wiktionary', group: 'english-urdu', lookup: fetchUrduWiktionary },
  {
    id: 'wiktionary-urdu',
    label: 'English → Urdu',
    group: 'english-urdu',
    // English → Urdu also carries the English definitions, so a word with no Urdu entry
    // still shows a meaning instead of an empty card.
    async lookup(word, signal) {
      const [wiktionaryTranslations, english] = await Promise.all([
        fetchWiktionaryTranslation(word, 'ur', signal).catch(() => []),
        fetchWiktionaryDefinitions(word, signal).catch(() => null)
      ]);
      const translations = wiktionaryTranslations.length ? wiktionaryTranslations : await fetchUrduMachineTranslation(word, signal).catch(() => []);
      if (!translations.length && !english?.definitions?.length) return null;
      return { phonetic: english?.phonetic || '', definitions: english?.definitions || [], translations: translations.length ? [{ language: 'Urdu', text: translations.join('، ') }] : [] };
    }
  },
  {
    id: 'wiktionary-hindi',
    label: 'English → Hindi',
    group: 'english-hindi',
    // A real dictionary source: Wiktionary's Hindi translations ({{t|hi|...}}), not machine
    // translation. The English definitions ride along so a word with no Hindi entry still
    // shows a meaning instead of an empty card.
    async lookup(word, signal) {
      const [translations, english] = await Promise.all([
        fetchWiktionaryTranslation(word, 'hi', signal).catch(() => []),
        fetchWiktionaryDefinitions(word, signal).catch(() => null)
      ]);
      if (!translations.length && !english?.definitions?.length) return null;
      return {
        phonetic: english?.phonetic || '',
        definitions: english?.definitions || [],
        translations: translations.length ? [{ language: 'Hindi', text: translations.join(', ') }] : []
      };
    }
  },
  {
    id: 'hinkhoj',
    label: 'Hinkhoj',
    group: 'english-hindi',
    // HinKhoj is a proper English → Hindi dictionary, but it publishes no API and sends no
    // CORS headers, so the lookup runs through our own /api/hinkhoj proxy. Each sense comes
    // back with its part of speech and is grouped here into a single "Hindi" line.
    async lookup(word, signal) {
      const response = await fetch(apiUrl(`/api/hinkhoj?word=${encodeURIComponent(word)}`), { signal });
      if (!response.ok) return null;
      const data = await response.json().catch(() => null);
      const meanings = Array.isArray(data?.meanings) ? data.meanings : [];
      if (!meanings.length) return null;
      const byPart = new Map();
      for (const { hindi, partOfSpeech } of meanings) {
        const key = partOfSpeech || '';
        if (!byPart.has(key)) byPart.set(key, []);
        const list = byPart.get(key);
        if (!list.includes(hindi)) list.push(hindi);
      }
      const text = [...byPart.entries()]
        .map(([part, list]) => (part ? `${part}: ${list.join(', ')}` : list.join(', ')))
        .join(' · ');
      return { phonetic: '', definitions: [], translations: [{ language: 'Hindi', text }] };
    }
  }
];

export const DEFAULT_DICTIONARY_SOURCE = DICTIONARY_SOURCES[0].id;

// Lookups are cached per dictionary so re-selecting a source reuses its earlier result.
const dictionaryCache = new Map();

function readStoredReaderProgress() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(READER_PROGRESS_STORAGE_KEY) || 'null');
    if (!stored) return null;
    const booksById = { ...(stored.booksById || {}) };
    if (stored.bookId && !booksById[stored.bookId]) booksById[stored.bookId] = { page: stored.page, readerMode: stored.readerMode };
    return { ...stored, booksById };
  } catch {
    return null;
  }
}

function saveReaderProgress(userId, bookId, page, readerMode, readerOpen) {
  if (!userId || !bookId) return;
  try {
    const stored = readStoredReaderProgress();
    const booksById = stored?.userId === userId ? { ...(stored.booksById || {}) } : {};
    booksById[bookId] = { ...(booksById[bookId] || {}), page, readerMode };
    window.localStorage.setItem(READER_PROGRESS_STORAGE_KEY, JSON.stringify({
      ...(stored?.userId === userId ? stored : {}),
      userId,
      bookId,
      page,
      readerMode,
      readerOpen,
      booksById
    }));
  } catch {
    // Reading continues if browser storage is unavailable.
  }
}

// Reader appearance preferences (page colour, zoom and scroll mode) are account-wide:
// they are kept in browser storage so they survive closing and reopening the app.
function readStoredReaderPrefs() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(READER_PREFS_STORAGE_KEY) || 'null');
    return stored && typeof stored === 'object' ? stored : null;
  } catch {
    return null;
  }
}

function saveReaderPrefs(userId, prefs) {
  if (!userId) return;
  try {
    window.localStorage.setItem(READER_PREFS_STORAGE_KEY, JSON.stringify({ userId, ...prefs }));
  } catch {
    // Appearance preferences are cosmetic; ignore storage failures.
  }
}

// Pinned folders float to the top of the folder grid, right after "All Books".
// The order within the pinned group follows the order they were pinned in.
function readStoredPinnedFolders(userId) {
  if (!userId) return [];
  try {
    const stored = JSON.parse(window.localStorage.getItem(PINNED_FOLDERS_STORAGE_KEY) || 'null');
    if (!stored || stored.userId !== userId || !Array.isArray(stored.folderIds)) return [];
    return stored.folderIds.filter(folderId => typeof folderId === 'string').slice(0, MAX_PINNED_FOLDERS);
  } catch {
    return [];
  }
}

function saveStoredPinnedFolders(userId, folderIds) {
  if (!userId) return;
  try {
    window.localStorage.setItem(PINNED_FOLDERS_STORAGE_KEY, JSON.stringify({ userId, folderIds }));
  } catch {
    // Pinned order is a cosmetic preference; ignore storage failures.
  }
}

function formatExtractedPage(content) {
  const items = content.items.filter(item => item.str?.trim());
  const positioned = items.map(item => ({
    text: item.str.trim(),
    x: Number(item.transform?.[4]) || 0,
    y: Number(item.transform?.[5]) || 0,
    height: Number(item.height) || 12,
    hasEOL: Boolean(item.hasEOL)
  }));

  if (!positioned.length) return '';
  if (positioned.every(item => item.y === 0)) {
    return positioned.map(item => `${item.text}${item.hasEOL ? '\n' : ' '}`).join(' ')
      .replace(/-\s*\n\s*(?=[\p{Ll}])/gu, '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  positioned.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const item of positioned) {
    const line = lines.at(-1);
    const sameLineTolerance = Math.max(2, Math.min(item.height, line?.height || item.height) * 0.4);
    if (line && Math.abs(line.y - item.y) <= sameLineTolerance) {
      line.items.push(item);
      line.height = Math.max(line.height, item.height);
    } else {
      lines.push({ y: item.y, height: item.height, items: [item] });
    }
  }

  const textLines = lines.map(line => line.items.sort((a, b) => a.x - b.x)
    .map(item => item.text).join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const gaps = lines.slice(1).map((line, index) => Math.max(0, lines[index].y - line.y)).filter(gap => gap > 1);
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const typicalGap = sortedGaps.length ? sortedGaps[Math.floor(sortedGaps.length / 2)] : 12;
  const paragraphGap = Math.max(typicalGap * 1.65, 12);
  const paragraphs = [];
  let paragraph = '';

  lines.forEach((line, index) => {
    const nextText = textLines[index];
    if (!nextText) return;
    if (paragraph && index > 0) {
      const gap = lines[index - 1].y - line.y;
      if (gap > paragraphGap) {
        paragraphs.push(paragraph.trim());
        paragraph = '';
      }
    }
    if (paragraph.endsWith('-') && /^[\p{Ll}]/u.test(nextText)) {
      paragraph = `${paragraph.slice(0, -1)}${nextText}`;
    } else {
      paragraph = `${paragraph}${paragraph ? ' ' : ''}${nextText}`;
    }
  });
  if (paragraph.trim()) paragraphs.push(paragraph.trim());
  return paragraphs.join('\n\n').replace(/\s+([,.;:!?])/g, '$1').trim();
}

function friendlyError(error) {
  const message = String(error?.message || '');
  if ((error?.code === 'PGRST205' && /user_book_folders|user_book_folder_memberships/i.test(message)) || (error?.code === 'PGRST204' && /folder_id/i.test(message))) {
    return 'Book folders need a Supabase database update. Run supabase/migrations/202612080001_user_book_folders.sql, 202612080002_user_book_folder_memberships.sql, and 202612080003_user_book_folder_rename.sql in order in your Supabase SQL Editor, then refresh this page.';
  }
  if (error?.code === 'PGRST204' && /bookmark_page/i.test(message)) {
    return 'Bookmarks need a Supabase database update. Run supabase/migrations/202612080005_user_book_bookmark.sql in your Supabase SQL Editor, then refresh this page.';
  }
  if ((error?.code === 'PGRST205' || error?.code === 'PGRST204') && /user_book_highlights/i.test(message)) {
    return 'Highlights need a Supabase database update. Run supabase/migrations/202612080006_user_book_highlights.sql in your Supabase SQL Editor, then refresh this page.';
  }
  if (error?.code === 'PGRST205' || /could not find the table ['"]?public\.user_books/i.test(message)) {
    return 'Book storage is not set up in Supabase yet. Run supabase/migrations/202612070001_user_books.sql in your Supabase SQL Editor, then refresh this page.';
  }
  if (/bucket not found/i.test(message) || (error?.statusCode === '404' && /bucket/i.test(message))) {
    return 'The user-books bucket is missing from the Supabase project this app is connected to. Run supabase/migrations/202612070002_ensure_user_books_bucket.sql in that project’s SQL Editor, then try again.';
  }
  if (error?.message?.includes('row-level security')) return 'Your account cannot access this file. Sign in again and retry.';
  return message || 'Something went wrong. Please try again.';
}

// pdf.js raises a PasswordException when a PDF needs a user/owner password and again
// when a supplied password is wrong. Both paths lead to the same unlock prompt.
function isPdfPasswordError(error) {
  return error?.name === 'PasswordException' || /password/i.test(String(error?.message || ''));
}

function isEncryptedEpubError(error) {
  return /encrypt|drm|password|rights|license/i.test(String(error?.message || ''));
}

function readableBookTitle(title) {
  return String(title || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

async function sha256Pdf(blob) {
  if (!globalThis.crypto?.subtle) throw new Error('Secure duplicate checking is unavailable in this browser. Use HTTPS or a current browser, then retry.');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// A single OCR worker is created lazily on first use and reused across pages so the
// language data (downloaded once, then cached by the browser) is not fetched again.
let ocrWorkerPromise = null;

function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = import('tesseract.js')
      .then(({ createWorker }) => createWorker('eng'))
      .catch(error => { ocrWorkerPromise = null; throw error; });
  }
  return ocrWorkerPromise;
}

// OCR output is noisy: it sprinkles spaces around punctuation, breaks words across
// line wraps with hyphens, mixes in stray control characters, and splits paragraphs
// with irregular blank lines. This normalizes that into clean, readable prose.
function cleanOcrText(raw) {
  let text = String(raw || '').normalize('NFKC');
  text = text.replace(/\r\n?/g, '\n');
  // Strip control and soft-hyphen characters Tesseract sometimes emits.
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD]/g, '');
  // Re-join words hyphenated across a line break ("inter-\nuption" → "interuption").
  text = text.replace(/(\p{Ll})[-\u2010\u2011]\s*\n\s*(\p{Ll})/gu, '$1$2');
  // Drop spaces inserted before punctuation and after opening brackets.
  text = text.replace(/[^\S\n]+([,.;:!?%)\]])/g, '$1');
  text = text.replace(/([([{])\s+/g, '$1');
  text = text.replace(/[^\S\n]+/g, ' ');
  text = text.replace(/[^\S\n]*\n[^\S\n]*/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  // Turn single line wraps into spaces so wrapped prose reads continuously,
  // keeping blank lines (paragraph breaks) intact.
  text = text.replace(/([^\n])\n(?=[^\n])/g, '$1 ');
  return text.trim();
}

// Renders an image-only PDF page to a canvas (at a stable OCR-friendly resolution)
// and reads its text with Tesseract. `isCurrent` lets callers abort early when the
// reader has already moved to a different page.
async function ocrPdfPage(pdf, pageNumber, isCurrent) {
  const page = await pdf.getPage(pageNumber);
  if (isCurrent && !isCurrent()) return '';
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(3, Math.max(1.5, 1600 / Math.max(1, baseViewport.width)));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const context = canvas.getContext('2d', { alpha: false });
  // OCR expects dark text on a light background, so render onto white regardless of the reader tone.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, viewport }).promise;
  if (isCurrent && !isCurrent()) return '';
  const worker = await getOcrWorker();
  if (isCurrent && !isCurrent()) return '';
  const { data } = await worker.recognize(canvas);
  return cleanOcrText(data?.text || '');
}

// OCR text is fed through Gemini once so its stray commas/words and spacing get
// repaired into proper prose. Results are cached per raw text so revisiting a page
// during a session does not spend another request.
const readerCleanCache = new Map();

async function cleanUpPageText(text) {
  const raw = text.slice(0, MAX_PAGE_TEXT);
  const cached = readerCleanCache.get(raw);
  if (cached !== undefined) return cached;
  const { data: { session } } = await supabase.auth.getSession();
  const response = await fetch(apiUrl('/api/reader-clean'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
    body: JSON.stringify({ text: raw, geminiApiKey: getUserGeminiKey() || '' })
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || 'Could not clean up the extracted text.');
  const cleaned = String(payload.text || '').trim();
  if (cleaned) {
    if (readerCleanCache.size >= 40) readerCleanCache.delete(readerCleanCache.keys().next().value);
    readerCleanCache.set(raw, cleaned);
  }
  return cleaned;
}

// ---------- EPUB support ----------
// EPUB books are text-based and open in Reading mode by default.
// The EPUB is parsed and its text extracted into chapters/pages for the reader.

const EPUB_PAGE_CACHE = new Map();
const EPUB_PAGE_SIZE = 2000; // Characters per "page" in reading mode (half of original 3500)

async function parseEpubFile(file) {
  const arrayBuffer = await file.arrayBuffer();
  const book = ePub(arrayBuffer);
  await book.ready;
  return book;
}

async function extractEpubText(book) {
  const sections = [];
  const spine = await book.loaded.spine;

  for (let i = 0; i < spine.items.length; i++) {
    const section = spine.items[i];
    try {
      // Load the section's content
      const content = await book.load(section.href);
      let html = '';

      // Handle different return types from epub.js
      if (typeof content === 'string') {
        html = content;
      } else if (content && content.body) {
        // Content is an HTMLDocument object
        html = content.body.innerHTML || content.body.textContent || '';
      } else if (content && typeof content.toString === 'function') {
        // Try to convert to string
        const contentStr = content.toString();
        if (contentStr !== '[object HTMLDocument]') {
          html = contentStr;
        }
      }

      if (html && html.trim()) {
        // Parse HTML to preserve structure (headings, paragraphs, lists)
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');
        
        // Extract text with structure preserved
        let text = '';
        const body = doc.body;
        if (body) {
          // Recursively process all elements to find headings and content
          function processNode(node) {
            if (node.nodeType === Node.TEXT_NODE) {
              const trimmed = node.textContent.trim();
              if (trimmed) text += trimmed + '\n\n';
              return;
            }
            
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            
            const tagName = node.tagName.toLowerCase();
            const content = node.textContent.trim();
            if (!content) return;
            
            // Skip script and style elements
            if (tagName === 'script' || tagName === 'style') return;
            
            // Headings get special formatting - preserve heading level
            if (tagName === 'h1' || tagName === 'h2' || tagName === 'h3' || tagName === 'h4' || tagName === 'h5' || tagName === 'h6') {
              const level = parseInt(tagName[1]);
              const hashes = '#'.repeat(Math.min(level, 6));
              text += `\n\n${hashes} ${content}\n\n`;
              return;
            }
            
            // Check for elements that might contain chapter titles
            // Common patterns: elements with class containing 'title', 'chapter', 'heading'
            const className = (node.className || '').toLowerCase();
            const id = (node.id || '').toLowerCase();
            const isTitleElement = className.includes('title') || className.includes('chapter') || className.includes('heading') || 
                                   id.includes('title') || id.includes('chapter') || id.includes('heading');
            
            // If this looks like a title element and has significant text, treat as heading
            if (isTitleElement && content.length < 200) {
              text += `\n\n# ${content}\n\n`;
              return;
            }
            
            // Paragraphs
            if (tagName === 'p') {
              text += content + '\n\n';
              return;
            }
            
            // List items
            if (tagName === 'li') {
              text += '• ' + content + '\n';
              return;
            }
            
            // Skip list containers (ul, ol) - their li children will be processed
            if (tagName === 'ul' || tagName === 'ol') {
              for (const child of node.childNodes) {
                processNode(child);
              }
              return;
            }
            
            // For other elements, recursively process children
            // This handles nested divs, sections, articles, etc.
            if (node.childNodes.length > 0) {
              for (const child of node.childNodes) {
                processNode(child);
              }
            } else {
              // Leaf element with text content
              text += content + '\n\n';
            }
          }
          
          // Start processing from body
          for (const child of body.childNodes) {
            processNode(child);
          }
        }
        
        text = text.trim();
        
        // If we have a section title and it's not already in the text, add it as a heading
        // But check if the first heading in the text is similar to the section title
        if (section.title && section.title.trim()) {
          const firstHeadingMatch = text.match(/^#+\s*(.+)$/m);
          const firstHeading = firstHeadingMatch ? firstHeadingMatch[1].trim() : '';
          
          // If the first heading is very different from the section title, prepend the section title
          const titlesAreSimilar = firstHeading && (
            firstHeading.toLowerCase().includes(section.title.toLowerCase()) ||
            section.title.toLowerCase().includes(firstHeading.toLowerCase()) ||
            firstHeading.replace(/\d+/g, '').trim() === section.title.replace(/\d+/g, '').trim()
          );
          
          if (!titlesAreSimilar && !text.toLowerCase().includes(section.title.toLowerCase())) {
            text = `# ${section.title}\n\n${text}`;
          }
        }
        
        if (text) {
          sections.push({
            index: i,
            href: section.href,
            title: section.title || `Chapter ${i + 1}`,
            text: text
          });
        }
      }
    } catch (error) {
      console.warn(`Could not extract text from EPUB section ${i}:`, error);
    }
  }
  return sections;
}

function splitEpubIntoPages(sections) {
  const pages = [];
  let currentPage = { text: '', chapterIndex: 0 };
  let pageNumber = 1;

  for (const section of sections) {
    // Start a new page for each new chapter/section
    if (currentPage.text.length > 0 && section.index !== currentPage.chapterIndex) {
      pages.push({
        number: pageNumber++,
        text: currentPage.text.trim(),
        chapterIndex: currentPage.chapterIndex
      });
      currentPage = { text: '', chapterIndex: section.index };
    }

    const paragraphs = section.text.split(/\n\n+/);
    for (const paragraph of paragraphs) {
      const trimmed = paragraph.trim();
      if (!trimmed) continue;

      // If the paragraph itself is longer than page size, split it into chunks
      if (trimmed.length > EPUB_PAGE_SIZE) {
        let remainingText = trimmed;
        while (remainingText.length > 0) {
          // If current page has content, push it first
          if (currentPage.text.length > 0) {
            pages.push({
              number: pageNumber++,
              text: currentPage.text.trim(),
              chapterIndex: currentPage.chapterIndex
            });
            currentPage = { text: '', chapterIndex: section.index };
          }

          // Take a chunk of text (up to EPUB_PAGE_SIZE), splitting at word boundaries
          let chunk = remainingText.slice(0, EPUB_PAGE_SIZE);
          // If we're not at the end, find the last space to avoid splitting a word
          if (remainingText.length > EPUB_PAGE_SIZE) {
            const lastSpace = chunk.lastIndexOf(' ');
            if (lastSpace > 0) {
              chunk = chunk.slice(0, lastSpace);
            }
          }
          
          currentPage.text = chunk;
          currentPage.chapterIndex = section.index;
          remainingText = remainingText.slice(chunk.length).trimStart();

          // If there's more text, push current page and continue
          if (remainingText.length > 0) {
            pages.push({
              number: pageNumber++,
              text: currentPage.text.trim(),
              chapterIndex: currentPage.chapterIndex
            });
            currentPage = { text: '', chapterIndex: section.index };
          }
        }
      } else {
        // Normal paragraph handling
        if (currentPage.text.length + trimmed.length > EPUB_PAGE_SIZE && currentPage.text.length > 0) {
          pages.push({
            number: pageNumber++,
            text: currentPage.text.trim(),
            chapterIndex: currentPage.chapterIndex
          });
          currentPage = { text: trimmed, chapterIndex: section.index };
        } else {
          currentPage.text += (currentPage.text ? '\n\n' : '') + trimmed;
          currentPage.chapterIndex = section.index;
        }
      }
    }
  }

  if (currentPage.text.trim()) {
    pages.push({
      number: pageNumber,
      text: currentPage.text.trim(),
      chapterIndex: currentPage.chapterIndex
    });
  }

  // A chapter's first page must carry its opening text, not just the heading. When a
  // long first paragraph forced the heading (and maybe a stray first letter) onto its
  // own page, fold that stub into the next page of the same chapter so the heading and
  // the text always start together.
  const mergedPages = [];
  for (const page of pages) {
    const prev = mergedPages[mergedPages.length - 1];
    const prevStartsChapter = prev && mergedPages[mergedPages.length - 2]?.chapterIndex !== prev.chapterIndex;
    if (prev && prevStartsChapter && page.chapterIndex === prev.chapterIndex && prev.text.length < EPUB_PAGE_SIZE / 10) {
      prev.text = `${prev.text}\n\n${page.text}`;
      continue;
    }
    mergedPages.push({ ...page });
  }

  return mergedPages.map((page, index) => ({ ...page, number: index + 1 }));
}

async function loadEpubPages(book) {
  const cacheKey = 'epub:' + book.key();
  if (EPUB_PAGE_CACHE.has(cacheKey)) {
    return EPUB_PAGE_CACHE.get(cacheKey);
  }

  const sections = await extractEpubText(book);
  const pages = splitEpubIntoPages(sections);

  EPUB_PAGE_CACHE.set(cacheKey, pages);
  return pages;
}

function getEpubPageText(pages, pageNumber) {
  if (!pages || pageNumber < 1 || pageNumber > pages.length) return '';
  return pages[pageNumber - 1]?.text || '';
}

// Reading mode can show a page translated into Urdu or Hindi. Each page is translated
// once per language and kept for the session, so flipping back to a page (or returning
// to a language) shows the translation instantly instead of asking Gemini again.
const readerTranslateCache = new Map();
// A background prefetch and the page actually being opened ask for the same translation, so
// the second ask joins the request already on its way rather than paying for the page twice.
const readerTranslateInflight = new Map();

// A translation is only worth handing back if it still describes the page it was made from,
// so the cleaned page text it was made from is hashed along with it. FNV-1a over the text's
// code units: the same page always hashes the same, and a page whose extraction has changed
// hashes differently and is translated again.
function readerTranslationHash(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// Translations are kept per reader, so they are read and written with the reader's own session
// against their own row. Every failure here is silent: a translation that cannot be stored is
// still a translation the reader is reading, and one that cannot be recalled is simply made
// again — which is exactly what happened before any of this was stored at all.
let readerTranslationStoreWarned = false;
function warnReaderTranslationStore(error) {
  if (readerTranslationStoreWarned) return;
  readerTranslationStoreWarned = true;
  console.warn('Stored translations are unavailable — run supabase/migrations/202612140001_user_book_translations.sql to keep them between visits.', error?.message || error || '');
}

async function readStoredReaderTranslation({ bookId, page, language, sourceHash }) {
  if (!supabase || !bookId || !page) return '';
  try {
    const { data, error } = await supabase.from('user_book_translations')
      .select('text,source_hash')
      .eq('book_id', bookId)
      .eq('page', page)
      .eq('language', language)
      .maybeSingle();
    if (error) { warnReaderTranslationStore(error); return ''; }
    const text = String(data?.text || '').trim();
    return text && data.source_hash === sourceHash ? text : '';
  } catch (error) {
    warnReaderTranslationStore(error);
    return '';
  }
}

function saveStoredReaderTranslation({ userId, bookId, page, language, sourceHash, text }) {
  if (!supabase || !userId || !bookId || !page || !text) return;
  // Deliberately not awaited: the reader is already looking at the translation, and storing it
  // must never be something a page turn waits on.
  supabase.from('user_book_translations')
    .upsert({ user_id: userId, book_id: bookId, page, language, source_hash: sourceHash, text }, { onConflict: 'user_id,book_id,page,language' })
    .then(({ error }) => { if (error) warnReaderTranslationStore(error); })
    .catch(error => warnReaderTranslationStore(error));
}

// Languages offered by the Reading-mode "Translate" switch, in display order.
const READER_TRANSLATIONS = [
  ['off', 'Original'],
  ['ur', 'اردو'],
  ['hi', 'हिन्दी']
];

// The Reading-mode switch steps through those languages and wraps around, so Original is
// always within a tap or two of wherever the reader has landed.
function nextReaderTranslation(current) {
  const index = READER_TRANSLATIONS.findIndex(([code]) => code === current);
  return READER_TRANSLATIONS[(index + 1) % READER_TRANSLATIONS.length][0];
}
// Everything the reading surface can say while a page is being produced — and when it cannot
// be produced at all — written in the script the reader picked, so choosing Hindi or Urdu
// never leaves a stray English line behind. "Original" (off) keeps English.
const READER_SURFACE_MESSAGES = {
  off: {
    translateLabel: 'Translate',
    translateSwitch: 'Translate this page to Urdu',
    reading: 'Reading this page…',
    ocr: 'This page looks like a scan. Running OCR to read its text…',
    cleaning: 'Cleaning up the extracted text…',
    translating: 'Translating this page…',
    findingWord: 'Looking up the English word…',
    ocrFailed: 'This page looks like a scan, but OCR could not read it.',
    noText: 'No selectable text was found on this page.',
    translateFailed: 'Could not translate this page. Try another page or switch back to Original.',
    // Used when the request never reached the server or came back without a reason of its own,
    // so the browser's own English wording never shows on a translated page.
    networkFailed: 'Could not reach the translation service. Check your connection and try again.',
    statusFailed: status => `Could not translate this page (HTTP ${status}). Please try again.`,
    retry: 'Try again',
    // Announced, not drawn: the label of the reading surface and of the page counter. Both
    // follow the translated page so a screen reader is not left speaking English over Urdu.
    surfaceLabel: 'Readable page text. Long-press a word to see its definition. Tap to hide or show reader controls.',
    pageOf: (page, total) => `Page ${page} of ${total}`,
    wordNotFound: 'This word has no English equivalent to look up. Switch back to Original to look up the English word.'
  },
  ur: {
    translateLabel: 'ترجمہ',
    translateSwitch: 'اردو میں ترجمہ — ہندی کے لیے دبائیں',
    reading: 'اس صفحے کو پڑھا جا رہا ہے…',
    ocr: 'یہ صفحہ اسکین لگتا ہے۔ اس کا متن پڑھنے کے لیے OCR چل رہا ہے…',
    cleaning: 'نکالے گئے متن کی صفائی کی جا رہی ہے…',
    translating: 'اردو میں ترجمہ ہو رہا ہے…',
    findingWord: 'انگریزی لفظ تلاش کیا جا رہا ہے…',
    ocrFailed: 'یہ صفحہ اسکین لگتا ہے، مگر OCR اسے پڑھ نہیں سکا۔',
    noText: 'اس صفحے پر کوئی قابلِ انتخاب متن نہیں ملا۔',
    translateFailed: 'اس صفحے کا اردو میں ترجمہ نہیں ہو سکا۔ کوئی دوسرا صفحہ آزمائیں یا Original پر واپس جائیں۔',
    networkFailed: 'ترجمے کی سروس تک رسائی نہیں ہو سکی۔ اپنا انٹرنیٹ دیکھیں اور دوبارہ کوشش کریں۔',
    statusFailed: status => `اس صفحے کا ترجمہ نہیں ہو سکا (HTTP ${status})۔ براہِ کرم دوبارہ کوشش کریں۔`,
    retry: 'دوبارہ کوشش کریں',
    surfaceLabel: 'پڑھنے کے قابل صفحے کا متن۔ کسی لفظ کا مطلب دیکھنے کے لیے اسے دبائے رکھیں۔ ریڈر کنٹرول چھپانے یا دکھانے کے لیے ٹیپ کریں۔',
    pageOf: (page, total) => `صفحہ ${page} از ${total}`,
    wordNotFound: 'اس لفظ کا کوئی انگریزی متبادل نہیں ملا۔ انگریزی لفظ دیکھنے کے لیے Original پر واپس جائیں۔'
  },
  hi: {
    translateLabel: 'अनुवाद',
    translateSwitch: 'हिन्दी में अनुवाद — Original के लिए दबाएँ',
    reading: 'यह पृष्ठ पढ़ा जा रहा है…',
    ocr: 'यह पृष्ठ स्कैन जैसा लगता है। इसका टेक्स्ट पढ़ने के लिए OCR चल रहा है…',
    cleaning: 'निकाले गए टेक्स्ट की सफ़ाई की जा रही है…',
    translating: 'हिन्दी में अनुवाद किया जा रहा है…',
    findingWord: 'अंग्रेज़ी शब्द देखा जा रहा है…',
    ocrFailed: 'यह पृष्ठ स्कैन जैसा लगता है, लेकिन OCR इसे पढ़ नहीं सका।',
    noText: 'इस पृष्ठ पर कोई चुनने योग्य टेक्स्ट नहीं मिला।',
    translateFailed: 'इस पृष्ठ का हिन्दी में अनुवाद नहीं हो सका। कोई दूसरा पृष्ठ आज़माएँ या Original पर वापस जाएँ।',
    networkFailed: 'अनुवाद सेवा तक नहीं पहुँचा जा सका। अपना इंटरनेट देखें और दोबारा कोशिश करें।',
    statusFailed: status => `इस पृष्ठ का अनुवाद नहीं हो सका (HTTP ${status})। कृपया दोबारा कोशिश करें।`,
    retry: 'दोबारा कोशिश करें',
    surfaceLabel: 'पढ़ने योग्य पृष्ठ टेक्स्ट। किसी शब्द का अर्थ देखने के लिए उसे दबाकर रखें। रीडर कंट्रोल छिपाने या दिखाने के लिए टैप करें।',
    pageOf: (page, total) => `पृष्ठ ${page} / ${total}`,
    wordNotFound: 'इस शब्द का कोई अंग्रेज़ी समतुल्य नहीं मिला। अंग्रेज़ी शब्द देखने के लिए Original पर वापस जाएँ।'
  }
};

// Some of those lines carry a value of their own (the HTTP status being reported, the page
// number), so they are read through this instead of being touched directly.
function readerMessage(language, key, ...args) {
  const value = (READER_SURFACE_MESSAGES[language] || READER_SURFACE_MESSAGES.off)[key];
  return typeof value === 'function' ? value(...args) : value;
}

// One page of a book, in one language, once. The session cache answers immediately, the
// translations stored for this reader answer without asking Gemini at all, and only a page
// that has never been translated here goes to the model — whose answer is then stored, so
// the next visit to this page (or the next device) is the fast path.
// `target` is the page being translated: { bookId, page }. Without it the translation is
// still made, it just cannot be stored or recalled.
async function translateReaderText(text, language, target = {}) {
  const { bookId = '', page = 0 } = target;
  const raw = String(text || '').trim().slice(0, MAX_PAGE_TEXT);
  if (!raw) return '';
  const cacheKey = `${language}:${raw}`;
  const cached = readerTranslateCache.get(cacheKey);
  if (cached !== undefined) return cached;
  // Turning forward onto a page whose background translation is still running lands here:
  // the page is joined to that request instead of being translated a second time.
  const pending = readerTranslateInflight.get(cacheKey);
  if (pending) return pending;
  const request = (async () => {
    const sourceHash = readerTranslationHash(raw);
    const remember = value => {
      // Room for two languages' worth of a long chapter: the background prefetch fills this
      // faster than the reader turns pages.
      if (readerTranslateCache.size >= 200) readerTranslateCache.delete(readerTranslateCache.keys().next().value);
      readerTranslateCache.set(cacheKey, value);
      return value;
    };
    // A page translated on an earlier day is still a translated page, so the stored copy is
    // asked for first and the model is left alone whenever it answers.
    const stored = await readStoredReaderTranslation({ bookId, page, language, sourceHash });
    if (stored) return remember(stored);
    let response;
    let sessionUserId = '';
    try {
      const { data: { session } } = await supabase.auth.getSession();
      response = await fetch(apiUrl('/api/reader-translate'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
        body: JSON.stringify({ text: raw, language, geminiApiKey: getUserGeminiKey() || '' })
      });
      sessionUserId = session?.user?.id || '';
    } catch {
      // The request never arrived, so there is no server wording to show; the reader's own
      // language supplies the line instead of the browser's English "Failed to fetch".
      throw new Error(readerMessage(language, 'networkFailed'));
    }
    // The dev server can answer with an empty body, so a failed parse must not hide the
    // real reason: keep whatever the server said and fall back to the HTTP status, said in
    // the language the reader asked for.
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error || readerMessage(language, 'statusFailed', response.status));
    const translated = String(payload?.text || '').trim();
    if (!translated) return '';
    // Kept for the next time this page is opened — in this session, or on the next visit.
    saveStoredReaderTranslation({ userId: sessionUserId, bookId, page, language, sourceHash, text: translated });
    return remember(translated);
  })().finally(() => { readerTranslateInflight.delete(cacheKey); });
  readerTranslateInflight.set(cacheKey, request);
  return request;
}

// Gemini needs a few seconds per page, so a reader turning forward would meet the loading
// spinner on every new page. Once the page on screen has been translated, the page after it
// is translated here, in the background, while the reader is still reading the current one.
// The answer only ever goes into the cache — the surface always shows the page the reader is
// actually on — so this can never move the page under them. Debounced, so a burst of page
// turns leaves no more than one lookup behind.
let readerTranslatePrefetchTimer = 0;

function scheduleTranslatePrefetch(pdf, bookId, pageNumber, language) {
  window.clearTimeout(readerTranslatePrefetchTimer);
  if (!pdf || !language || language === 'off') return;
  readerTranslatePrefetchTimer = window.setTimeout(() => {
    const nextPage = pageNumber + 1;
    if (nextPage < 1 || nextPage > pdf.numPages) return;
    // The next page's text is already warmed by schedulePrefetch, so this normally resolves
    // straight from the cache and costs only the translate request itself.
    getProcessedPage(pdf, bookId, nextPage, { isCurrent: () => true })
      .then(result => { if (result?.text) return translateReaderText(result.text, language, { bookId, page: nextPage }); })
      .catch(() => {});
  }, 450);
}

// A word tapped on a translated page is written in Urdu or Hindi, and none of the
// dictionaries can be asked about that: every source is headed by an English word. The
// tapped word is identified in English here and that headword is what the rest of the
// dictionary path then looks up. An empty answer is cached too, so a word with no English
// equivalent isn't asked about again on every tap.
const readerWordCache = new Map();

async function bridgeReaderWord(word, context, language) {
  const cacheKey = `${language}:${word}`;
  const cached = readerWordCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const { data: { session } } = await supabase.auth.getSession();
  const response = await fetch(apiUrl('/api/reader-translate'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
    body: JSON.stringify({ mode: 'word', word, context, language, geminiApiKey: getUserGeminiKey() || '' })
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(payload?.error || `Could not look up this word (HTTP ${response.status}).`);
  const english = String(payload?.word || '').trim();
  if (readerWordCache.size >= 120) readerWordCache.delete(readerWordCache.keys().next().value);
  readerWordCache.set(cacheKey, english);
  return english;
}

// Extracted (and AI-cleaned) page text is cached per book and page for the session,
// so flipping back to a page shows it instantly instead of OCR'ing and cleaning again.
const readerPageCache = new Map();
// In-flight extractions, so a prefetch and a real page view don't process the same page twice.
const readerPageInflight = new Map();
let readerPrefetchTimer = 0;

const readerPageKey = (bookId, pageNumber) => (bookId ? `${bookId}:${pageNumber}` : '');

// Runs the full pipeline for one page: text layer → OCR fallback → AI cleanup.
async function processPdfPage(pdf, pageNumber, { isCurrent = () => true, onStatus = () => {} } = {}) {
  const pdfPage = await pdf.getPage(pageNumber);
  if (!isCurrent()) return null;
  const content = await pdfPage.getTextContent();
  let text = formatExtractedPage(content);
  let usedOcr = false;
  let ocrFailed = false;
  // Image-only pages carry no usable text layer, so fall back to OCR.
  if (text.replace(/\s+/g, '').length < OCR_MIN_TEXT_CHARS) {
    onStatus('running');
    try {
      text = await ocrPdfPage(pdf, pageNumber, isCurrent);
      usedOcr = true;
    } catch (error) {
      ocrFailed = true;
      console.warn('Could not run OCR on this page:', error?.message || error);
    }
  }
  if (!isCurrent()) return null;
  // OCR output is messy, so Gemini is asked to repair its wording and punctuation.
  if (usedOcr && text.trim()) {
    onStatus('cleaning');
    try {
      const cleaned = await cleanUpPageText(text);
      if (cleaned) text = cleaned;
    } catch (error) {
      console.warn('Could not clean up the extracted text:', error?.message || error);
    }
  }
  if (!isCurrent()) return null;
  const finalText = text ? text.slice(0, MAX_PAGE_TEXT).trim() : '';
  return { text: finalText, failed: ocrFailed && !finalText };
}

function getProcessedPage(pdf, bookId, pageNumber, options) {
  const key = readerPageKey(bookId, pageNumber);
  if (key && readerPageCache.has(key)) return Promise.resolve(readerPageCache.get(key));
  if (key && readerPageInflight.has(key)) return readerPageInflight.get(key);
  const promise = processPdfPage(pdf, pageNumber, options)
    .then(result => {
      if (key && result) {
        if (readerPageCache.size >= 200) readerPageCache.clear();
        readerPageCache.set(key, result);
      }
      return result;
    })
    .finally(() => { if (key) readerPageInflight.delete(key); });
  if (key) readerPageInflight.set(key, promise);
  return promise;
}

// Warms up the next page in the background after the reader settles, so the following
// flip already has its text ready. Debounced so fast scrolling doesn't queue up work.
function schedulePrefetch(pdf, bookId, pageNumber) {
  window.clearTimeout(readerPrefetchTimer);
  readerPrefetchTimer = window.setTimeout(() => {
    const nextPage = pageNumber + 1;
    if (!pdf || nextPage < 1 || nextPage > pdf.numPages) return;
    const key = readerPageKey(bookId, nextPage);
    if (key && (readerPageCache.has(key) || readerPageInflight.has(key))) return;
    getProcessedPage(pdf, bookId, nextPage, { isCurrent: () => true }).catch(() => {});
  }, 450);
}

// The AI cleanup tags each block with a line prefix (# heading, ## subheading,
// > page number / running head). This splits the page into typed blocks so the
// reader can style headings, subheadings, page numbers and paragraphs differently.
// EPUB extraction also uses # for headings and • for list items.
function parseReaderBlocks(text) {
  const blocks = [];
  let paragraph = [];
  const flush = () => { const value = paragraph.join(' ').trim(); if (value) blocks.push({ type: 'p', text: value }); paragraph = []; };
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) { flush(); continue; }
    if (line[0] === '#') {
      flush();
      const hashCount = line.match(/^#+/)[0].length;
      const type = hashCount === 1 ? 'h1' : hashCount === 2 ? 'h2' : 'h3';
      blocks.push({ type, text: line.replace(/^#+\s*/, '').trim() });
      continue;
    }
    if (line[0] === '>') {
      flush();
      blocks.push({ type: 'page', text: line.replace(/^>\s*/, '').trim() });
      continue;
    }
    if (line.startsWith('• ')) {
      flush();
      blocks.push({ type: 'li', text: line.slice(2).trim() });
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

// Strips the layout prefixes when the text is sent to the AI assistant or summarizer.
function toPlainPageText(text) {
  return String(text || '').split('\n').map(line => line.replace(/^#+\s*/, '').replace(/^>\s*/, '')).join('\n').trim();
}

// Vertical-scroll PDF mode renders one text layer per page, so the readable surface has
// to be resolved from the word/selection itself instead of the first match in the reader.
function readableSurfaceFor(node) {
  if (!node) return null;
  const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  return element?.closest?.('.reader-text, .reader-pdf-text-layer') || null;
}

// The text a tapped word sits in, taken from the same text node, so a word tapped on a
// translated page can be identified in English with the sentence around it for context.
function sentenceAroundRange(range) {
  const node = range?.startContainer;
  if (!node || node.nodeType !== Node.TEXT_NODE) return '';
  const text = node.textContent || '';
  const start = Math.max(0, range.startOffset - 160);
  const end = Math.min(text.length, range.endOffset + 160);
  return text.slice(start, end).trim();
}

// The async Clipboard API is missing or unauthorised inside some app WebViews, so a hidden
// textarea and the old selection-based copy are kept as the fallback path.
async function writeClipboardText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall through to the legacy path */ }
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  field.remove();
  return ok;
}

// Resolves the text node and offset under a viewport point. The standard
// caretPositionFromPoint is preferred (it returns the text node directly and respects
// pointer-events:none layers); WebKit's caretRangeFromPoint is used only when it lands
// on a readable surface. Either API can miss inside pdf.js' absolutely-positioned text
// spans, so textNodeAtPoint is the final fallback.
function caretPointFromPoint(x, y) {
  if (typeof document.caretPositionFromPoint === 'function') {
    const caret = document.caretPositionFromPoint(x, y);
    if (caret?.offsetNode) return { node: caret.offsetNode, offset: caret.offset };
  }
  if (typeof document.caretRangeFromPoint === 'function') {
    const range = document.caretRangeFromPoint(x, y);
    if (range && readableSurfaceFor(range.startContainer)) return { node: range.startContainer, offset: range.startOffset };
  }
  return null;
}

// Nearest non-blank text node under a point, found through elementFromPoint. It honours
// pointer-events:none, so it always reaches the selectable text layer even when the
// highlight layer sits on top of it — the case that breaks caretRangeFromPoint on iOS
// Safari and made text impossible to highlight there.
function textNodeAtPoint(x, y) {
  const element = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
  const surface = readableSurfaceFor(element);
  if (!surface || typeof document.createTreeWalker !== 'function') return null;
  const scope = element && element !== surface ? element : surface;
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
    acceptNode: node => /\S/u.test(node.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
  });
  const measure = document.createRange();
  let best = null;
  let bestDistance = Infinity;
  let node;
  while ((node = walker.nextNode())) {
    measure.selectNodeContents(node);
    for (const rect of measure.getClientRects()) {
      const dx = Math.max(rect.left - x, 0, x - rect.right);
      const dy = Math.max(rect.top - y, 0, y - rect.bottom);
      const distance = Math.hypot(dx, dy);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = node;
      }
    }
    if (bestDistance === 0) break;
  }
  return best;
}

// Character offset inside a text node for a viewport x, by binary search over the node's
// own glyph rects — pdf.js text spans (and Reading-mode paragraphs) run left to right.
function offsetAtX(node, x) {
  const length = node.length;
  if (!length) return 0;
  const range = document.createRange();
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = (low + high) >> 1;
    range.setStart(node, mid);
    range.setEnd(node, mid + 1);
    if (range.getBoundingClientRect().right <= x) low = mid + 1;
    else high = mid;
  }
  return Math.min(low, length - 1);
}

// iOS Safari refuses to show its native selection handles (the draggers used to stretch a
// highlight left or right) for a range applied from script; it only reveals them once an
// editable element inside the text surface has focus. Focusing a throwaway input lifts
// that suppression, then it is blurred and removed on the next tick — before iOS can
// raise the keyboard. Android/Chrome need none of this and are left untouched.
function revealIosSelectionHandles(surface, range) {
  if (!IS_IOS_WEBKIT || !surface || !range) return;
  try {
    if (!surface.hasAttribute('tabindex')) surface.setAttribute('tabindex', '-1');
    // The probe must keep its natural size: WebKit deliberately suppresses the selection
    // assistant (handles + highlight) when the focused editable element is a tiny 1px
    // transparent box, so a 1x1 probe hides the very handles it is meant to reveal. Hide
    // it with off-flow positioning and opacity only, matching the known workaround.
    const probe = document.createElement('input');
    probe.type = 'text';
    probe.tabIndex = -1;
    probe.setAttribute('aria-hidden', 'true');
    // It must stay a genuine editable control (no readOnly), otherwise WebKit treats the
    // focused element as non-editable and does not lift the suppression at all. The blur
    // below happens before the keyboard can animate in.
    probe.style.cssText = 'position:absolute;left:0;top:0;opacity:0;pointer-events:none;border:0;padding:0;margin:0;';
    surface.appendChild(probe);
    probe.focus({ preventScroll: true });
    // Focusing the probe collapses the selection into it, so re-apply the range after.
    const selection = window.getSelection?.();
    selection?.removeAllRanges();
    selection?.addRange(range);
    window.setTimeout(() => {
      probe.blur();
      probe.remove();
    }, 30);
  } catch {
    // Non-fatal: the selection stays usable, only the iOS handles may not appear.
  }
}

// ---------- Reader highlights ----------
// A highlight is stored in Supabase as the page text it covers plus which occurrence of
// that text on the page was picked. Nothing is stored as pixel coordinates, so marks
// survive zoom, scrolling, re-renders and switching between PDF and Reading mode.
const HIGHLIGHT_COLORS = [
  ['yellow', 'Yellow'],
  ['blue', 'Blue'],
  ['green', 'Green'],
  ['pink', 'Pink']
];
const HIGHLIGHT_SWATCH_VALUES = {
  yellow: '#f5c542',
  blue: '#5b9dff',
  green: '#4fbf7f',
  pink: '#f273a8'
};
const HIGHLIGHT_BOX_COLORS = {
  yellow: 'rgba(245, 197, 66, 0.4)',
  blue: 'rgba(91, 157, 255, 0.38)',
  green: 'rgba(79, 191, 127, 0.38)',
  pink: 'rgba(242, 115, 168, 0.38)'
};
const MAX_HIGHLIGHT_CHARS = 20000;

function normalizeHighlightText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

// Canonical form used for matching: letters and numbers only, lowercased. The PDF
// text layer and Reading mode render the same page through different pipelines
// (raw pdf.js spans vs re-flowed, de-hyphenated, punctuation-normalized text), so
// whitespace/punctuation/hyphenation differences must not affect whether a stored
// highlight resolves. The DOM map is built from the same canonical characters, so
// matches still land on real text positions in either mode.
function canonicalHighlightText(value) {
  return String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

// Flattens a readable surface into canonical text while remembering which DOM text
// node and offset produced every character, so a stored highlight can be mapped back
// to a live Range even though PDF.js splits words across many positioned spans.
function buildSurfaceTextIndex(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent) nodes.push(node);
  }
  let text = '';
  const map = [];
  for (const textNode of nodes) {
    const raw = textNode.textContent;
    for (let offset = 0; offset < raw.length; offset++) {
      const character = raw[offset];
      if (!/[\p{L}\p{N}]/u.test(character)) continue;
      text += character.toLowerCase();
      map.push({ node: textNode, offset });
    }
  }
  return { text, map };
}

function findTextMatches(haystack, needle) {
  const matches = [];
  if (!needle) return matches;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    matches.push({ start: index, end: index + needle.length - 1 });
    index = haystack.indexOf(needle, index + 1);
  }
  return matches;
}

// True when DOM point (nodeA, offsetA) sits strictly before (nodeB, offsetB).
function isDomPointBefore(nodeA, offsetA, nodeB, offsetB) {
  if (nodeA === nodeB) return offsetA < offsetB;
  return Boolean(nodeA.compareDocumentPosition(nodeB) & Node.DOCUMENT_POSITION_FOLLOWING);
}

// Selection boundaries can land on an element (e.g. a pdf.js span) rather than a text
// node; descend to the first real character position at or after that point.
function firstTextPoint(node, offset) {
  if (!node) return null;
  if (node.nodeType === Node.TEXT_NODE) {
    return { node, offset: Math.max(0, Math.min(offset, node.textContent.length)) };
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  let current = node.childNodes[Math.min(Math.max(offset, 0), node.childNodes.length - 1)] || null;
  while (current) {
    if (current.nodeType === Node.TEXT_NODE) return { node: current, offset: 0 };
    current = current.firstChild;
  }
  return null;
}

// Turns a live selection Range into the durable anchor stored in Supabase: the
// normalized text plus which occurrence of it on the page this selection was.
function highlightAnchorFromRange(surface, range) {
  const text = normalizeHighlightText(range.toString());
  if (!text) return null;
  if (text.length > MAX_HIGHLIGHT_CHARS) return { tooLong: true };
  const index = buildSurfaceTextIndex(surface);
  if (!index.text) return null;
  const needle = canonicalHighlightText(text);
  if (!needle) return null;
  const start = firstTextPoint(range.startContainer, range.startOffset);
  if (!start) return null;
  let occurrence = 0;
  for (const match of findTextMatches(index.text, needle)) {
    const point = index.map[match.start];
    if (!point || !isDomPointBefore(point.node, point.offset, start.node, start.offset)) break;
    occurrence += 1;
  }
  return { text, occurrence };
}

// Finds the stored occurrence inside a freshly built surface index and returns its
// Range plus the match's span (used to keep wrapping order stable and to detect
// overlaps between highlights).
function locateSurfaceHighlight(index, highlight) {
  const needle = canonicalHighlightText(highlight.text);
  if (!needle) return null;
  const match = findTextMatches(index.text, needle)[highlight.occurrence || 0];
  if (!match) return null;
  const first = index.map[match.start];
  const last = index.map[match.end];
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, first.offset);
  range.setEnd(last.node, last.offset + 1);
  return { range, order: match.start, end: match.end };
}

// Reading mode renders plain paragraphs and headings, so highlights become real
// <mark> elements: they reflow with the text, stay selectable and need no repaint
// bookkeeping beyond re-running after each render. The update is incremental — only
// newly saved highlights are wrapped and only removed ones unwrapped — so a save
// landing while the reader is mid-selection elsewhere on the page never collapses it.
function applyReadingHighlights(root, highlights) {
  // Unwrap every existing mark first. Wrapping incrementally let a new range
  // partially overlap an old mark, so extractContents cloned mark elements into
  // other marks — nested/duplicate marks that corrupted the DOM React owns.
  // Rebuilding from clean text makes overlaps impossible by construction.
  root.querySelectorAll('mark.reader-hl').forEach(mark => mark.replaceWith(...mark.childNodes));
  const wanted = (highlights || []).filter(highlight => highlight && highlight.id != null);
  if (!wanted.length) return;
  const index = buildSurfaceTextIndex(root);
  if (!index.text) return;
  const located = [];
  wanted.forEach((highlight, seq) => {
    const found = locateSurfaceHighlight(index, highlight);
    if (found) located.push({ highlight, seq, ...found });
  });
  // A <mark> may only wrap inline content inside a single top-level block —
  // wrapping whole <p>/heading elements would rip React's own nodes into
  // foreign DOM. Highlights are therefore resolved into per-block "pieces" of
  // canonical characters, newest highlight first: each piece claims its span
  // and older overlapping highlights keep only their exclusive remainder.
  const topLevelBlock = node => {
    let element = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    while (element && element !== root && element.parentElement !== root) element = element.parentElement;
    return element && element !== root && element.parentElement === root ? element : null;
  };
  const claimed = [];
  const pieces = [];
  for (const item of [...located].sort((a, b) => b.seq - a.seq)) {
    const spans = new Map();
    for (let i = item.order; i <= item.end; i++) {
      const point = index.map[i];
      if (!point) continue;
      const block = topLevelBlock(point.node);
      if (!block) continue;
      const span = spans.get(block) || { first: i, last: i };
      span.last = i;
      spans.set(block, span);
    }
    for (const [block, span] of spans) {
      const taken = claimed.filter(other => other.block === block).sort((a, b) => a.first - b.first);
      const blockPieces = [];
      let cursor = span.first;
      for (const other of taken) {
        if (other.last < cursor || other.first > span.last) continue;
        if (other.first > cursor) blockPieces.push({ first: cursor, last: Math.min(other.first - 1, span.last) });
        cursor = Math.max(cursor, other.last + 1);
      }
      if (cursor <= span.last) blockPieces.push({ first: cursor, last: span.last });
      for (const piece of blockPieces) {
        pieces.push({ ...piece, highlight: item.highlight });
        claimed.push({ block, first: piece.first, last: piece.last });
      }
    }
  }
  if (!pieces.length) return;
  // Split every text node at each piece boundary BEFORE wrapping. Sequential
  // extractContents on adjacent ranges would otherwise leave later ranges
  // pointing at stale offsets inside split nodes. After splitting, every piece
  // covers whole text nodes, so wraps can't disturb each other's endpoints.
  const splits = new Map();
  const addSplit = (node, offset) => {
    const length = node.textContent?.length ?? 0;
    if (!node || offset <= 0 || offset >= length) return;
    if (!splits.has(node)) splits.set(node, new Set());
    splits.get(node).add(offset);
  };
  for (const piece of pieces) {
    const start = index.map[piece.first];
    const endPoint = index.map[piece.last];
    if (start) addSplit(start.node, start.offset);
    if (endPoint) addSplit(endPoint.node, endPoint.offset + 1);
  }
  for (const [node, offsets] of splits) {
    for (const offset of [...offsets].sort((a, b) => b - a)) node.splitText(offset);
  }
  // Canonical text is unchanged by splitting, so piece indices still line up —
  // but the map must be rebuilt to reference the new split nodes.
  const fresh = buildSurfaceTextIndex(root);
  if (fresh.text !== index.text) return;
  for (const piece of pieces) {
    const first = fresh.map[piece.first];
    const last = fresh.map[piece.last];
    if (!first || !last) continue;
    const sub = document.createRange();
    sub.setStart(first.node, first.offset);
    sub.setEnd(last.node, last.offset + 1);
    const mark = document.createElement('mark');
    mark.className = `reader-hl reader-hl-${piece.highlight.color}`;
    mark.dataset.hlId = piece.highlight.id;
    try {
      mark.appendChild(sub.extractContents());
      sub.insertNode(mark);
    } catch {
      // A range spanning unusual markup is simply left unhighlighted.
    }
  }
  // TEMP-DEBUG: dump mark structure after each apply — remove once fixed
  const marks = [...root.querySelectorAll('mark.reader-hl')];
  console.log('[hl-debug] apply', JSON.stringify({
    wanted: wanted.length,
    marks: marks.length,
    nested: marks.filter(m => m.querySelector('mark')).length,
    withElements: marks.filter(m => [...m.childNodes].some(n => n.nodeType !== Node.TEXT_NODE)).length,
    directChildren: marks.filter(m => m.parentElement === root).length,
    sample: marks.slice(0, 3).map(m => m.outerHTML.slice(0, 160))
  }));
}

// PDF mode cannot wrap pdf.js text-layer spans without breaking their positioning,
// so highlights are painted as translucent boxes measured from the live text layer.
// The boxes live in a zero-interaction overlay and are re-measured after every
// render, so zoom and page changes stay aligned automatically.
function paintPdfHighlights(layer, textContainer, highlights, page, hitSink, zoom = 1) {
  if (!layer) return;
  layer.replaceChildren();
  const cached = hitSink?.get(page) || null;
  hitSink?.delete(page);
  if (!highlights?.length) return;
  const layerRect = layer.getBoundingClientRect();
  if (!layerRect.width || !layerRect.height) return;
  const colorFor = new Map(highlights.map(item => [String(item.id), item.color]));
  const index = textContainer ? buildSurfaceTextIndex(textContainer) : null;
  if (!index?.text) {
    // The text layer is not ready yet (page flip, zoom, scroll-back). Repaint the
    // last measured boxes so highlights don't blink out while pdf.js re-renders;
    // they are re-measured precisely as soon as the new text layer lands.
    if (cached && cached.zoom === zoom) {
      for (const entry of cached.entries) {
        const color = colorFor.get(String(entry.id));
        if (!color) continue;
        for (const rect of entry.rects) {
          const box = document.createElement('span');
          box.className = `reader-hl-box reader-hl-box-${color}`;
          box.style.left = `${rect.left}px`;
          box.style.top = `${rect.top}px`;
          box.style.width = `${rect.width}px`;
          box.style.height = `${rect.height}px`;
          layer.appendChild(box);
        }
      }
      hitSink?.set(page, cached);
    }
    return;
  }
  const entries = [];
  for (const highlight of highlights) {
    const found = locateSurfaceHighlight(index, highlight);
    if (!found) continue;
    // pdf.js splits a line into many positioned spans and whitespace-only runs
    // produce no client rect at all, so painting rects verbatim leaves gaps
    // between words. Merge every fragment sharing a line into one box that spans
    // the full width — the highlight reads as a uniform bar and hit-testing
    // covers the spaces too.
    const fragments = [...found.range.getClientRects()]
      .filter(rect => rect.width > 0.5 && rect.height > 0.5)
      .map(rect => ({
        left: rect.left - layerRect.left,
        top: rect.top - layerRect.top,
        right: rect.right - layerRect.left,
        bottom: rect.bottom - layerRect.top
      }))
      .sort((a, b) => a.top - b.top || a.left - b.left);
    const lines = [];
    for (const fragment of fragments) {
      const line = lines.find(candidate => {
        const overlap = Math.min(candidate.bottom, fragment.bottom) - Math.max(candidate.top, fragment.top);
        const lineHeight = Math.min(candidate.bottom - candidate.top, fragment.bottom - fragment.top);
        // Same visual line, and close enough horizontally to be word spacing rather
        // than a column gutter (which scales with the text, not the zoom level).
        return overlap > lineHeight * 0.5 && fragment.left <= candidate.right + lineHeight * 3;
      });
      if (line) {
        line.left = Math.min(line.left, fragment.left);
        line.top = Math.min(line.top, fragment.top);
        line.right = Math.max(line.right, fragment.right);
        line.bottom = Math.max(line.bottom, fragment.bottom);
      } else {
        lines.push({ ...fragment });
      }
    }
    const rects = [];
    for (const line of lines) {
      const box = document.createElement('span');
      box.className = `reader-hl-box reader-hl-box-${highlight.color}`;
      box.style.left = `${line.left}px`;
      box.style.top = `${line.top}px`;
      box.style.width = `${line.right - line.left}px`;
      box.style.height = `${line.bottom - line.top}px`;
      layer.appendChild(box);
      rects.push({ left: line.left, top: line.top, width: line.right - line.left, height: line.bottom - line.top });
    }
    if (rects.length) entries.push({ id: highlight.id, rects });
  }
  if (entries.length) hitSink?.set(page, { zoom, entries });
}

function ReaderTextBlocks({ text }) {
  const blocks = parseReaderBlocks(text);
  if (!blocks.length) return null;
  return blocks.map((block, index) => {
    if (block.type === 'h1') return <h1 key={index} className="reader-block-heading">{block.text}</h1>;
    if (block.type === 'h2') return <h2 key={index} className="reader-block-subheading">{block.text}</h2>;
    if (block.type === 'h3') return <h3 key={index} className="reader-block-subsubheading">{block.text}</h3>;
    if (block.type === 'page') return <div key={index} className="reader-block-pagenumber">{block.text}</div>;
    if (block.type === 'li') return <p key={index} className="reader-block-list-item">{block.text}</p>;
    return <p key={index} className="reader-block-paragraph">{block.text}</p>;
  });
}

// Fills the reading surface while the page is still being produced — OCR, cleanup or
// translation — so a slow page reads as work in progress rather than a frozen page.
function ReaderLoading({ label, lang }) {
  return <div className="reader-loading" role="status"><span className="reader-loading-spinner" aria-hidden="true" /><span className="reader-loading-label" lang={lang}>{label}</span></div>;
}

// Some pages never arrive: a scan OCR cannot read, a page with no text at all, a translation
// that failed. They get the same centred, faded-in treatment as the loading block, so a
// failure reads as part of the reader instead of a stray line of text.
function ReaderNotice({ text, detail, action, lang }) {
  return <div className="reader-notice"><p className="reader-notice-text" lang={lang}>{text}</p>{detail ? <p className="reader-notice-detail" lang={lang}>{detail}</p> : null}{action}</div>;
}

function PdfCanvasPage({ pdf, pageNumber, zoom, tone, onRendered, scrollMemory, decorateLayer, decorateData }) {
  const stageRef = useRef(null);
  const pageFrameRef = useRef(null);
  const canvasRef = useRef(null);
  const textLayerRef = useRef(null);
  const highlightLayerRef = useRef(null);
  const stageScrollWidthRef = useRef(0);
  // Identifies the page/zoom/width the text layer currently holds, so highlights can
  // be repainted from the measured-rect cache while the next page is still rendering.
  const renderedKeyRef = useRef('');
  const [stageWidth, setStageWidth] = useState(0);
  const [layerTick, setLayerTick] = useState(0);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(entries => setStageWidth(entries[0]?.contentRect.width || 0));
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!stageRef.current) return;
    stageRef.current.scrollTop = 0;
    stageRef.current.scrollLeft = 0;
  }, [pageNumber]);

  useEffect(() => {
    if (!pdf || !stageWidth || !canvasRef.current) return undefined;
    let renderTask;
    let textLayer;
    let cancelled = false;
    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled || !canvasRef.current || !pageFrameRef.current || !textLayerRef.current) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = Math.max(0.5, stageWidth / baseViewport.width) * zoom;
        const viewport = page.getViewport({ scale });
        const frame = pageFrameRef.current;
        const canvas = canvasRef.current;
        const textLayerContainer = textLayerRef.current;
        textLayerContainer.style.setProperty('--total-scale-factor', String(scale));
        textLayerContainer.style.setProperty('--scale-round-x', '1px');
        textLayerContainer.style.setProperty('--scale-round-y', '1px');
        textLayerContainer.replaceChildren();
        const renderCanvas = document.createElement('canvas');
        const displayPixelRatio = Math.min(Math.max(window.devicePixelRatio || 1, 2), 4);
        const pixelRatio = Math.max(1, Math.min(displayPixelRatio, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height))));
        renderCanvas.width = Math.ceil(viewport.width * pixelRatio - 1e-3);
        renderCanvas.height = Math.ceil(viewport.height * pixelRatio - 1e-3);
        const renderContext = renderCanvas.getContext('2d', { alpha: false });
        renderContext.fillStyle = '#ffffff';
        renderContext.fillRect(0, 0, renderCanvas.width, renderCanvas.height);
        // Size the frame and canvas CSS box up front (bitmap untouched) so the
        // highlight layer has real geometry while the page is still rendering.
        const cssWidth = renderCanvas.width / pixelRatio;
        const cssHeight = renderCanvas.height / pixelRatio;
        frame.style.width = `${cssWidth}px`;
        frame.style.height = `${cssHeight}px`;
        canvasRef.current.style.width = `${cssWidth}px`;
        canvasRef.current.style.height = `${cssHeight}px`;
        renderTask = page.render({ canvasContext: renderContext, viewport, transform: pixelRatio === 1 ? null : [pixelRatio, 0, 0, pixelRatio, 0, 0] });
        // The canvas is the part the reader actually sees, so the page is handed back —
        // and the "Opening your book…" overlay dropped — as soon as it has been painted.
        // The text layer is invisible and only feeds selection and highlights, so it is
        // built afterwards instead of holding the first frame back.
        await renderTask.promise;
        if (cancelled || !canvasRef.current || !pageFrameRef.current) return;
        const visibleCanvas = canvasRef.current;
        // Only resize the visible canvas when its resolution changes; resizing clears
        // the bitmap, so a redundant resize would flicker during zoom.
        if (visibleCanvas.width !== renderCanvas.width || visibleCanvas.height !== renderCanvas.height) {
          visibleCanvas.width = renderCanvas.width;
          visibleCanvas.height = renderCanvas.height;
        }
        // The visible context keeps an alpha channel (its white CSS background shows
        // through), so a cleared frame reads as white paper instead of opaque black.
        visibleCanvas.getContext('2d')?.drawImage(renderCanvas, 0, 0);
        // Keep the page horizontally centred so zooming (or returning from Reading
        // mode) never drifts it to one side.
        const stage = stageRef.current;
        if (stage) {
          const max = stage.scrollWidth - stage.clientWidth;
          if (max <= 0) {
            stage.scrollLeft = 0;
          } else {
            const previous = stageScrollWidthRef.current;
            const fraction = previous > 0 ? (stage.scrollLeft + stage.clientWidth / 2) / previous : (scrollMemory?.current?.center ?? 0.5);
            stage.scrollLeft = Math.max(0, Math.min(max, fraction * stage.scrollWidth - stage.clientWidth / 2));
          }
          stageScrollWidthRef.current = stage.scrollWidth;
        }
        // A pinch reports the page point it held between the fingers and where on screen that
        // point sat, so the fresh canvas is scrolled to hold it in exactly the same place —
        // otherwise the page would jump the moment the real render replaced the stretched preview.
        const focus = scrollMemory?.current?.focus;
        if (stage && focus) {
          scrollMemory.current.focus = null;
          const frameRect = frame.getBoundingClientRect();
          const stageRect = stage.getBoundingClientRect();
          const maxLeft = Math.max(0, stage.scrollWidth - stage.clientWidth);
          const maxTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
          const targetLeft = stage.scrollLeft + (frameRect.left - stageRect.left) + focus.x * frameRect.width - focus.offsetX;
          const targetTop = stage.scrollTop + (frameRect.top - stageRect.top) + focus.y * frameRect.height - focus.offsetY;
          stage.scrollLeft = Math.max(0, Math.min(maxLeft, targetLeft));
          stage.scrollTop = Math.max(0, Math.min(maxTop, targetTop));
        }
        onRendered?.();
        const textContent = await page.getTextContent();
        if (cancelled) return;
        textLayer = new pdfjs.TextLayer({ textContentSource: textContent, container: textLayerContainer, viewport });
        await textLayer.render();
        if (cancelled) return;
        // Leaving renderedKeyRef untouched until now keeps the highlight layer painting
        // its cached boxes while the text is still missing, so highlights never blink out.
        renderedKeyRef.current = `${pageNumber}|${zoom}|${stageWidth}`;
        setLayerTick(tick => tick + 1);
        decorateLayer?.(textLayerContainer, pageNumber);
      } catch (error) {
        if (!cancelled && error?.name !== 'RenderingCancelledException' && error?.name !== 'AbortException') {
          console.error('Could not render PDF page:', error?.name || 'Unknown error');
          onRendered?.();
        }
      }
    })();
    return () => { cancelled = true; renderTask?.cancel(); textLayer?.cancel(); };
  }, [pdf, pageNumber, stageWidth, zoom, onRendered, decorateLayer]);

  // Re-measure highlight boxes whenever the text layer finishes rendering or the
  // saved highlights for this book change. While the layer still holds a different
  // page (mid-flip), paint the cached boxes instead so highlights never blink out.
  // useLayoutEffect keeps this ahead of the paint — a passive effect would let the
  // empty layer show for a frame while pdf.js is busy rendering.
  useLayoutEffect(() => {
    if (!decorateLayer) return;
    if (renderedKeyRef.current !== `${pageNumber}|${zoom}|${stageWidth}`) {
      decorateLayer(null, pageNumber);
      return;
    }
    if (!layerTick) return;
    decorateLayer(textLayerRef.current, pageNumber);
  }, [layerTick, decorateLayer, decorateData, pageNumber, zoom, stageWidth]);

  return <div className="reader-pdf-stage" ref={stageRef} onScroll={() => { const el = stageRef.current; if (el && scrollMemory?.current && el.scrollWidth > 0) scrollMemory.current.center = (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth; }} aria-label={`PDF page ${pageNumber}`}><div className="reader-pdf-page-frame" ref={pageFrameRef} data-pdf-tone={tone} data-page={pageNumber}><canvas ref={canvasRef} /><div className="reader-pdf-text-layer textLayer" ref={textLayerRef} aria-label="Selectable PDF text" /><div className="reader-highlight-layer" ref={highlightLayerRef} data-page={pageNumber} aria-hidden="true" /></div></div>;
}

// Memoised so that scrolling — which re-renders the whole reader on every page change — does
// not make every page in the column reconcile again; only the pages whose own props (zoom
// width, colour) actually changed re-render. This is what keeps a long book smooth to scroll.
const PdfScrollPage = memo(function PdfScrollPage({ pdf, pageNumber, width, aspect, tone, onRendered, decorateLayer, decorateData }) {
  const holderRef = useRef(null);
  const canvasRef = useRef(null);
  const textLayerRef = useRef(null);
  const highlightLayerRef = useRef(null);
  const [visible, setVisible] = useState(false);
  const [layerTick, setLayerTick] = useState(0);
  const renderedKeyRef = useRef('');

  useEffect(() => {
    const holder = holderRef.current;
    if (!holder) return undefined;
    if (typeof IntersectionObserver !== 'function') { setVisible(true); return undefined; }
    const scroller = holder.closest('.reader-pdf-scroll');
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) setVisible(entry.isIntersecting);
    }, { root: scroller || null, rootMargin: '700px 0px' });
    observer.observe(holder);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const textLayerContainer = textLayerRef.current;
    if (!visible) {
      if (canvas && canvas.width) { canvas.width = 0; canvas.height = 0; }
      if (textLayerContainer) textLayerContainer.replaceChildren();
      highlightLayerRef.current?.replaceChildren();
      return undefined;
    }
    if (!pdf || !width || !canvas || !textLayerContainer) return undefined;
    let cancelled = false;
    let renderTask;
    let textLayer;
    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled || !canvasRef.current || !textLayerRef.current) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = width / baseViewport.width;
        const viewport = page.getViewport({ scale });
        const container = textLayerRef.current;
        container.style.setProperty('--total-scale-factor', String(scale));
        container.style.setProperty('--scale-round-x', '1px');
        container.style.setProperty('--scale-round-y', '1px');
        container.replaceChildren();
        const renderCanvas = document.createElement('canvas');
        const displayPixelRatio = Math.min(Math.max(window.devicePixelRatio || 1, 2), 4);
        const pixelRatio = Math.max(1, Math.min(displayPixelRatio, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height))));
        renderCanvas.width = Math.ceil(viewport.width * pixelRatio - 1e-3);
        renderCanvas.height = Math.ceil(viewport.height * pixelRatio - 1e-3);
        const renderContext = renderCanvas.getContext('2d', { alpha: false });
        renderContext.fillStyle = '#ffffff';
        renderContext.fillRect(0, 0, renderCanvas.width, renderCanvas.height);
        renderTask = page.render({ canvasContext: renderContext, viewport, transform: pixelRatio === 1 ? null : [pixelRatio, 0, 0, pixelRatio, 0, 0] });
        // Same order as the single-page view: the canvas is what the reader sees, so it is
        // painted and reported first and the invisible text layer is built after it.
        await renderTask.promise;
        if (cancelled || !canvasRef.current) return;
        const visibleCanvas = canvasRef.current;
        // Only resize the visible canvas when its resolution changes; resizing clears
        // the bitmap, so a redundant resize would flicker during zoom.
        if (visibleCanvas.width !== renderCanvas.width || visibleCanvas.height !== renderCanvas.height) {
          visibleCanvas.width = renderCanvas.width;
          visibleCanvas.height = renderCanvas.height;
        }
        // The canvas is left to fill the page holder via CSS (width/height 100%). Pinning
        // it to a fixed pixel size would leave the previous page at the wrong size while
        // the async re-render runs, which shows up as a jump when zooming; filling the
        // holder keeps the old frame smoothly scaled until the sharp one is drawn.
        // The visible context keeps an alpha channel (its white CSS background shows
        // through), so a cleared frame reads as white paper instead of opaque black.
        visibleCanvas.getContext('2d')?.drawImage(renderCanvas, 0, 0);
        onRendered?.();
        const textContent = await page.getTextContent();
        if (cancelled) return;
        textLayer = new pdfjs.TextLayer({ textContentSource: textContent, container, viewport });
        await textLayer.render();
        if (cancelled) return;
        renderedKeyRef.current = `${pageNumber}|${width}`;
        setLayerTick(tick => tick + 1);
        decorateLayer?.(container, pageNumber);
      } catch (error) {
        if (!cancelled && error?.name !== 'RenderingCancelledException' && error?.name !== 'AbortException') {
          console.error('Could not render PDF page:', error?.name || 'Unknown error');
          onRendered?.();
        }
      }
    })();
    return () => { cancelled = true; renderTask?.cancel(); textLayer?.cancel(); };
  }, [visible, pdf, pageNumber, width, onRendered, decorateLayer]);

  // Repaint this page's highlight boxes after each render and whenever the book's
  // saved highlights change while the page is on screen. While the text layer still
  // holds a different page/width, paint the cached boxes so highlights don't blink.
  // useLayoutEffect keeps this ahead of the paint for the same reason as above.
  useLayoutEffect(() => {
    if (!decorateLayer || !visible) return;
    if (renderedKeyRef.current !== `${pageNumber}|${width}`) {
      decorateLayer(null, pageNumber);
      return;
    }
    if (!layerTick) return;
    decorateLayer(textLayerRef.current, pageNumber);
  }, [visible, layerTick, decorateLayer, decorateData, pageNumber, width]);

  return <div className="reader-pdf-scroll-page" ref={holderRef} data-pdf-tone={tone} data-page={pageNumber} style={{ width: `${width}px`, aspectRatio: String(aspect) }} aria-label={`PDF page ${pageNumber}`}><canvas ref={canvasRef} /><div className="reader-pdf-text-layer textLayer" ref={textLayerRef} aria-label={`Selectable text for page ${pageNumber}`} /><div className="reader-highlight-layer" ref={highlightLayerRef} data-page={pageNumber} aria-hidden="true" /></div>;
});

function PdfScrollView({ pdf, pageNumber, zoom, tone, onPageChange, onRendered, scrollMemory, decorateLayer, decorateData }) {
  const scrollRef = useRef(null);
  const [width, setWidth] = useState(0);
  const [aspect, setAspect] = useState(8.5 / 11);
  const lastPageRef = useRef(0);
  const rafRef = useRef(0);
  const firstRenderedRef = useRef(false);
  const scrollWidthRef = useRef(0);
  // Until this timestamp the scroll handler ignores the "which page is on screen" question.
  // A zoom re-lays the column out and re-scrolls it (and the browser may clamp the offset while
  // the column shrinks), which slides a different page under the top of the viewport — that is
  // not a page turn, so the number is held until the reader scrolls again.
  const suppressPageRef = useRef(0);
  const onChangeRef = useRef(onPageChange);
  onChangeRef.current = onPageChange;
  const handlePageRendered = useCallback(() => {
    if (firstRenderedRef.current) return;
    firstRenderedRef.current = true;
    onRendered?.();
  }, [onRendered]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(entries => setWidth(entries[0]?.contentRect.width || 0));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    pdf.getPage(1).then(page => {
      const viewport = page.getViewport({ scale: 1 });
      if (!cancelled && viewport.width) setAspect(viewport.width / viewport.height);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [pdf]);

  const gap = 14;
  const pageWidth = Math.max(1, Math.round(width * zoom));
  const step = pageWidth / aspect + gap;

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || rafRef.current) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = 0;
      if (el.scrollWidth > 0 && scrollMemory?.current) scrollMemory.current.center = (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth;
      // Zoom-driven scrolling is not a page turn — the page number is only allowed to move once
      // the reader scrolls the column themselves again.
      if (Date.now() < suppressPageRef.current) return;
      const current = Math.max(1, Math.min(pdf.numPages, Math.round(el.scrollTop / step) + 1));
      if (lastPageRef.current !== current) {
        lastPageRef.current = current;
        onChangeRef.current?.(current);
      }
    });
  }, [step, pdf.numPages, scrollMemory]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !width || lastPageRef.current === pageNumber) return;
    lastPageRef.current = pageNumber;
    el.scrollTop = (pageNumber - 1) * step;
  }, [pageNumber, width, step]);

  // Hold the horizontal position steady: centre the page once it is laid out and keep
  // the same centre point while zooming, so the view never drifts sideways. A layout effect so
  // the new size is centred in the same frame it is laid out — a passive effect would let the
  // re-sized page paint off-centre for a frame, which reads as the page sliding sideways. It is
  // declared before the pinch-focus restore below so that, when a pinch set an anchor, the
  // anchor is applied last and wins.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !width) return;
    // A fresh layout means the zoom changed (or the column was resized), not that the reader
    // turned a page: hold the page number and ignore the scroll events this reflow fires.
    suppressPageRef.current = Date.now() + 400;
    lastPageRef.current = pageNumber;
    const max = el.scrollWidth - el.clientWidth;
    if (max <= 0) {
      el.scrollLeft = 0;
    } else {
      const previous = scrollWidthRef.current;
      const fraction = previous > 0 ? (el.scrollLeft + el.clientWidth / 2) / previous : (scrollMemory?.current?.center ?? 0.5);
      el.scrollLeft = Math.max(0, Math.min(max, fraction * el.scrollWidth - el.clientWidth / 2));
    }
    scrollWidthRef.current = el.scrollWidth;
  }, [pageWidth, width, scrollMemory]);

  // A pinch reports the page point it held between the fingers and where on screen that point
  // sat. Once the column has been re-laid out at the new zoom this puts the very same point
  // back in the very same place, so the page does not jump out from under the reader the
  // moment the stretched preview is replaced by the freshly rendered one. Runs as a layout
  // effect so the new scroll position is set before the browser paints the new frame.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const focus = scrollMemory?.current?.focus;
    if (!el || !width || !focus || !focus.page) return;
    scrollMemory.current.focus = null;
    const page = Math.max(1, Math.min(pdf.numPages, focus.page));
    const pageHeight = pageWidth / aspect;
    // Pages narrower than the column are centred by their auto margins, so the page's own left
    // edge sits inset from the content origin; account for that before placing the pinched point.
    const pageLeft = Math.max(0, (el.clientWidth - pageWidth) / 2);
    const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.max(0, Math.min(maxTop, (page - 1) * step + focus.y * pageHeight - focus.offsetY));
    el.scrollLeft = Math.max(0, Math.min(maxLeft, pageLeft + focus.x * pageWidth - focus.offsetX));
  }, [pageWidth, width, step, aspect, pdf.numPages, scrollMemory]);

  return <div className="reader-pdf-scroll" ref={scrollRef} onScroll={handleScroll} style={{ '--reader-pdf-gap': `${gap}px` }}><div className="reader-pdf-scroll-track">{width > 0 && Array.from({ length: pdf.numPages }, (_, index) => index + 1).map(number => <PdfScrollPage key={number} pdf={pdf} pageNumber={number} width={pageWidth} aspect={aspect} tone={tone} onRendered={handlePageRendered} decorateLayer={decorateLayer} decorateData={decorateData} />)}</div></div>;
}

// A cover is rendered from the PDF's first page, so producing one costs a download and
// parse of that page. The result is held in memory for the session and persisted, so
// reopening the shelf shows covers immediately instead of re-fetching every PDF again.
const BOOK_COVER_CACHE = new Map();
const BOOK_COVER_STORAGE_KEY = 'onh_book_covers_v1';
// Covers are base64 JPEGs. Keep the persisted set small enough to stay inside the
// localStorage quota; the oldest covers are dropped and rendered again when needed.
const BOOK_COVER_STORE_LIMIT = 40;

function readStoredBookCovers() {
  if (typeof window === 'undefined') return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(BOOK_COVER_STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const storedBookCovers = readStoredBookCovers();

function persistBookCover(bookId, dataUrl) {
  storedBookCovers[bookId] = dataUrl;
  const ids = Object.keys(storedBookCovers);
  for (let index = 0; index < ids.length - BOOK_COVER_STORE_LIMIT; index += 1) delete storedBookCovers[ids[index]];
  try {
    window.localStorage.setItem(BOOK_COVER_STORAGE_KEY, JSON.stringify(storedBookCovers));
  } catch {
    // Storage is full: the cover still shows from memory for this session.
  }
}

// Rendering a cover opens the PDF, and starting every visible cover at once saturates the
// connection so they all finish slowly. Only a couple are produced at a time.
const COVER_MAX_CONCURRENCY = 2;
let activeCoverRenders = 0;
const queuedCoverRenders = [];

function renderCoverWithSlot(task) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeCoverRenders += 1;
      task().then(resolve, reject).finally(() => {
        activeCoverRenders -= 1;
        queuedCoverRenders.shift()?.();
      });
    };
    if (activeCoverRenders < COVER_MAX_CONCURRENCY) start();
    else queuedCoverRenders.push(start);
  });
}

function BookCoverThumbnail({ book, resolveUrl }) {
  const [cover, setCover] = useState(() => BOOK_COVER_CACHE.get(book.id) || storedBookCovers[book.id] || '');
  const [shouldLoad, setShouldLoad] = useState(() => BOOK_COVER_CACHE.has(book.id) || Boolean(storedBookCovers[book.id]));
  const holderRef = useRef(null);
  const resolveUrlRef = useRef(resolveUrl);
  resolveUrlRef.current = resolveUrl;

  useEffect(() => {
    if (shouldLoad || cover) return undefined;
    const holder = holderRef.current;
    if (!holder || typeof IntersectionObserver !== 'function') { setShouldLoad(true); return undefined; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setShouldLoad(true); observer.disconnect(); }
    }, { rootMargin: '300px' });
    observer.observe(holder);
    return () => observer.disconnect();
  }, [shouldLoad, cover]);

  useEffect(() => {
    if (!shouldLoad || cover) return undefined;
    let cancelled = false;
    renderCoverWithSlot(async () => {
      if (cancelled) return;
      const isEpub = book.format === 'epub';
      try {
        const url = await resolveUrlRef.current(book);
        
        if (isEpub) {
          // For EPUB, try to get the cover image from the EPUB metadata
          const arrayBuffer = await fetch(url).then(r => r.arrayBuffer());
          const epubBook = ePub(arrayBuffer);
          await epubBook.ready;
          
          // Use the public coverUrl() method which handles archived EPUBs properly
          const coverUrl = await epubBook.coverUrl();
          
          if (coverUrl) {
            // Load the cover image and convert to data URL for caching
            const img = new Image();
            img.onload = () => {
              if (cancelled) return;
              const canvas = document.createElement('canvas');
              const maxSize = 260;
              const scale = Math.min(maxSize / img.width, maxSize / img.height, 1);
              canvas.width = Math.floor(img.width * scale);
              canvas.height = Math.floor(img.height * scale);
              const ctx = canvas.getContext('2d');
              ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
              const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
              BOOK_COVER_CACHE.set(book.id, dataUrl);
              persistBookCover(book.id, dataUrl);
              setCover(dataUrl);
              epubBook.destroy();
            };
            img.onerror = () => {
              epubBook.destroy();
              // Keep the default book icon if the cover can't be loaded.
            };
            img.src = coverUrl;
            return;
          }
          epubBook.destroy();
        } else {
          // PDF cover rendering (existing logic)
          let pdf;
          try {
            // Stream the PDF so its first page starts painting as soon as those bytes
            // arrive, instead of pdf.js pulling the file in piece-by-piece range reads.
            pdf = await pdfjs.getDocument({ url }).promise;
            const page = await pdf.getPage(1);
            const baseViewport = page.getViewport({ scale: 1 });
            const displayPixelRatio = Math.min(window.devicePixelRatio || 1, 2);
            const scale = Math.min(2.5, (260 * displayPixelRatio) / Math.max(baseViewport.width, baseViewport.height));
            const viewport = page.getViewport({ scale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.floor(viewport.width));
            canvas.height = Math.max(1, Math.floor(viewport.height));
            const context = canvas.getContext('2d', { alpha: false });
            await page.render({ canvasContext: context, viewport }).promise;
            if (cancelled) return;
            const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
            BOOK_COVER_CACHE.set(book.id, dataUrl);
            persistBookCover(book.id, dataUrl);
            setCover(dataUrl);
          } finally {
            pdf?.destroy?.();
          }
        }
      } catch {
        // Keep the default book icon if the cover can't be rendered.
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [shouldLoad, cover, book]);

  return <span className="reader-book-art" aria-hidden="true" ref={holderRef}>
    {cover ? <img className="reader-book-thumb" src={cover} alt="" decoding="async" /> : <svg viewBox="0 0 120 132"><path className="reader-book-pages" d="M23 14h76a9 9 0 0 1 9 9v91H33a10 10 0 0 1-10-10z"/><path className="reader-book-face" d="M12 14h76a9 9 0 0 1 9 9v91H22a10 10 0 0 1-10-10z"/><path className="reader-book-spine" d="M27 16v96"/><path className="reader-book-detail" d="M42 43h34"/></svg>}
  </span>;
}

export default function BooksPage({ hidden = false, authUser, authLoading = false, onRequireLogin, onReaderOpenChange, embedded = false, onBookCountChange, incomingPdf = null }) {
  const [books, setBooks] = useState([]);
  const [folders, setFolders] = useState([]);
  const [pinnedFolderIds, setPinnedFolderIds] = useState([]);
  const [activeFolderId, setActiveFolderId] = useState('folders');
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
  const [folderDialogBook, setFolderDialogBook] = useState(null);
  const [selectedBookFolderIds, setSelectedBookFolderIds] = useState([]);
  const [folderName, setFolderName] = useState('');
  const [folderCreating, setFolderCreating] = useState(false);
  const [folderSaving, setFolderSaving] = useState(false);
  const [folderManagementOpen, setFolderManagementOpen] = useState(false);
  const [folderEditingId, setFolderEditingId] = useState('');
  const [folderActionsOpen, setFolderActionsOpen] = useState(false);
  const [folderMenuInteracted, setFolderMenuInteracted] = useState(false);
  const [folderMenuId, setFolderMenuId] = useState('');
  const [folderMenuPosition, setFolderMenuPosition] = useState({ left: 0, top: 0 });
  const [folderRenaming, setFolderRenaming] = useState(null);
  const [bookMenuOpenId, setBookMenuOpenId] = useState('');
  const [bookMenuUp, setBookMenuUp] = useState(false);
  const bookMenuButtonRef = useRef(null);
  const bookMenuRef = useRef(null);
  const [bookMenuInteractedId, setBookMenuInteractedId] = useState('');
  const [bookPendingRename, setBookPendingRename] = useState(null);
  const [bookEditingName, setBookEditingName] = useState('');
  const [bookUpdating, setBookUpdating] = useState(false);
  const [folderEditingName, setFolderEditingName] = useState('');
  const [folderUpdating, setFolderUpdating] = useState(false);
  const [folderPendingRemoval, setFolderPendingRemoval] = useState(null);
  const [folderDeleting, setFolderDeleting] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [bookPendingRemoval, setBookPendingRemoval] = useState(null);
  const [addBookDialogOpen, setAddBookDialogOpen] = useState(false);
  const [selectedBookIds, setSelectedBookIds] = useState([]);
  const [addBookSearch, setAddBookSearch] = useState('');
  const [addingBooks, setAddingBooks] = useState(false);
  const [openingBook, setOpeningBook] = useState(null);
  // When a password-protected PDF is opened from the shelf or from Android's "Open with"
  // chooser, remember the source so it can be retried with the entered password.
  const [pdfPasswordRequest, setPdfPasswordRequest] = useState(null);
  const [pdfPassword, setPdfPassword] = useState('');
  const [pdfPasswordVisible, setPdfPasswordVisible] = useState(false);
  const [pdfPasswordError, setPdfPasswordError] = useState('');
  const [documentHandle, setDocumentHandle] = useState(null);
  const [bookmarkSaving, setBookmarkSaving] = useState(false);
  const [bookmarkPendingRemoval, setBookmarkPendingRemoval] = useState(null);
  // Saved highlights for the open book, the armed highlighter state, and the floating
  // recolor/remove menu shown when an existing mark is tapped.
  const [highlights, setHighlights] = useState([]);
  const [highlightMode, setHighlightMode] = useState(false);
  const [highlightColor, setHighlightColor] = useState('yellow');
  const [highlightMenu, setHighlightMenu] = useState(null);
  const [highlightToast, setHighlightToast] = useState('');
  const [highlightToastClosing, setHighlightToastClosing] = useState(false);
  const highlightsRef = useRef([]);
  const highlightModeRef = useRef(false);
  const pdfHighlightRectsRef = useRef(new Map());
  const pdfZoomRef = useRef(1);
  const highlightToastTimerRef = useRef(0);
  const highlightPointerDownRef = useRef(false);
  const highlightPointerStartRef = useRef(null);
  // True when the current press travelled far enough to be a drag (handle pull or
  // text-selection swipe) rather than a tap. The click that trails a drag must not
  // re-pick a word, or it would collapse the range the reader just adjusted.
  const highlightDragGestureRef = useRef(false);
  // Last time the armed selection visibly changed. Native handle drags adjust the
  // selection without dispatching pointermove to the page, so the click that trails
  // a handle release cannot be detected by distance — but it always lands within a
  // few hundred ms of the selection's last change.
  const highlightSelectionStampRef = useRef(0);
  // Copy of the armed selection, kept because iOS Safari collapses the live selection the
  // moment the Done button is tapped — without it the picked word/range would be lost and
  // nothing would be saved. Only non-collapsed selections overwrite it.
  const highlightRangeRef = useRef(null);
  const [readerMode, setReaderMode] = useState('pdf');
  const [pdfScroll, setPdfScroll] = useState(false);
  const [pdfTone, setPdfTone] = useState('original');
  const [readerTextTone, setReaderTextTone] = useState('original');
  const [readerControlsOpen, setReaderControlsOpen] = useState(false);
  const [readerControlsInteracted, setReaderControlsInteracted] = useState(false);
  const [readerChromeVisible, setReaderChromeVisible] = useState(true);
  const [pageNumber, setPageNumber] = useState(1);
  const pageNumberRef = useRef(1);
  const [scrubPage, setScrubPage] = useState(1);
  // The book's single bookmark page (null when it has none) and whether the reader is
  // currently sitting on it, which drives the toolbar bookmark button's on/off state.
  const bookmarkedPage = bookBookmarkPage(documentHandle?.book);
  const isOnBookmarkedPage = bookmarkedPage !== null && bookmarkedPage === pageNumber;
  const scrubRafRef = useRef(0);
  const scrubTextTimerRef = useRef(0);
  const scrubLiveRef = useRef(1);
  const [pageText, setPageText] = useState('');
  // Reading mode can show the page translated into Urdu or Hindi; 'off' shows the original.
  const [readerTranslateLang, setReaderTranslateLang] = useState('off');
  const [translatedText, setTranslatedText] = useState('');
  const [translateStatus, setTranslateStatus] = useState('');
  // Why the last translation attempt failed, straight from the server, so the reader
  // shows the real reason instead of a generic "could not translate" line.
  const [translateError, setTranslateError] = useState('');
  // Bumped by the retry button on a failed notice. Nothing else changes when the reader asks
  // again — same page, same language — so this is what re-runs the translation effect.
  const [translateAttempt, setTranslateAttempt] = useState(0);
  const translateRequestIdRef = useRef(0);
  // Track chapter index for EPUB to detect chapter start pages
  const [currentChapterIndex, setCurrentChapterIndex] = useState(0);
  const [isChapterStart, setIsChapterStart] = useState(false);
  // The dictionary gestures run from listeners registered in effects, so they read the live
  // translation state from refs instead of a stale render closure.
  const readerTranslateLangRef = useRef('off');
  const readerTranslateActiveRef = useRef(false);
  const [ocrStatus, setOcrStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploadStatus, setUploadStatus] = useState('');
  const [uploadFileName, setUploadFileName] = useState('');
  const [uploadFileSize, setUploadFileSize] = useState(0);
  const [uploadResult, setUploadResult] = useState('');
  const [uploadSkipped, setUploadSkipped] = useState([]);
  const [error, setError] = useState('');
  const [readerAssistantError, setReaderAssistantError] = useState('');
  const [question, setQuestion] = useState('');
  // Selected passage attached to the Ask Gemini composer, kept separate from the typed
  // question so the reader chooses what to ask about it instead of sending a bare phrase.
  const [selectionQuote, setSelectionQuote] = useState(null);
  const [readerQuestionFocused, setReaderQuestionFocused] = useState(false);
  // AI chat history is per-page (original behavior): each page keeps its own conversation,
  // switching pages shows that page's history, and closing the book clears everything.
  const [readerConversationsByPage, setReaderConversationsByPage] = useState({});
  const readerConversation = readerConversationsByPage[pageNumber] || [];
  const [answerKind, setAnswerKind] = useState('summary');
  // Track which page has an in-flight request so loading state never leaks across pages.
  const [assistantBusyPage, setAssistantBusyPage] = useState(0);
  const assistantBusy = assistantBusyPage === pageNumber;
  const [assistantSheetOpen, setAssistantSheetOpen] = useState(false);
  const [dictionaryLookup, setDictionaryLookup] = useState(null);
  // Selecting readable text raises a small bar over it — look the word up, or copy it —
  // rather than opening the dictionary straight away. The card only appears once the
  // dictionary icon is tapped on that bar.
  const [selectionMenu, setSelectionMenu] = useState(null);
  // More than one dictionary can be active at once, so a word can be looked up in
  // several sources in parallel and every meaning is shown side by side.
  const [dictionarySources, setDictionarySources] = useState([DEFAULT_DICTIONARY_SOURCE]);
  const [dictionaryMenuOpen, setDictionaryMenuOpen] = useState(false);
  const [dictionaryMenuClosing, setDictionaryMenuClosing] = useState(false);
  const [dictionaryMenuPosition, setDictionaryMenuPosition] = useState(null);
  const [pdfZoom, setPdfZoom] = useState(1);
  const [readerTextZoom, setReaderTextZoom] = useState(1);
  // PDF (preview) mode and Reading mode keep independent appearance settings, so
  // changing the color/zoom in one mode never affects the other.
  const activeTone = readerMode === 'pdf' ? pdfTone : readerTextTone;
  const setActiveTone = readerMode === 'pdf' ? setPdfTone : setReaderTextTone;
  const activeZoom = readerMode === 'pdf' ? pdfZoom : readerTextZoom;
  const setActiveZoom = readerMode === 'pdf' ? setPdfZoom : setReaderTextZoom;
  // Whether the reader is in its mobile layout is a window-width question, not a platform one, so
  // a narrow browser window gets the same treatment as the app on a phone. Vertical scroll is the
  // only mobile mode allowed below Fit, so the floor follows the page-navigation choice as well as
  // the width. The floor is mirrored into a ref so the save/restore paths can read the current one
  // without depending on it.
  const isMobileReader = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 760px)')?.matches;
  const pdfMinZoom = isMobileReader ? (pdfScroll ? PDF_MOBILE_SCROLL_MIN_ZOOM : PDF_MOBILE_MIN_ZOOM) : PDF_MIN_ZOOM;
  const pdfMinZoomRef = useRef(pdfMinZoom);
  pdfMinZoomRef.current = pdfMinZoom;
  // A zoom chosen under one floor can sit below the floor that applies now — one picked on a wide
  // screen, or one left behind by switching from Vertical scroll back to Page flip — so the floor is
  // applied to it whenever it rises, including a window narrowed while the reader is open.
  useLayoutEffect(() => {
    setPdfZoom(value => (value < pdfMinZoom ? pdfMinZoom : value));
  }, [pdfMinZoom]);
  // Appearance preferences are account-wide: hydrate them once the signed-in user is
  // known, then save every change so a reopen (or a new app launch) keeps the same look.
  const readerPrefsUserIdRef = useRef('');
  useEffect(() => {
    if (!authUser?.id) return;
    const stored = readStoredReaderPrefs();
    if (stored?.userId === authUser.id) {
      if (stored.pdfTone) setPdfTone(stored.pdfTone);
      if (stored.readerTextTone) setReaderTextTone(stored.readerTextTone);
      if (Number.isFinite(stored.pdfZoom)) setPdfZoom(Math.max(stored.pdfZoom, pdfMinZoomRef.current));
      if (Number.isFinite(stored.readerTextZoom)) setReaderTextZoom(stored.readerTextZoom);
      if (typeof stored.pdfScroll === 'boolean') setPdfScroll(stored.pdfScroll);
      if (Array.isArray(stored.dictionarySources)) {
        const validSources = stored.dictionarySources.filter(id => DICTIONARY_SOURCES.some(source => source.id === id));
        if (validSources.length) setDictionarySources(validSources);
      } else if (DICTIONARY_SOURCES.some(source => source.id === stored.dictionarySource)) {
        // Older accounts stored a single dictionary; carry it over as the first pick.
        setDictionarySources([stored.dictionarySource]);
      }
    } else {
      // Fresh account (or a different user on this device): start from the defaults so
      // one account's appearance never carries over to another.
      setPdfTone('original');
      setReaderTextTone('original');
      setPdfZoom(1);
      setReaderTextZoom(1);
      setPdfScroll(false);
      setDictionarySources([DEFAULT_DICTIONARY_SOURCE]);
    }
    readerPrefsUserIdRef.current = authUser.id;
  }, [authUser?.id]);
  useEffect(() => {
    if (!authUser?.id || readerPrefsUserIdRef.current !== authUser.id) return;
    saveReaderPrefs(authUser.id, { pdfTone, readerTextTone, pdfZoom, readerTextZoom, pdfScroll, dictionarySources });
    window.dispatchEvent(new CustomEvent(READER_DICTIONARY_SOURCES_EVENT, { detail: { userId: authUser.id, dictionarySources } }));
  }, [authUser?.id, pdfTone, readerTextTone, pdfZoom, readerTextZoom, pdfScroll, dictionarySources]);
  useEffect(() => {
    const syncDictionarySources = event => {
      if (event.detail?.userId !== authUser?.id || !Array.isArray(event.detail.dictionarySources)) return;
      const valid = event.detail.dictionarySources.filter(id => DICTIONARY_SOURCES.some(source => source.id === id));
      if (!valid.length) return;
      setDictionarySources(current => current.length === valid.length && current.every((id, index) => id === valid[index]) ? current : valid);
    };
    window.addEventListener(READER_DICTIONARY_SOURCES_EVENT, syncDictionarySources);
    return () => window.removeEventListener(READER_DICTIONARY_SOURCES_EVENT, syncDictionarySources);
  }, [authUser?.id]);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const fileInput = useRef(null);
  const pdfRef = useRef(null);
  // The pdf.js worker the open document was handed, so it can be ended with the document.
  const pdfWorkerRef = useRef(null);
  const ocrRequestIdRef = useRef(0);
  // EPUB book data for reading mode
  const epubRef = useRef(null);
  const epubPagesRef = useRef([]);
  const activeBookIdRef = useRef('');
  const readerDocumentRef = useRef(null);
  // Remembers the horizontal centre of the PDF view so it survives zooming and
  // switching between PDF and Reading mode (the PDF viewer remounts on switch).
  const pdfViewMemoryRef = useRef({ center: 0.5 });
  const readerControlsRef = useRef(null);
  const readerQuestionInputRef = useRef(null);
  const readerPageFlipRef = useRef(null);
  const readerSheetContentRef = useRef(null);
  const dictionaryPopoverRef = useRef(null);
  const selectionBarRef = useRef(null);
  // Mirrors the AI composer state for selectionchange listeners, which must see the
  // current quote instead of a stale closure, and tracks the newest assistant request.
  const selectionQuoteRef = useRef(null);
  selectionQuoteRef.current = selectionQuote;
  const assistantRequestIdRef = useRef(0);
  const setReaderConversation = useCallback((valueOrUpdater, page = pageNumberRef.current) => {
    const targetPage = Math.max(1, Math.trunc(Number(page) || pageNumberRef.current || 1));
    setReaderConversationsByPage(current => {
      const previous = current[targetPage] || [];
      const next = typeof valueOrUpdater === 'function' ? valueOrUpdater(previous) : valueOrUpdater;
      return next === previous ? current : { ...current, [targetPage]: next };
    });
  }, []);
  const dictionaryMenuButtonRef = useRef(null);
  const dictionaryMenuRef = useRef(null);
  const dictionaryMenuCloseTimerRef = useRef(0);
  const readerTouchStartRef = useRef(null);
  // Two-finger pinch state for the PDF view: the distance between the fingers when the
  // gesture began and the zoom level at that moment, so each move can be scaled against it.
  const readerPinchRef = useRef(null);
  const readerPdfViewerRef = useRef(null);
  const readerLastTapRef = useRef(null);
  const readerChromeToggleTimerRef = useRef(null);
  const dictionaryLongPressTimerRef = useRef(null);
  const dictionarySelectionTimerRef = useRef(null);
  const dictionaryPointerSelectionRef = useRef(null);
  const dictionaryPointerSelectionChangedRef = useRef(false);
  const dictionaryRequestIdRef = useRef(0);
  const bookHashCacheRef = useRef(new Map());
  const signedBookUrlCacheRef = useRef(new Map());
  const ignoreReaderClickUntilRef = useRef(0);
  const skipChromeToggleForNextClickRef = useRef(false);

  // Resolved once the first page of a freshly opened book has actually been painted, so
  // the page-text pipeline starts behind the visible page instead of alongside it.
  // Reading an image-only page for OCR rasterizes that page a second time on the main
  // thread, which competes directly with the frame the reader is waiting for.
  const firstPagePaintRef = useRef(null);

  const handleInitialPageRendered = useCallback(() => {
    setOpeningBook(null);
    firstPagePaintRef.current?.();
    firstPagePaintRef.current = null;
  }, []);

  function waitForFirstPagePaint() {
    return new Promise(resolve => {
      firstPagePaintRef.current = resolve;
      // A page that never reports back must not leave the text pipeline waiting forever.
      window.setTimeout(() => {
        if (firstPagePaintRef.current === resolve) {
          firstPagePaintRef.current = null;
          resolve();
        }
      }, 1500);
    });
  }

  function getSignedBookUrl(book) {
    const cached = signedBookUrlCacheRef.current.get(book.id);
    if (cached?.url && cached.expiresAt > Date.now() + 60_000) return Promise.resolve(cached.url);
    if (cached?.promise) return cached.promise;
    const promise = supabase.storage.from('user-books').createSignedUrl(book.storage_path, 24 * 60 * 60).then(({ data, error: signedUrlError }) => {
      if (signedUrlError) throw signedUrlError;
      const url = data.signedUrl;
      signedBookUrlCacheRef.current.set(book.id, { url, expiresAt: Date.now() + 23 * 60 * 60 * 1000 });
      return url;
    }).catch(error => {
      signedBookUrlCacheRef.current.delete(book.id);
      throw error;
    });
    signedBookUrlCacheRef.current.set(book.id, { promise });
    return promise;
  }

  function prewarmBookUrl(book) {
    if (!supabase || !authUser) return;
    // A touch starts with pointerdown, so booting the worker here means it is already
    // running by the time the tap's click handler opens the book.
    warmReaderPdfWorker();
    getSignedBookUrl(book).catch(() => {});
  }

  // Shuts the open document down and ends the worker that was serving it. Unless the
  // reader is going away for good, a replacement worker is booted so the next book opens
  // without paying for the worker startup.
  const releaseReaderDocument = useCallback((rearm = true) => {
    const pdf = pdfRef.current;
    const slot = pdfWorkerRef.current;
    pdfRef.current = null;
    pdfWorkerRef.current = null;
    if (!pdf && !slot) return;
    Promise.resolve(pdf?.destroy?.()).catch(() => {}).then(() => retireReaderPdfWorker(slot, rearm));
  }, []);

  // Boot the spare pdf.js worker as soon as the shelf is on screen, so the first
  // book tap does not pay for worker startup even when no hover or touch lands
  // on a book card first.
  useEffect(() => {
    if (hidden || authLoading || !authUser) return;
    warmReaderPdfWorker();
  }, [hidden, authLoading, authUser]);

  useEffect(() => () => {
    releaseReaderDocument(false);
    readerPageFlipRef.current?.cancel?.();
    if (scrubRafRef.current) window.cancelAnimationFrame(scrubRafRef.current);
    window.clearTimeout(scrubTextTimerRef.current);
    window.clearTimeout(readerChromeToggleTimerRef.current);
  }, []);

  useEffect(() => {
    if (assistantSheetOpen && readerSheetContentRef.current) {
      readerSheetContentRef.current.scrollTop = readerSheetContentRef.current.scrollHeight;
    }
  }, [readerConversation, assistantBusy, assistantSheetOpen]);

  useEffect(() => {
    if (!assistantSheetOpen) setSelectionQuote(null);
  }, [assistantSheetOpen]);

  useEffect(() => {
    if (!readerControlsOpen) return undefined;
    const dismiss = event => {
      if (event.target.closest?.('.reader-controls-toggle')) return;
      if (!readerControlsRef.current?.contains(event.target)) {
        setReaderControlsOpen(false);
        if (readerDocumentRef.current?.querySelector('.reader-pdf-viewer, .reader-text')?.contains(event.target)) {
          skipChromeToggleForNextClickRef.current = true;
        }
      }
    };
    const dismissOnEscape = event => {
      if (event.key === 'Escape') setReaderControlsOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [readerControlsOpen]);

  useEffect(() => {
    if (!dictionaryLookup) return undefined;
    const dismiss = event => {
      if (event.type === 'keydown' && event.key === 'Escape') {
        closeReaderDictionary();
        return;
      }
      if (event.type === 'pointerdown') {
        if (dictionaryPopoverRef.current?.contains(event.target) || dictionaryMenuRef.current?.contains(event.target)) {
          // Tapping the card (or the open list) shouldn't close the lookup. A tap
          // anywhere in the card other than the source button itself just dismisses
          // the dictionary list so the definition is readable again.
          if (!dictionaryMenuRef.current?.contains(event.target) && !event.target.closest?.('.reader-dictionary-source-menu')) {
            closeDictionaryMenu();
          }
          dictionaryPointerSelectionRef.current = null;
          return;
        }
        dictionaryPointerSelectionRef.current = window.getSelection?.()?.toString().trim() || '';
        dictionaryPointerSelectionChangedRef.current = false;
        return;
      }
      if (event.type === 'pointerup') {
        if (dictionaryPointerSelectionRef.current === null) return;
        const currentSelection = window.getSelection?.()?.toString().trim() || '';
        const selectionChanged = dictionaryPointerSelectionChangedRef.current || currentSelection !== dictionaryPointerSelectionRef.current;
        dictionaryPointerSelectionRef.current = null;
        dictionaryPointerSelectionChangedRef.current = false;
        if (selectionChanged) {
          const currentRange = window.getSelection?.()?.rangeCount ? window.getSelection().getRangeAt(0) : null;
          if (currentSelection && currentRange && readableSurfaceFor(currentRange.commonAncestorContainer)) {
            ignoreReaderClickUntilRef.current = Date.now() + 500;
            return;
          }
          closeReaderDictionary();
          return;
        }
        if (readerDocumentRef.current?.querySelector('.reader-pdf-viewer, .reader-text')?.contains(event.target)) {
          ignoreReaderClickUntilRef.current = Date.now() + 500;
        }
        closeReaderDictionary();
        return;
      }
      if (event.type === 'pointercancel') {
        // Mobile fires pointercancel as soon as a touch turns into a scroll gesture, so a
        // drag over the card or the open list must never dismiss the lookup. The lookup's
        // text selection (dropped when the list opens) can no longer identify that gesture,
        // so the marker the pointerdown leaves on the card is used instead.
        const startedOnCard = dictionaryPointerSelectionRef.current === null;
        dictionaryPointerSelectionRef.current = null;
        if (startedOnCard) return;
        const selection = window.getSelection?.();
        const selectedRange = selection?.rangeCount ? selection.getRangeAt(0) : null;
        const selectedText = selection?.toString().trim();
        if (selectedText && selectedRange && readableSurfaceFor(selectedRange.commonAncestorContainer)) {
          // Mobile browsers may cancel the original pointer when long-press
          // enters native text selection. Keep the lookup open so its handles
          // can be adjusted without requiring another gesture.
          ignoreReaderClickUntilRef.current = Date.now() + 500;
          return;
        }
        dictionaryPointerSelectionChangedRef.current = false;
        closeReaderDictionary();
        return;
      }
      if (event.type === 'scroll' && dictionaryPointerSelectionRef.current !== null && dictionaryPointerSelectionChangedRef.current) return;
      // Scrolling inside the card or the source list is a normal interaction. The list is a
      // portal on document.body, so it isn't inside the card's ref and would otherwise count
      // as an outside scroll and dismiss everything mid-gesture.
      if (event.type === 'scroll' && (dictionaryPopoverRef.current?.contains(event.target) || dictionaryMenuRef.current?.contains(event.target))) return;
      if (event.type === 'scroll' || event.type === 'resize') closeReaderDictionary();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('pointerup', dismiss);
    document.addEventListener('pointercancel', dismiss);
    document.addEventListener('keydown', dismiss);
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('pointerup', dismiss);
      document.removeEventListener('pointercancel', dismiss);
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [dictionaryLookup]);

  // A newly highlighted passage replaces the AI quote and starts a clean conversation:
  // follow-ups belong to that passage, and answers about an earlier selection can never
  // be sent as history for the new one.
  const startNewSelectionPassage = useCallback(text => {
    const quote = String(text || '').trim().slice(0, 2000);
    if (!quote) return;
    assistantRequestIdRef.current += 1;
    setAssistantBusyPage(0);
    setSelectionQuote({ text: quote, page: pageNumberRef.current });
    setReaderAssistantError('');
    setQuestion('');
    setAnswerKind('question');
  }, []);

  useEffect(() => {
    const updateForSelection = () => {
      // While the highlighter is armed, selections are meant for marking text.
      if (highlightModeRef.current) return;
      const selection = window.getSelection?.();
      const selectedText = selection?.toString().trim();
      const selectedRange = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (dictionaryPointerSelectionRef.current !== null && selectedText !== dictionaryPointerSelectionRef.current) {
        dictionaryPointerSelectionChangedRef.current = true;
      }
      // A pending open is abandoned whenever the selection moves again, so the bar always
      // reflects the range the reader actually settled on.
      window.clearTimeout(dictionarySelectionTimerRef.current);
      // The card owns the screen while it is open; the bar only returns once it is closed.
      if (dictionaryLookup) return;
      if (!selectedText) { setSelectionMenu(null); return; }
      if (!selectedRange || !readableSurfaceFor(selectedRange.commonAncestorContainer)) return;
      dictionarySelectionTimerRef.current = window.setTimeout(() => {
        const currentSelection = window.getSelection?.();
        const currentText = currentSelection?.toString().trim();
        const currentRange = currentSelection?.rangeCount ? currentSelection.getRangeAt(0) : null;
        if (!currentText || !currentRange || !readableSurfaceFor(currentRange.commonAncestorContainer)) return;
        // Once the reader has attached a passage to Ask AI, highlighting a different
        // passage re-scopes the composer immediately — even if they type into the
        // question box directly instead of tapping Ask AI on the selection bar.
        if (selectionQuoteRef.current && currentText.slice(0, 2000) !== selectionQuoteRef.current.text) {
          startNewSelectionPassage(currentText);
        }
        openSelectionMenu(currentText, currentRange.getBoundingClientRect(), sentenceAroundRange(currentRange));
      }, 180);
    };
    document.addEventListener('selectionchange', updateForSelection);
    return () => {
      document.removeEventListener('selectionchange', updateForSelection);
      window.clearTimeout(dictionarySelectionTimerRef.current);
    };
  }, [dictionaryLookup, documentHandle, startNewSelectionPassage]);

  // The bar lives just as long as the selection does: a press outside it, a scroll, a resize
  // or Escape takes it away. A press on the page text is exempt because it starts the next
  // selection — selectionchange repositions the bar once that gesture settles.
  useEffect(() => {
    if (!selectionMenu) return undefined;
    const dismiss = event => {
      if (event.type === 'keydown') {
        if (event.key === 'Escape') closeSelectionMenu();
        return;
      }
      if (event.type === 'pointerdown') {
        if (selectionBarRef.current?.contains(event.target)) return;
        if (event.target.closest?.('.reader-text, .reader-pdf-text-layer')) return;
        closeSelectionMenu();
        return;
      }
      closeSelectionMenu();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss);
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [selectionMenu]);

  // Close the selection bar when the AI sheet opens or highlight mode starts
  useEffect(() => {
    if (assistantSheetOpen || highlightMode) {
      setSelectionMenu(null);
    }
  }, [assistantSheetOpen, highlightMode]);

  useEffect(() => () => {
    window.clearTimeout(dictionaryLongPressTimerRef.current);
    window.clearTimeout(dictionarySelectionTimerRef.current);
  }, []);

  useEffect(() => {
    const updateFullscreen = () => setIsFullscreen(document.fullscreenElement === readerDocumentRef.current);
    document.addEventListener('fullscreenchange', updateFullscreen);
    return () => document.removeEventListener('fullscreenchange', updateFullscreen);
  }, []);

  useLayoutEffect(() => {
    if (!documentHandle) return undefined;
    const layout = readerDocumentRef.current;
    const toolbar = layout?.querySelector('.reader-sticky-toolbar');
    const dock = layout?.querySelector('.reader-action-dock');
    if (!layout || !toolbar || !dock) return undefined;
    const updateReaderInsets = () => {
      const mobileReader = window.matchMedia('(max-width: 760px)').matches;
      const keyboardReaderMode = readerQuestionFocused && mobileReader;
      layout.style.setProperty('--reader-toolbar-height', `${readerChromeVisible && !keyboardReaderMode ? toolbar.getBoundingClientRect().height : 0}px`);
      layout.style.setProperty('--reader-dock-height', `${dock.getBoundingClientRect().height}px`);
      const viewer = layout.querySelector('.reader-pdf-viewer');
      if (viewer) {
        const toolbarHeight = readerChromeVisible && !keyboardReaderMode ? toolbar.getBoundingClientRect().height : 0;
        const dockHeight = dock.getBoundingClientRect().height;
        const visibleStageHeight = mobileReader
          ? Math.max(0, window.innerHeight - toolbarHeight - dockHeight)
          : Math.max(0, dock.getBoundingClientRect().top - viewer.getBoundingClientRect().top);
        layout.style.setProperty('--reader-stage-height', `${visibleStageHeight}px`);
      } else {
        layout.style.removeProperty('--reader-stage-height');
      }
      const viewport = window.visualViewport;
      // The visual viewport also shrinks during native pinch zoom. Only use it
      // for keyboard avoidance; otherwise keep the reader anchored to the
      // layout viewport so zooming the page cannot collapse its PDF stage.
      const viewportHeight = keyboardReaderMode ? (viewport?.height ?? window.innerHeight) : window.innerHeight;
      layout.style.setProperty('--reader-viewport-height', `${viewportHeight}px`);
      layout.style.setProperty('--reader-keyboard-inset', `${keyboardReaderMode ? Math.max(0, window.innerHeight - viewportHeight) : 0}px`);
    };
    updateReaderInsets();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(updateReaderInsets) : null;
    observer?.observe(toolbar);
    observer?.observe(dock);
    window.addEventListener('resize', updateReaderInsets);
    window.visualViewport?.addEventListener('resize', updateReaderInsets);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateReaderInsets);
      window.visualViewport?.removeEventListener('resize', updateReaderInsets);
      layout.style.removeProperty('--reader-toolbar-height');
      layout.style.removeProperty('--reader-dock-height');
      layout.style.removeProperty('--reader-stage-height');
      layout.style.removeProperty('--reader-viewport-height');
      layout.style.removeProperty('--reader-keyboard-inset');
    };
  }, [documentHandle, readerChromeVisible, readerQuestionFocused, readerMode]);

  // PDF stage scroll resets on each page/mode change. The Reading-mode surface is
  // reset by its own layout effect once the new page's text renders.
  useLayoutEffect(() => {
    const layout = readerDocumentRef.current;
    if (!layout) return;
    const pdfStage = layout.querySelector('.reader-pdf-stage');
    if (pdfStage) pdfStage.scrollTop = 0;
  }, [pageNumber, readerMode]);

  const loadBooks = useCallback(async () => {
    if (!supabase || !authUser) { setBooks([]); setFolders([]); return; }
    setLoading(true);
    setError('');
    const [booksResult, foldersResult, membershipsResult] = await Promise.all([
      supabase.from('user_books').select(BOOK_LIST_COLUMNS_WITH_BOOKMARK).order('created_at', { ascending: false }),
      supabase.from('user_book_folders').select('id,name,created_at').order('created_at', { ascending: true }),
      supabase.from('user_book_folder_memberships').select('book_id,folder_id')
    ]);
    // Older projects without the bookmark migration reject the extra column; retry
    // without it so the bookshelf still loads instead of failing outright.
    const finalBooksResult = booksResult.error && booksResult.error.code === 'PGRST204' && /bookmark_page/i.test(String(booksResult.error.message || ''))
      ? await supabase.from('user_books').select(BOOK_LIST_COLUMNS).order('created_at', { ascending: false })
      : booksResult;
    if (finalBooksResult.error) setError(friendlyError(finalBooksResult.error));
    else {
      const folderIdsByBook = new Map();
      for (const membership of membershipsResult.data || []) {
        const assigned = folderIdsByBook.get(membership.book_id) || [];
        assigned.push(membership.folder_id);
        folderIdsByBook.set(membership.book_id, assigned);
      }
      const loadedBooks = (finalBooksResult.data || []).map(book => ({ ...book, folder_ids: folderIdsByBook.get(book.id) || [] }));
      setBooks(loadedBooks);
      setSelectedId(current => loadedBooks.some(book => book.id === current) ? current : '');
    }
    if (foldersResult.error) setError(friendlyError(foldersResult.error));
    else setFolders(foldersResult.data || []);
    if (membershipsResult.error) setError(friendlyError(membershipsResult.error));
    setLoading(false);
  }, [authUser]);

  useEffect(() => { loadBooks(); }, [loadBooks]);
  // Keep the Library's Books tab count in sync with the bookmarked books it lists.
  useEffect(() => { onBookCountChange?.(books.filter(book => bookBookmarkPage(book) !== null).length); }, [books, onBookCountChange]);
  useEffect(() => { setActiveFolderId('folders'); }, [authUser?.id]);
  useEffect(() => { setPinnedFolderIds(readStoredPinnedFolders(authUser?.id)); }, [authUser?.id]);
  useEffect(() => { if (activeFolderId !== 'folders') setFolderMenuId(''); }, [activeFolderId]);
  useEffect(() => {
    if (!folderMenuId) return undefined;
    const closeMenu = () => setFolderMenuId('');
    window.addEventListener('resize', closeMenu);
    window.addEventListener('scroll', closeMenu, true);
    return () => {
      window.removeEventListener('resize', closeMenu);
      window.removeEventListener('scroll', closeMenu, true);
    };
  }, [folderMenuId]);

  // Upload outcome notes (success and skipped duplicates) clear themselves after a few
  // seconds so the bookshelf stays tidy; genuine upload errors stay until the next try.
  useEffect(() => {
    if (!uploadResult && uploadSkipped.length === 0) return undefined;
    const timer = window.setTimeout(() => { setUploadResult(''); setUploadSkipped([]); }, 6000);
    return () => window.clearTimeout(timer);
  }, [uploadResult, uploadSkipped]);

  function toggleFolderPin(folderId) {
    setPinnedFolderIds(current => {
      if (current.includes(folderId)) {
        const next = current.filter(id => id !== folderId);
        saveStoredPinnedFolders(authUser?.id, next);
        return next;
      }
      if (current.length >= MAX_PINNED_FOLDERS) return current;
      const next = [...current, folderId];
      saveStoredPinnedFolders(authUser?.id, next);
      return next;
    });
  }

  // Folder options are revealed by long-pressing a card (or right-clicking on desktop),
  // so no per-folder control clutters the grid.
  const folderLongPressTimerRef = useRef(0);
  const folderLongPressStartRef = useRef(null);
  const folderLongPressAtRef = useRef(0);

  function cancelFolderLongPress() {
    window.clearTimeout(folderLongPressTimerRef.current);
    folderLongPressTimerRef.current = 0;
    folderLongPressStartRef.current = null;
  }

  // Anchor the menu to the card but clamp it inside the window so it is never clipped
  // by the screen edges, and flip it above the card when there is no room below.
  // Flip the PDF card options menu upward when opening downward would clip it
  // below the viewport or behind the bottom navigation bar.
  function shouldOpenBookMenuUp(buttonRect, menuHeight = 170) {
    const gap = 7;
    const headerBottom = document.getElementById('pageTop')?.getBoundingClientRect().bottom ?? 0;
    const bottomNavTop = document.querySelector('.bottom-navigation-shell')?.getBoundingClientRect().top ?? window.innerHeight;
    const topLimit = Math.max(10, headerBottom + 8);
    const bottomLimit = Math.min(window.innerHeight, bottomNavTop) - 10;
    const spaceBelow = bottomLimit - (buttonRect.bottom + gap);
    const spaceAbove = (buttonRect.top - gap) - topLimit;
    return spaceBelow < menuHeight && spaceAbove > spaceBelow;
  }

  function toggleBookMenu(event, bookId) {
    setBookMenuInteractedId(bookId);
    if (bookMenuOpenId === bookId) {
      setBookMenuOpenId('');
      return;
    }
    const button = event.currentTarget;
    bookMenuButtonRef.current = button;
    setBookMenuUp(shouldOpenBookMenuUp(button.getBoundingClientRect()));
    setBookMenuOpenId(bookId);
  }

  useLayoutEffect(() => {
    if (!bookMenuOpenId) return undefined;
    const updateBookMenuDirection = () => {
      if (!bookMenuButtonRef.current || !bookMenuRef.current) return;
      const buttonRect = bookMenuButtonRef.current.getBoundingClientRect();
      const menuHeight = bookMenuRef.current.offsetHeight || 170;
      setBookMenuUp(shouldOpenBookMenuUp(buttonRect, menuHeight));
    };
    updateBookMenuDirection();
    window.addEventListener('resize', updateBookMenuDirection);
    return () => window.removeEventListener('resize', updateBookMenuDirection);
  }, [bookMenuOpenId]);

  function openFolderMenuAt(card, folder) {
    const rect = card.getBoundingClientRect();
    const margin = 10;
    const menuWidth = 180;
    const menuHeight = 172;
    const left = Math.min(Math.max(margin, rect.right - menuWidth), window.innerWidth - menuWidth - margin);
    let top = rect.bottom + 8;
    if (top + menuHeight > window.innerHeight - margin) top = Math.max(margin, rect.top - menuHeight - 8);
    setFolderMenuPosition({ left, top });
    setFolderMenuId(folder.id);
  }

  function startFolderLongPress(event, folder) {
    if (event.button && event.button !== 0) return;
    cancelFolderLongPress();
    const card = event.currentTarget;
    folderLongPressStartRef.current = { x: event.clientX, y: event.clientY };
    folderLongPressTimerRef.current = window.setTimeout(() => {
      folderLongPressAtRef.current = Date.now();
      openFolderMenuAt(card, folder);
    }, 480);
  }

  function moveFolderLongPress(event) {
    const start = folderLongPressStartRef.current;
    if (!start || !folderLongPressTimerRef.current) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancelFolderLongPress();
  }

  function handleFolderCardClick(folder) {
    // Swallow the click the browser fires right after a long press, so the menu stays put.
    if (Date.now() - folderLongPressAtRef.current < 700) return;
    setFolderMenuId('');
    setActiveFolderId(folder.id);
  }

  function openFolderMenu(event, folder) {
    event.preventDefault();
    cancelFolderLongPress();
    folderLongPressAtRef.current = Date.now();
    openFolderMenuAt(event.currentTarget, folder);
  }

  function openFolderRename(folder) {
    setFolderMenuId('');
    setFolderEditingId(folder.id);
    setFolderEditingName(folder.name);
    setError('');
    setFolderRenaming(folder);
  }

  async function createFolder(event) {
    event.preventDefault();
    const name = folderName.trim();
    if (!name || !supabase || !authUser) return;
    setFolderCreating(true);
    setError('');
    const { data, error: insertError } = await supabase.from('user_book_folders').insert({ name }).select('id,name,created_at').single();
    if (insertError) setError(insertError.code === '23505' ? 'A folder with that name already exists.' : friendlyError(insertError));
    else {
      setFolders(current => [...current, data]);
      setActiveFolderId(data.id);
      setFolderName('');
      setFolderDialogOpen(false);
    }
    setFolderCreating(false);
  }

  async function renameFolder(folder) {
    const name = folderEditingName.trim();
    if (!name || !supabase || !authUser) return;
    setFolderUpdating(true);
    setError('');
    const { data, error: updateError } = await supabase.from('user_book_folders').update({ name }).eq('id', folder.id).select('id,name,created_at').single();
    if (updateError) {
      const message = String(updateError.message || '');
      if (updateError.code === '23505') setError('A folder with that name already exists.');
      else if (updateError.code === '42501' || updateError.code === 'PGRST116' || /row-level security|permission denied/i.test(message)) {
        setError('Folder renaming is not enabled in Supabase yet. Run supabase/migrations/202612080003_user_book_folder_rename.sql in the Supabase SQL Editor, then reload My Books.');
      } else setError(friendlyError(updateError));
    }
    else {
      setFolders(current => current.map(item => item.id === folder.id ? data : item));
      setFolderEditingId('');
      setFolderEditingName('');
      setFolderRenaming(null);
    }
    setFolderUpdating(false);
  }

  async function renameBook(event) {
    event.preventDefault();
    const book = bookPendingRename;
    const title = bookEditingName.trim();
    if (!book || !title || !supabase || !authUser) return;
    setBookUpdating(true);
    setError('');
    const { data, error: updateError } = await supabase.from('user_books').update({ title }).eq('id', book.id).select('id,title,storage_path,file_size,page_count,created_at').single();
    if (updateError) {
      const message = String(updateError.message || '');
      if (updateError.code === '42501' || updateError.code === 'PGRST116' || /row-level security|permission denied/i.test(message)) {
        setError('Book renaming is not enabled in Supabase yet. Run supabase/migrations/202612080004_user_book_rename.sql in the Supabase SQL Editor, then reload My Books.');
      } else setError(friendlyError(updateError));
    }
    else {
      setBooks(current => current.map(item => item.id === book.id ? { ...item, ...data } : item));
      setBookPendingRename(null);
      setBookEditingName('');
    }
    setBookUpdating(false);
  }

  async function deleteFolder(folder) {
    if (!supabase || !authUser) return;
    setFolderDeleting(true);
    setError('');
    const { error: deleteError } = await supabase.from('user_book_folders').delete().eq('id', folder.id);
    if (deleteError) setError(friendlyError(deleteError));
    else {
      setFolders(current => current.filter(item => item.id !== folder.id));
      setBooks(current => current.map(book => ({ ...book, folder_ids: (book.folder_ids || []).filter(id => id !== folder.id) })));
      if (activeFolderId === folder.id) setActiveFolderId('folders');
      setPinnedFolderIds(current => {
        if (!current.includes(folder.id)) return current;
        const next = current.filter(id => id !== folder.id);
        saveStoredPinnedFolders(authUser.id, next);
        return next;
      });
      setFolderPendingRemoval(null);
    }
    setFolderDeleting(false);
  }

  function openBookFolders(book) {
    setFolderDialogBook(book);
    setSelectedBookFolderIds(book.folder_ids || []);
    setFolderDialogOpen(true);
  }

  async function saveBookFolders(event) {
    event.preventDefault();
    if (!supabase || !authUser || !folderDialogBook) return;
    setFolderSaving(true);
    setError('');
    const bookId = folderDialogBook.id;
    const existing = new Set(folderDialogBook.folder_ids || []);
    const selected = new Set(selectedBookFolderIds);
    const toAdd = [...selected].filter(folderId => !existing.has(folderId));
    const toRemove = [...existing].filter(folderId => !selected.has(folderId));
    let saveError = null;
    if (toAdd.length) {
      const result = await supabase.from('user_book_folder_memberships').insert(toAdd.map(folderId => ({ book_id: bookId, folder_id: folderId, user_id: authUser.id })));
      saveError = result.error;
    }
    if (!saveError && toRemove.length) {
      const result = await supabase.from('user_book_folder_memberships').delete().eq('book_id', bookId).in('folder_id', toRemove);
      saveError = result.error;
    }
    if (saveError) setError(friendlyError(saveError));
    else {
      setBooks(current => current.map(book => book.id === bookId ? { ...book, folder_ids: selectedBookFolderIds } : book));
      setFolderDialogOpen(false);
      setFolderDialogBook(null);
    }
    setFolderSaving(false);
  }

  function openAddBookDialog() {
    setSelectedBookIds([]);
    setAddBookSearch('');
    setError('');
    setAddBookDialogOpen(true);
  }

  async function addBooksToFolder(event) {
    event.preventDefault();
    if (!supabase || !authUser || !activeFolder || selectedBookIds.length === 0) return;
    setAddingBooks(true);
    setError('');
    const memberships = selectedBookIds.map(bookId => ({ book_id: bookId, folder_id: activeFolder.id, user_id: authUser.id }));
    const { error } = await supabase.from('user_book_folder_memberships').insert(memberships);
    if (error) setError(friendlyError(error));
    else {
      setBooks(current => current.map(book => {
        if (selectedBookIds.includes(book.id)) {
          return { ...book, folder_ids: [...(book.folder_ids || []), activeFolder.id] };
        }
        return book;
      }));
      setAddBookDialogOpen(false);
      setSelectedBookIds([]);
    }
    setAddingBooks(false);
  }
  const animatePageFlip = useCallback((direction, mode, tone = 'original') => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
    const reader = readerDocumentRef.current;
    const surface = reader?.querySelector(mode === 'pdf' ? '.reader-pdf-viewer' : '.reader-text');
    const page = mode === 'pdf' ? surface?.querySelector('.reader-pdf-page-frame') : surface;
    if (!surface || !page || typeof Element.prototype.animate !== 'function') return;

    readerPageFlipRef.current?.cancel?.();
    const viewportRect = surface.getBoundingClientRect();
    const pageRect = page.getBoundingClientRect();
    if (!viewportRect.width || !viewportRect.height || !pageRect.width || !pageRect.height) return;

    const actionDock = reader.querySelector('.reader-action-dock');
    const dockTop = actionDock?.getBoundingClientRect().top ?? window.innerHeight;
    const clipTop = Math.max(0, viewportRect.top);
    const clipBottom = Math.min(window.innerHeight, dockTop, viewportRect.bottom);
    const clipLeft = Math.max(0, viewportRect.left);
    const clipRight = Math.min(window.innerWidth, viewportRect.right);
    if (clipBottom <= clipTop || clipRight <= clipLeft) return;

    const viewport = document.createElement('div');
    Object.assign(viewport.style, {
      position: 'fixed', left: `${clipLeft}px`, top: `${clipTop}px`,
      width: `${clipRight - clipLeft}px`, height: `${clipBottom - clipTop}px`, overflow: 'hidden',
      zIndex: '249', pointerEvents: 'none', perspective: '1800px', contain: 'layout paint style'
    });
    const sheet = document.createElement('div');
    Object.assign(sheet.style, {
      position: 'absolute', left: `${pageRect.left - clipLeft}px`, top: `${pageRect.top - clipTop}px`,
      width: `${pageRect.width}px`, height: `${pageRect.height}px`, transformStyle: 'preserve-3d',
      transformOrigin: direction === 'forward' ? 'left center' : 'right center',
      boxShadow: '0 0 24px rgba(0,0,0,.22)', willChange: 'transform'
    });
    const front = document.createElement('div');
    const pdfPageBackground = tone === 'dark' ? '#252a33' : tone === 'gray' ? '#454b57' : tone === 'sepia' ? '#f3e2bf' : '#fff';
    const pdfToneFilter = tone === 'dark' ? 'invert(1) hue-rotate(180deg)' : tone === 'gray' ? 'grayscale(1) invert(1) contrast(.52)' : tone === 'sepia' ? 'sepia(.8) brightness(.94) contrast(.95)' : 'none';
    Object.assign(front.style, {
      position: 'absolute', inset: '0', overflow: 'hidden', backfaceVisibility: 'hidden',
      background: mode === 'pdf' ? pdfPageBackground : (getComputedStyle(page).backgroundColor === 'rgba(0, 0, 0, 0)' ? 'var(--bg)' : getComputedStyle(page).backgroundColor)
    });

    let flipClone = null;
    if (mode === 'pdf') {
      const sourceCanvas = page.querySelector('canvas');
      if (!sourceCanvas) return;
      const snapshot = document.createElement('canvas');
      const scale = Math.min(1, 1400 / Math.max(sourceCanvas.width, sourceCanvas.height));
      snapshot.width = Math.max(1, Math.round(sourceCanvas.width * scale));
      snapshot.height = Math.max(1, Math.round(sourceCanvas.height * scale));
      snapshot.getContext('2d')?.drawImage(sourceCanvas, 0, 0, snapshot.width, snapshot.height);
      const image = document.createElement('img');
      image.src = snapshot.toDataURL('image/jpeg', 0.9);
      Object.assign(image.style, { width: '100%', height: '100%', display: 'block', filter: pdfToneFilter });
      front.append(image);
      // The snapshot only captures the canvas — the highlight boxes are DOM
      // elements, so without this they would vanish for the whole flip animation.
      // Clone the layer inside a tone scope so the dark/gray/sepia overrides apply.
      const highlightLayer = page.querySelector('.reader-highlight-layer');
      if (highlightLayer?.childElementCount) {
        const toneScope = document.createElement('div');
        toneScope.setAttribute('data-pdf-tone', tone);
        Object.assign(toneScope.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
        const layerClone = highlightLayer.cloneNode(true);
        layerClone.removeAttribute('data-page');
        toneScope.append(layerClone);
        front.append(toneScope);
      }
    } else {
      const clone = page.cloneNode(true);
      // The clone leaves the reader subtree, so ancestor-dependent rules (the
      // zoom-aware font-size, chrome-state padding, block spacing) would stop
      // applying and the text would wrap differently mid-flip. Rebuild the real
      // ancestor chain around it — .reader-open-layout's state classes plus the
      // .reader-document/.reader-document-full article — so every rule resolves
      // exactly as it does on the live page.
      const scope = document.createElement('div');
      scope.className = reader.className;
      Object.assign(scope.style, {
        position: 'absolute', inset: '0', height: 'auto', minHeight: '0',
        display: 'flex', flexDirection: 'column', overflow: 'hidden'
      });
      const article = document.createElement('article');
      article.className = 'reader-document reader-document-full';
      Object.assign(article.style, {
        flex: '1', minHeight: '0', display: 'flex', flexDirection: 'column',
        overflow: 'hidden', width: '100%', padding: '0', border: '0', borderRadius: '0'
      });
      scope.append(article);
      article.append(clone);
      front.append(scope);
      flipClone = clone;
    }

    const back = document.createElement('div');
    Object.assign(back.style, {
      position: 'absolute', inset: '0', backfaceVisibility: 'hidden', transform: 'rotateY(180deg)',
      background: mode === 'pdf'
        ? `linear-gradient(90deg,rgba(0,0,0,.18),${pdfPageBackground} 12%,${pdfPageBackground} 88%,rgba(0,0,0,.12))`
        : 'linear-gradient(90deg,rgba(0,0,0,.16),var(--surface) 12%,var(--surface) 88%,rgba(0,0,0,.1))',
      border: '1px solid rgba(0,0,0,.12)'
    });
    sheet.append(front, back);
    viewport.append(sheet);
    document.body.append(viewport);
    // cloneNode does not carry scroll position, and scrollTop is a no-op on a
    // detached element — set it only once the clone is laid out, or the flip
    // sheet would show the top of the page instead of where the reader was.
    if (flipClone) {
      flipClone.scrollTop = page.scrollTop;
      void flipClone.scrollHeight;
      // TEMP-DEBUG: remove after diagnosing bottom-flip shift
      console.log('[flipdbg] src', JSON.stringify({ st: page.scrollTop, sh: page.scrollHeight, ch: page.clientHeight, top: Math.round(pageRect.top), h: Math.round(pageRect.height), clipTop, clipBottom }));
      console.log('[flipdbg] cln', JSON.stringify({ st: flipClone.scrollTop, sh: flipClone.scrollHeight, ch: flipClone.clientHeight }));
      requestAnimationFrame(() => requestAnimationFrame(() => {
        console.log('[flipdbg] live+2f', JSON.stringify({ st: page.scrollTop, sh: page.scrollHeight, ch: page.clientHeight, len: page.textContent.length }));
      }));
    }

    const forward = direction === 'forward';
    const animation = sheet.animate([
      { transform: 'rotateY(0deg)', filter: 'brightness(1)' },
      { transform: `rotateY(${forward ? '-180deg' : '180deg'})`, filter: 'brightness(.82)' }
    ], { duration: 560, easing: 'cubic-bezier(.45,0,.25,1)' });
    readerPageFlipRef.current = animation;
    const cleanup = () => {
      viewport.remove();
      if (readerPageFlipRef.current === animation) readerPageFlipRef.current = null;
    };
    animation.onfinish = cleanup;
    animation.oncancel = cleanup;
  }, []);

  const readPage = useCallback(async (pdfOrEpub, page, animateTurn = false) => {
    // Check if we're dealing with EPUB
    const isEpub = documentHandle?.epub !== undefined;
    const pages = documentHandle?.pages || epubPagesRef.current || [];

    if (isEpub) {
      // EPUB page reading
      const targetPage = Math.max(1, Math.min(pages.length, Math.trunc(Number(page) || 1)));
      const previousPage = pageNumberRef.current;
      pageNumberRef.current = targetPage;
      if (animateTurn && targetPage !== previousPage) animatePageFlip(targetPage > previousPage ? 'forward' : 'backward', readerMode, activeTone);
      setPageNumber(targetPage);
      setScrubPage(targetPage);
      const pageData = pages[targetPage - 1];
      const pageText = pageData?.text || '';
      setPageText(pageText);
      // Track chapter changes for styling chapter start pages
      const newChapterIndex = pageData?.chapterIndex ?? 0;
      setIsChapterStart(newChapterIndex !== currentChapterIndex);
      setCurrentChapterIndex(newChapterIndex);
      setError('');
      setOcrStatus('');
      return;
    }

    // PDF page reading (existing logic)
    const pdf = pdfOrEpub;
    if (!pdf) return;
    const targetPage = Math.max(1, Math.min(pdf.numPages, Math.trunc(Number(page) || 1)));
    const previousPage = pageNumberRef.current;
    pageNumberRef.current = targetPage;
    if (animateTurn && targetPage !== previousPage) animatePageFlip(targetPage > previousPage ? 'forward' : 'backward', readerMode, activeTone);
    setPageNumber(targetPage);
    setScrubPage(targetPage);
    const requestId = ++ocrRequestIdRef.current;
    const bookId = activeBookIdRef.current;
    const key = readerPageKey(bookId, targetPage);
    const cached = key ? readerPageCache.get(key) : null;
    if (cached) {
      setError('');
      setOcrStatus(cached.failed ? 'failed' : '');
      setPageText(cached.text);
      schedulePrefetch(pdf, bookId, targetPage);
      return;
    }
    setPageText('');
    setError('');
    // Show a loading state while the page is being extracted/OCR'd/cleaned, so the
    // reader never flashes the "no selectable text" message before the text arrives.
    setOcrStatus('loading');
    const isCurrent = () => ocrRequestIdRef.current === requestId;
    try {
      const result = await getProcessedPage(pdf, bookId, targetPage, {
        isCurrent,
        onStatus: status => { if (isCurrent()) setOcrStatus(status); }
      });
      if (!isCurrent() || !result) return;
      setOcrStatus(result.failed ? 'failed' : '');
      setPageText(result.text);
      schedulePrefetch(pdf, bookId, targetPage);
    } catch (readError) {
      if (isCurrent()) setError(friendlyError(readError));
    }
  }, [animatePageFlip, readerMode, activeTone, documentHandle]);

  // Live scrub feedback: update the page number + PDF canvas immediately so the
  // page indicator and the page itself change in real time while dragging, while
  // the heavier page-text extraction is debounced until the drag pauses.
  const scrubToPage = useCallback((value) => {
    const isEpub = documentHandle?.epub !== undefined;
    const pdf = documentHandle?.pdf;
    const pages = documentHandle?.pages || epubPagesRef.current || [];
    const numPages = isEpub ? pages.length : (pdf?.numPages || 1);

    if (!isEpub && !pdf) return;
    const target = Math.max(1, Math.min(numPages, Math.trunc(Number(value) || 1)));
    scrubLiveRef.current = target;
    setScrubPage(target);
    if (!scrubRafRef.current) {
      scrubRafRef.current = window.requestAnimationFrame(() => {
        scrubRafRef.current = 0;
        const live = scrubLiveRef.current;
        pageNumberRef.current = live;
        setPageNumber(live);
      });
    }
    window.clearTimeout(scrubTextTimerRef.current);
    scrubTextTimerRef.current = window.setTimeout(() => { readPage(isEpub ? documentHandle.epub : pdf, scrubLiveRef.current); }, 140);
  }, [documentHandle, readPage]);

  const toggleReaderMode = useCallback(() => {
    setDictionaryLookup(null);
    setSelectionMenu(null);
    setReaderMode(current => (current === 'pdf' ? 'text' : 'pdf'));
  }, []);

  // Writes (or clears, when nextPage is null) the book's single bookmark in the account.
  const saveBookmark = useCallback(async (book, nextPage) => {
    if (!supabase || !authUser || !book?.id) return false;
    setBookmarkSaving(true);
    setError('');
    const { data, error: updateError } = await supabase.from('user_books').update({ bookmark_page: nextPage }).eq('id', book.id).select('id,bookmark_page').single();
    setBookmarkSaving(false);
    if (updateError) {
      const message = String(updateError.message || '');
      if (updateError.code === '42501' || updateError.code === 'PGRST116' || /row-level security|permission denied/i.test(message)) {
        setError('Bookmarks are not enabled in Supabase yet. Run supabase/migrations/202612080005_user_book_bookmark.sql in the Supabase SQL Editor, then try again.');
      } else setError(friendlyError(updateError));
      return false;
    }
    setBooks(current => current.map(item => item.id === book.id ? { ...item, ...data } : item));
    setDocumentHandle(current => (current && current.book?.id === book.id ? { ...current, book: { ...current.book, ...data } } : current));
    return true;
  }, [authUser]);

  // Marking the current page happens immediately; removing an existing bookmark is
  // confirmed first, since it also drops the book out of the Library.
  const toggleBookmark = useCallback(() => {
    const book = documentHandle?.book;
    if (!supabase || !authUser || !book || bookmarkSaving) return;
    if (bookBookmarkPage(book) === pageNumber) { setBookmarkPendingRemoval(book); return; }
    saveBookmark(book, pageNumber);
  }, [documentHandle?.book, authUser, bookmarkSaving, pageNumber, saveBookmark]);

  const confirmRemoveBookmark = useCallback(async () => {
    const book = bookmarkPendingRemoval;
    if (!book) return;
    const saved = await saveBookmark(book, null);
    if (saved) setBookmarkPendingRemoval(null);
  }, [bookmarkPendingRemoval, saveBookmark]);

  // ---------- Reader highlights ----------
  highlightsRef.current = highlights;
  highlightModeRef.current = highlightMode;
  pdfZoomRef.current = pdfZoom;

  const showHighlightToast = useCallback((message) => {
    window.clearTimeout(highlightToastTimerRef.current);
    setHighlightToastClosing(false);
    setHighlightToast(message);
    highlightToastTimerRef.current = window.setTimeout(hideHighlightToast, 1600);
  }, []);

  // Toastra fades out before unmounting so it never just blinks away — matching the
  // dictionary menu's close animation elsewhere in the reader.
  function hideHighlightToast() {
    window.clearTimeout(highlightToastTimerRef.current);
    setHighlightToastClosing(true);
    highlightToastTimerRef.current = window.setTimeout(() => {
      setHighlightToast('');
      setHighlightToastClosing(false);
    }, 200);
  }

  const resetHighlightState = useCallback(() => {
    setHighlights([]);
    setHighlightMode(false);
    setHighlightMenu(null);
    setHighlightToast('');
    pdfHighlightRectsRef.current.clear();
  }, []);

  // Loads every saved highlight for the open book. Rows are anchored by page text, so
  // they are all fetched once and filtered per page on the client.
  useEffect(() => {
    const bookId = documentHandle?.book?.id;
    if (!supabase || !authUser || !bookId) { setHighlights([]); return undefined; }
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase.from('user_book_highlights')
        .select('id,book_id,page,color,text,occurrence')
        .eq('book_id', bookId)
        .order('created_at', { ascending: true });
      if (cancelled) return;
      if (error) {
        if (error.code === 'PGRST205' || /user_book_highlights/.test(String(error.message || ''))) {
          showHighlightToast('Highlights need a Supabase update — run supabase/migrations/202612080006_user_book_highlights.sql.');
        } else {
          showHighlightToast('Could not load saved highlights.');
        }
        setHighlights([]);
        return;
      }
      setHighlights(data || []);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentHandle?.book?.id, authUser?.id]);

  // The page a readable surface belongs to: pdf.js layers carry data-page, while the
  // Reading-mode surface always shows the current page.
  function surfacePageNumber(surface) {
    const fromDom = Number(surface?.closest?.('[data-page]')?.getAttribute('data-page'));
    // pageNumberRef always mirrors the visible page, so the fallback never goes stale
    // inside long-lived event handlers.
    return Number.isInteger(fromDom) && fromDom > 0 ? fromDom : pageNumberRef.current;
  }

  const saveHighlight = useCallback(async (range, surface, color, page) => {
    const book = documentHandle?.book;
    if (!supabase || !authUser || !book?.id || !range || !surface || range.collapsed) return;
    const anchor = highlightAnchorFromRange(surface, range);
    if (!anchor) { showHighlightToast('Could not read that selection.'); return; }
    if (anchor.tooLong) { showHighlightToast('That selection is too long to highlight.'); return; }
    // Swallow the click that trails a touch selection: by the time it fires the
    // selection may already be gone, and without this the tap would toggle the
    // reader chrome immediately after the highlight lands.
    ignoreReaderClickUntilRef.current = Date.now() + 500;
    // Let the selection linger briefly so the mark appears to replace it, then
    // collapse it. Without this a finished selection stays "stuck" and blocks the
    // next tap from re-arming the highlighter.
    window.setTimeout(() => {
      if (highlightPointerDownRef.current) return;
      const current = window.getSelection?.();
      if (current?.rangeCount && !current.getRangeAt(0).collapsed) current.removeAllRanges();
    }, 550);
    const safeColor = HIGHLIGHT_COLORS.some(([value]) => value === color) ? color : 'yellow';
    const duplicate = highlightsRef.current.find(item => item.page === page
      && canonicalHighlightText(item.text) === canonicalHighlightText(anchor.text)
      && item.occurrence === anchor.occurrence);
    // The selection is deliberately left alone: in Reading mode the freshly painted
    // <mark> replaces it in the same frame, and in PDF mode it fades naturally on the
    // next tap. Clearing it here made the highlight feel like it "disconnected" the
    // moment it was made, and made the trailing click toggle the reader chrome.
    if (duplicate) {
      await updateHighlightColorRef.current(duplicate.id, safeColor);
      showHighlightToast('Highlight color updated.');
      return;
    }
    const optimistic = { id: `pending-${Date.now()}`, book_id: book.id, page, color: safeColor, text: anchor.text, occurrence: anchor.occurrence };
    setHighlights(current => [...current, optimistic]);
    const { data, error } = await supabase.from('user_book_highlights')
      .insert({ book_id: book.id, page, color: safeColor, text: anchor.text, occurrence: anchor.occurrence })
      .select('id,book_id,page,color,text,occurrence')
      .single();
    if (error) {
      setHighlights(current => current.filter(item => item.id !== optimistic.id));
      console.log('[hl-save-error]', JSON.stringify({ code: error.code, message: error.message, details: error.details, hint: error.hint, payload: { page, color: safeColor, occurrence: anchor.occurrence, textLen: anchor.text.length } }));
      showHighlightToast(error.code === 'PGRST205' || /user_book_highlights/.test(String(error.message || ''))
        ? 'Highlights are not enabled in Supabase yet — run the highlights migration.'
        : 'Could not save the highlight. Try again.');
      return;
    }
    setHighlights(current => current.map(item => (item.id === optimistic.id ? data : item)));
    showHighlightToast('Highlighted.');
  }, [authUser, documentHandle?.book]);

  async function updateHighlightColor(id, color) {
    if (String(id).startsWith('pending-') || !HIGHLIGHT_COLORS.some(([value]) => value === color)) return;
    const previous = highlightsRef.current.find(item => item.id === id)?.color;
    setHighlights(current => current.map(item => (item.id === id ? { ...item, color } : item)));
    const { error } = await supabase.from('user_book_highlights').update({ color }).eq('id', id);
    if (error) {
      setHighlights(current => current.map(item => (item.id === id ? { ...item, color: previous ?? item.color } : item)));
      showHighlightToast('Could not update the highlight color.');
    }
  }
  const updateHighlightColorRef = useRef(updateHighlightColor);
  updateHighlightColorRef.current = updateHighlightColor;

  async function deleteHighlight(id) {
    if (String(id).startsWith('pending-')) return;
    const removed = highlightsRef.current.find(item => item.id === id) || null;
    setHighlights(current => current.filter(item => item.id !== id));
    setHighlightMenu(null);
    const { error } = await supabase.from('user_book_highlights').delete().eq('id', id);
    if (error) {
      if (removed) setHighlights(current => [...current, removed]);
      showHighlightToast('Could not remove the highlight.');
    } else {
      showHighlightToast('Highlight removed.');
    }
  }

  // Pointer state for the highlighter: a selection is only saved once the gesture
  // that produced it has finished. Without this, pausing for a moment mid-drag saves
  // whatever fraction of the sentence happened to be selected so far.
  useEffect(() => {
    const markDown = event => {
      highlightPointerDownRef.current = true;
      highlightPointerStartRef.current = { x: event.clientX, y: event.clientY };
      highlightDragGestureRef.current = false;
    };
    const markMove = event => {
      const start = highlightPointerStartRef.current;
      if (start && (Math.abs(event.clientX - start.x) > 12 || Math.abs(event.clientY - start.y) > 12)) {
        highlightDragGestureRef.current = true;
      }
    };
    const markUp = () => { highlightPointerDownRef.current = false; };
    document.addEventListener('pointerdown', markDown, true);
    document.addEventListener('pointermove', markMove, true);
    document.addEventListener('pointerup', markUp, true);
    document.addEventListener('pointercancel', markUp, true);
    return () => {
      document.removeEventListener('pointerdown', markDown, true);
      document.removeEventListener('pointermove', markMove, true);
      document.removeEventListener('pointerup', markUp, true);
      document.removeEventListener('pointercancel', markUp, true);
    };
  }, []);

  // Distance in px from a point to the live selection's boxes (0 when inside, or
  // Infinity when there is no selection). Native drag handles sit just outside the
  // text rects, so gestures around them still measure small distances — anything
  // under the guard radius is treated as part of the selection gesture and must
  // never rebuild the range.
  const HIGHLIGHT_PICK_GUARD_PX = 90;
  function liveSelectionDistance(x, y) {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return Infinity;
    let best = Infinity;
    for (const rect of selection.getRangeAt(0).getClientRects()) {
      const dx = Math.max(rect.left - x, 0, x - rect.right);
      const dy = Math.max(rect.top - y, 0, y - rect.bottom);
      best = Math.min(best, Math.hypot(dx, dy));
    }
    return best;
  }

  // While the highlighter is armed, a tap or long-press selects the word under the
  // finger using the platform's own selection — the same draggers the dictionary
  // lookup produces. Nothing is marked until Done commits whatever is selected.
  function beginHighlightPick(x, y) {
    const selection = window.getSelection?.();
    const existing = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const hasLiveSelection = Boolean(existing && !existing.collapsed && readableSurfaceFor(existing.commonAncestorContainer));
    const match = getWordAtPoint(x, y);
    if (hasLiveSelection) {
      // A live selection is sticky: stray clicks, re-fired long-press timers and
      // handle-release events near it must not collapse the range the reader just
      // stretched. Only far dead space clears it; a far word retargets the pick.
      if (liveSelectionDistance(x, y) < HIGHLIGHT_PICK_GUARD_PX) return;
      if (!match) {
        selection.removeAllRanges();
        return;
      }
    } else if (!match) {
      selection?.removeAllRanges();
      return;
    }
    // Re-adding an identical range would tear down and recreate the native selection,
    // which freezes the drag handles — leave an already-correct selection alone.
    if (existing && !existing.collapsed
      && existing.startContainer === match.range.startContainer && existing.startOffset === match.range.startOffset
      && existing.endContainer === match.range.endContainer && existing.endOffset === match.range.endOffset) {
      ignoreReaderClickUntilRef.current = Date.now() + 400;
      return;
    }
    selection?.removeAllRanges();
    selection?.addRange(match.range);
    // iOS hides its handles for script-set selections; reveal them so the tap can be
    // stretched left/right exactly like on Android.
    revealIosSelectionHandles(readableSurfaceFor(match.range.commonAncestorContainer), match.range);
    ignoreReaderClickUntilRef.current = Date.now() + 400;
  }

  // Done commits whatever the native selection currently covers — the untouched
  // word or the range the reader stretched with the handles — then disarms.
  function finishHighlighting() {
    const selection = window.getSelection?.();
    let range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    let surface = readableSurfaceFor(range?.commonAncestorContainer);
    // iOS Safari clears the live selection when the Done button is tapped, so fall back to
    // the last range the reader picked or stretched inside the armed surface.
    if (!surface && highlightRangeRef.current) {
      range = highlightRangeRef.current;
      surface = readableSurfaceFor(range.commonAncestorContainer);
    }
    if (range && !range.collapsed && surface) {
      saveHighlight(range, surface, highlightColor, surfacePageNumber(surface));
    }
    highlightRangeRef.current = null;
    // Done ends the pick, so the native selection it came from is dropped here. Its two
    // drag handles are painted by the platform above every page element, and the deferred
    // clear in saveHighlight is skipped whenever a pointer is down — leaving them on
    // screen to pile up over the next highlight. Clearing on disarm removes them for good.
    selection?.removeAllRanges();
    setHighlightMode(false);
  }

  function toggleHighlightMode() {
    const next = !highlightModeRef.current;
    window.getSelection()?.removeAllRanges();
    highlightRangeRef.current = null;
    setHighlightMode(next);
    if (next) {
      // Highlights are stored against the original page text, so arming highlight mode
      // drops any active translation and works on the original.
      setReaderTranslateLang('off');
      // An open dictionary card listens for pointer/scroll events and collapses
      // selections when they fire — it must not survive into highlight mode.
      closeReaderDictionary();
      setSelectionMenu(null);
    }
  }

  // While armed, stamp every non-collapsed selection change so the click trailing a
  // native handle drag can be recognised as part of the same gesture.
  useEffect(() => {
    if (!highlightMode) return undefined;
    const onSelectionChange = () => {
      const selection = window.getSelection?.();
      if (selection && !selection.isCollapsed && selection.rangeCount) {
        highlightSelectionStampRef.current = Date.now();
        const range = selection.getRangeAt(0);
        if (readableSurfaceFor(range.commonAncestorContainer)) highlightRangeRef.current = range.cloneRange();
      }
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [highlightMode]);

  // A live selection anchors to DOM nodes, so it cannot survive a page, mode, or
  // zoom change — drop it whenever the reader surface is rebuilt.
  useEffect(() => {
    window.getSelection()?.removeAllRanges();
    highlightRangeRef.current = null;
  }, [pageNumber, readerMode, pdfZoom, readerTextZoom, pdfScroll]);

  // Paints saved highlights for one pdf.js page. Called by the page components after
  // their text layer renders and whenever the highlight list changes.
  const decoratePdfLayer = useCallback((textContainer, page) => {
    // The layer is found by its data-page marker so it can also be painted before
    // the text layer exists (cached-rect fallback during page flips).
    const layer = readerDocumentRef.current?.querySelector(`.reader-highlight-layer[data-page="${page}"]`);
    if (!layer) return;
    paintPdfHighlights(layer, textContainer, highlightsRef.current.filter(item => item.page === page), page, pdfHighlightRectsRef.current, pdfZoomRef.current);
  }, []);

  const pageHighlights = useMemo(() => highlights.filter(item => item.page === pageNumber), [highlights, pageNumber]);
  // Saved highlights and word lookups are anchored to the original page text, so while a
  // translation is showing they are left alone rather than mapped onto translated text.
  const readerTranslateActive = readerMode === 'text' && readerTranslateLang !== 'off';
  // The reading surface speaks the language the reader picked; with "Original" it stays English.
  const readerMessages = READER_SURFACE_MESSAGES[readerTranslateLang] || READER_SURFACE_MESSAGES.off;
  const readerMessageLang = readerTranslateLang === 'off' ? undefined : readerTranslateLang;

  // Reading mode owns its DOM through React, so highlights are applied as real marks
  // after each render of the page text.
  useLayoutEffect(() => {
    if (readerMode !== 'text' || readerTranslateActive || !documentHandle || !pageText) return;
    const surface = readerDocumentRef.current?.querySelector('.reader-text');
    if (surface) applyReadingHighlights(surface, pageHighlights);
  }, [readerMode, readerTranslateActive, pageText, pageHighlights, documentHandle]);

  // Every Reading-mode page opens at the top — the previous page's scroll depth is
  // not carried over. The flip animation still originates from the reader's position
  // because animatePageFlip clones the live scroll offset.
  useLayoutEffect(() => {
    if (readerMode !== 'text' || !documentHandle || (!pageText && !translatedText)) return;
    const surface = readerDocumentRef.current?.querySelector('.reader-text');
    // TEMP-DEBUG: remove after diagnosing bottom-flip shift
    if (surface) console.log('[flipdbg] reset', JSON.stringify({ was: surface.scrollTop, len: surface.textContent.length }));
    if (surface && surface.scrollTop !== 0) surface.scrollTop = 0;
  }, [readerMode, pageText, translatedText, documentHandle]);

  // Reading mode can show the current page in Urdu or Hindi. The cleaned page text is
  // sent to Gemini once per language (and cached), then rendered with the same block
  // styling as the original. Switching back to Original drops it without re-fetching.
  useEffect(() => {
    // Bumping the request id first invalidates any translation still in flight when the
    // language is switched back to Original or the page changes.
    const requestId = ++translateRequestIdRef.current;
    if (readerMode !== 'text' || readerTranslateLang === 'off' || !pageText) {
      // A prefetch queued by the page just left is dropped with it, so turning translation
      // off (or leaving Reading mode) does not leave a stray request behind.
      window.clearTimeout(readerTranslatePrefetchTimer);
      setTranslatedText('');
      setTranslateStatus('');
      setTranslateError('');
      return undefined;
    }
    // The page's own block prefixes (# heading, ## subheading, > page number) are sent
    // too, so the translated page keeps its headings and layout.
    const source = pageText.trim().slice(0, MAX_PAGE_TEXT);
    const cached = readerTranslateCache.get(`${readerTranslateLang}:${source}`);
    if (cached !== undefined) {
      setTranslatedText(cached);
      setTranslateStatus('');
      setTranslateError('');
      scheduleTranslatePrefetch(pdfRef.current, activeBookIdRef.current, pageNumberRef.current, readerTranslateLang);
      return undefined;
    }
    setTranslatedText('');
    setTranslateStatus('translating');
    setTranslateError('');
    // The page this text came from is named here so the translation can be stored against it
    // and handed back instantly the next time this page is opened.
    translateReaderText(source, readerTranslateLang, { bookId: activeBookIdRef.current, page: pageNumberRef.current })
      .then(result => {
        if (translateRequestIdRef.current !== requestId) return;
        setTranslatedText(result);
        setTranslateStatus('');
        // The reader is now reading a translated page, so the following page is translated
        // while they read this one instead of after they turn to it. Nothing is started
        // when this page failed, so a struggling model is not asked for a second page.
        scheduleTranslatePrefetch(pdfRef.current, activeBookIdRef.current, pageNumberRef.current, readerTranslateLang);
      })
      .catch(error => {
        if (translateRequestIdRef.current !== requestId) return;
        setTranslatedText('');
        setTranslateError(String(error?.message || ''));
        setTranslateStatus('failed');
      });
    return undefined;
  }, [readerMode, readerTranslateLang, pageText, translateAttempt]);

  // The dictionary listeners read these, so they stay in step with the live translation.
  useEffect(() => {
    readerTranslateLangRef.current = readerTranslateLang;
    readerTranslateActiveRef.current = readerMode === 'text' && readerTranslateLang !== 'off';
  }, [readerMode, readerTranslateLang]);

  // Every dictionary source is headed by an English word, so the useful set follows what the
  // reader is reading: English → Urdu in Urdu, English → Hindi in Hindi, English → English in
  // Original. A set that already contains a source for the new language is left alone, so a
  // reader's own choice is only replaced when it could not answer in that language.
  useEffect(() => {
    const group = readerTranslateLang === 'ur' ? 'english-urdu' : readerTranslateLang === 'hi' ? 'english-hindi' : 'english-english';
    const groupId = id => DICTIONARY_SOURCES.find(source => source.id === id)?.group;
    const fallback = DICTIONARY_SOURCES.find(source => source.group === group)?.id || DEFAULT_DICTIONARY_SOURCE;
    setDictionarySources(current => (current.some(id => groupId(id) === group) ? current : [fallback]));
  }, [readerTranslateLang]);

  // The highlight menu closes on any tap outside it; taps inside keep it open so a
  // colour can be picked or the mark removed.
  useEffect(() => {
    if (!highlightMenu) return undefined;
    const close = event => {
      if (!event.target.closest?.('.reader-highlight-menu')) setHighlightMenu(null);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [highlightMenu]);

  useEffect(() => () => window.clearTimeout(highlightToastTimerRef.current), []);

  async function openBook(book, requestedPage, requestedMode, password = '') {
    if (!supabase || !authUser) { onRequireLogin?.('Sign in to upload and read your books.'); return; }
    assistantRequestIdRef.current += 1;
    setAssistantBusyPage(0);
    const savedProgress = readStoredReaderProgress();
    const bookProgress = savedProgress?.userId === authUser.id ? savedProgress.booksById?.[book.id] : null;
    // A saved bookmark takes precedence over the last-read page, so reopening a
    // bookmarked book always lands on the page the reader marked.
    const startPage = requestedPage ?? (bookBookmarkPage(book) || bookProgress?.page || 1);
    const bookFormat = book.format || 'pdf';
    // EPUB books always open in reading mode (text mode) since they are text-based
    const startMode = bookFormat === 'epub' ? 'text' : (requestedMode ?? (bookProgress?.readerMode || 'pdf'));
    setBusy(true);
    setError('');
    setReaderAssistantError('');
    setReaderConversationsByPage({});
    setQuestion('');
    setSelectionQuote(null);
    setReaderChromeVisible(true);
    setReaderControlsOpen(false);
    setReaderControlsInteracted(false);
    setDocumentHandle(null);
    setPageText('');
    resetHighlightState();
    setOpeningBook({ ...book, openingPage: startPage });
    onReaderOpenChange?.(true);
    let workerSlot = null;

    try {
      if (bookFormat === 'epub') {
        // EPUB handling: parse and extract text, then open in reading mode
        const signedUrl = await getSignedBookUrl(book);
        const arrayBuffer = await fetch(signedUrl).then(r => r.arrayBuffer());
        const epubBook = ePub(arrayBuffer);
        await epubBook.ready;
        epubRef.current = epubBook;
        const pages = await loadEpubPages(epubBook);
        epubPagesRef.current = pages;
        activeBookIdRef.current = book.id;

        const validStartPage = Math.max(1, Math.min(startPage, pages.length));
        pageNumberRef.current = validStartPage;
        setPageNumber(validStartPage);
        setScrubPage(validStartPage);

        setDocumentHandle({ epub: epubBook, pages, book });
        setSelectedId(book.id);
        setReaderMode('text');

        // Load the first page text
        const pageText = getEpubPageText(pages, validStartPage);
        setPageText(pageText);
        setOpeningBook(null);
      } else {
        // PDF handling: use existing pdf.js logic
        workerSlot = takeReaderPdfWorker();
        const signedUrl = await getSignedBookUrl(book);
        releaseReaderDocument();
        const pdf = await pdfjs.getDocument({ url: signedUrl, worker: workerSlot?.worker, rangeChunkSize: 256 * 1024, ...(password ? { password } : {}) }).promise;
        pdfRef.current = pdf;
        pdfWorkerRef.current = workerSlot;
        activeBookIdRef.current = book.id;

        pageNumberRef.current = startPage;
        setPageNumber(startPage);
        setScrubPage(startPage);

        const firstPagePainted = startMode === 'text' ? null : waitForFirstPagePaint();
        setDocumentHandle({ pdf, book });
        setSelectedId(book.id);
        setReaderMode(startMode === 'text' ? 'text' : 'pdf');
        if (startMode === 'text') {
          await readPage(pdf, startPage);
          await new Promise(resolve => window.requestAnimationFrame(() => resolve()));
          setOpeningBook(null);
        } else {
          await firstPagePainted;
          readPage(pdf, startPage);
        }
      }
    } catch (openError) {
      if (workerSlot) retireReaderPdfWorker(workerSlot);
      setOpeningBook(null);
      onReaderOpenChange?.(false);
      if (bookFormat !== 'epub' && isPdfPasswordError(openError)) {
        setPdfPasswordRequest({ source: { type: 'book', book, startPage, startMode }, title: book.title || 'This PDF' });
        setPdfPassword('');
        setPdfPasswordVisible(false);
        setPdfPasswordError(password ? 'Incorrect password. Please try again.' : '');
        return;
      }
      setError(bookFormat === 'epub' && isEncryptedEpubError(openError)
        ? 'This EPUB is encrypted or DRM-protected. Only unprotected EPUBs can be opened here.'
        : friendlyError(openError));
    } finally { setBusy(false); }
  }

  // Opens a PDF or EPUB Android handed the app from its "Open with" chooser. It comes
  // from outside the bookshelf, so it is read straight from the shared file and is never
  // saved to the library — highlights, bookmarks and progress do not apply to it.
  async function openIncomingPdf(doc, password = '') {
    assistantRequestIdRef.current += 1;
    setAssistantBusyPage(0);
    setBusy(true);
    setError('');
    setReaderAssistantError('');
    setQuestion('');
    setSelectionQuote(null);
    setReaderChromeVisible(true);
    setReaderControlsOpen(false);
    setReaderControlsInteracted(false);
    setDocumentHandle(null);
    setPageText('');
    setReaderConversationsByPage({});
    resetHighlightState();
    const isEpub = doc.format === 'epub' || /\.epub$/i.test(doc.name || '');
    const title = readableBookTitle(doc.name) || 'Shared document';
    setOpeningBook({ id: doc.id, title, format: isEpub ? 'epub' : 'pdf', openingPage: 1 });
    onReaderOpenChange?.(true);
    let workerSlot = null;
    try {
      releaseReaderDocument();
      // Same as openBook: reset the page state so an incoming document never paints the
      // page number the previous book left behind.
      pageNumberRef.current = 1;
      setPageNumber(1);
      setScrubPage(1);
      activeBookIdRef.current = '';
      if (isEpub) {
        const response = await fetch(doc.src);
        if (!response.ok) throw new Error('Could not read the shared EPUB file.');
        const epubBook = ePub(await response.arrayBuffer());
        await epubBook.ready;
        epubRef.current = epubBook;
        const pages = await loadEpubPages(epubBook);
        epubPagesRef.current = pages;
        setDocumentHandle({ epub: epubBook, pages, book: { id: '', title, incoming: true } });
        setSelectedId('');
        setReaderMode('text');
        setPageText(getEpubPageText(pages, 1));
        setOpeningBook(null);
      } else {
        workerSlot = takeReaderPdfWorker();
        const pdf = await pdfjs.getDocument({ url: doc.src, worker: workerSlot?.worker, ...(password ? { password } : {}) }).promise;
        pdfRef.current = pdf;
        pdfWorkerRef.current = workerSlot;
        const firstPagePainted = waitForFirstPagePaint();
        setDocumentHandle({ pdf, book: { id: '', title, incoming: true } });
        setSelectedId('');
        setReaderMode('pdf');
        await firstPagePainted;
        readPage(pdf, 1);
      }
    } catch (openError) {
      if (workerSlot) retireReaderPdfWorker(workerSlot);
      setOpeningBook(null);
      onReaderOpenChange?.(false);
      if (!isEpub && isPdfPasswordError(openError)) {
        setPdfPasswordRequest({ source: { type: 'incoming', doc }, title });
        setPdfPassword('');
        setPdfPasswordVisible(false);
        setPdfPasswordError(password ? 'Incorrect password. Please try again.' : '');
        return;
      }
      setError(isEpub && isEncryptedEpubError(openError)
        ? 'This EPUB is encrypted or DRM-protected. Only unprotected EPUBs can be opened here.'
        : friendlyError(openError));
    } finally { setBusy(false); }
  }

  // A file handed to the app from Android's "Open with" chooser must go straight to the
  // reader: run in a layout effect so the opening screen is set before the first paint,
  // never showing the bookshelf in between.
  useLayoutEffect(() => {
    if (!incomingPdf?.src) return;
    openIncomingPdf(incomingPdf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingPdf?.id]);

  async function submitPdfPassword(event) {
    event.preventDefault();
    const request = pdfPasswordRequest;
    if (!request) return;
    const password = pdfPassword.trim();
    if (!password) { setPdfPasswordError('Enter the password for this file.'); return; }
    setPdfPasswordError('');
    setPdfPassword('');
    setPdfPasswordRequest(null);
    const { source } = request;
    if (source.type === 'incoming') await openIncomingPdf(source.doc, password);
    else await openBook(source.book, source.startPage, source.startMode, password);
  }

  function cancelPdfPassword() {
    setPdfPasswordRequest(null);
    setPdfPassword('');
    setPdfPasswordVisible(false);
    setPdfPasswordError('');
    setError('This PDF is password-protected. Enter its password to open it.');
  }

  useEffect(() => {
    if (!authUser?.id || !documentHandle?.book?.id) return;
    saveReaderProgress(authUser.id, documentHandle.book.id, pageNumber, readerMode, true);
  }, [authUser?.id, documentHandle?.book?.id, pageNumber, readerMode]);

  async function uploadBook(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    setUploadResult('');
    setUploadSkipped([]);
    setError('');
    if (!authUser || !supabase) { onRequireLogin?.('Sign in to upload and read your books.'); return; }

    const validFiles = [];
    const failedFiles = [];
    for (const file of files) {
      const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
      const isEpub = file.type === 'application/epub+zip' || file.name.toLowerCase().endsWith('.epub');
      if (!isPdf && !isEpub) {
        failedFiles.push(`${file.name}: choose a PDF or EPUB file.`);
      } else if (file.size > MAX_FILE_BYTES) {
        failedFiles.push(`${file.name}: larger than 50 MB.`);
      } else {
        validFiles.push({ file, format: isEpub ? 'epub' : 'pdf' });
      }
    }
    if (!validFiles.length) { setError(failedFiles.join(' ')); return; }

    setUploadFileName('');
    setUploadFileSize(0);
    setUploadStatus('Preparing your books…');
    setBusy(true);
    const uploadedBooks = [];
    const skippedDuplicates = [];
    const uploadedHashes = new Set();
    const folderId = activeFolderId !== 'all' && activeFolderId !== 'folders' ? activeFolderId : null;
    try {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user?.id) throw new Error('Your sign-in has expired. Sign in again to upload a book.');
      for (const [index, { file, format }] of validFiles.entries()) {
        setUploadFileName(file.name);
        setUploadFileSize(file.size);
        const formatLabel = format === 'epub' ? 'EPUB' : 'PDF';
        setUploadStatus(validFiles.length > 1 ? `Uploading ${formatLabel} ${index + 1} of ${validFiles.length}…` : `Uploading your ${formatLabel}…`);
        let path = '';
        try {
          setUploadStatus(`Checking ${formatLabel} ${index + 1} of ${validFiles.length} for duplicates…`);
          const contentHash = await sha256Pdf(file);
          let duplicate = uploadedHashes.has(contentHash);
          const sameSizeBooks = books.filter(book => Number(book.file_size) === file.size);
          for (const existingBook of sameSizeBooks) {
            if (duplicate) break;
            let existingHash = bookHashCacheRef.current.get(existingBook.id);
            if (!existingHash) {
              const { data: existingFile, error: downloadError } = await supabase.storage.from('user-books').download(existingBook.storage_path);
              if (downloadError || !existingFile) throw new Error(`Could not check whether “${file.name}” is already in your library. Please retry.`);
              existingHash = await sha256Pdf(existingFile);
              bookHashCacheRef.current.set(existingBook.id, existingHash);
            }
            if (existingHash === contentHash) duplicate = true;
          }
          if (duplicate) {
            skippedDuplicates.push(file.name);
            continue;
          }
          uploadedHashes.add(contentHash);
          const id = crypto.randomUUID();
          const extension = format === 'epub' ? 'epub' : 'pdf';
          const contentType = format === 'epub' ? 'application/epub+zip' : 'application/pdf';
          path = `${session.user.id}/${id}.${extension}`;
          const { error: uploadError } = await supabase.storage.from('user-books').upload(path, file, { contentType, upsert: false });
          if (uploadError) throw uploadError;
          const title = file.name.replace(/\.(pdf|epub)$/i, '').trim().slice(0, 180) || 'Untitled book';
          setUploadStatus(validFiles.length > 1 ? `Adding ${formatLabel} ${index + 1} of ${validFiles.length} to your bookshelf…` : 'Adding it to your bookshelf…');
          const { data, error: insertError } = await supabase.from('user_books').insert({ id, title, storage_path: path, file_size: file.size, format }).select('id,title,storage_path,file_size,page_count,created_at,format').single();
          if (insertError) {
            await supabase.storage.from('user-books').remove([path]);
            throw insertError;
          }
          data.folder_ids = [];
          if (folderId) {
            const assignment = await supabase.from('user_book_folder_memberships').insert({ book_id: id, folder_id: folderId, user_id: session.user.id });
            if (!assignment.error) data.folder_ids = [folderId];
            else failedFiles.push(`${file.name}: uploaded, but could not add it to the selected folder.`);
          }
          uploadedBooks.push(data);
        } catch (fileError) {
          failedFiles.push(`${file.name}: ${friendlyError(fileError)}`);
          if (path) {
            // A failed metadata insert is cleaned up above; this safely handles other partial failures.
            const { data: existing } = await supabase.from('user_books').select('id').eq('storage_path', path).maybeSingle();
            if (!existing) await supabase.storage.from('user-books').remove([path]);
          }
        }
      }

      if (uploadedBooks.length) setBooks(current => [...uploadedBooks, ...current]);
      if (uploadedBooks.length) setUploadResult(`${uploadedBooks.length} book${uploadedBooks.length === 1 ? '' : 's'} uploaded to your bookshelf.`);
      setUploadSkipped(skippedDuplicates);
      if (failedFiles.length) setError(failedFiles.join(' '));
    } catch (uploadError) { setError(friendlyError(uploadError)); }
    finally {
      if (fileInput.current) fileInput.current.value = '';
      setUploadStatus('');
      setUploadFileName('');
      setUploadFileSize(0);
      setBusy(false);
    }
  }

  async function removeBook(book) {
    setBusy(true);
    setError('');
    const { error: storageError } = await supabase.storage.from('user-books').remove([book.storage_path]);
    if (storageError) { setError(friendlyError(storageError)); setBookPendingRemoval(null); setBusy(false); return; }
    const { error: rowError } = await supabase.from('user_books').delete().eq('id', book.id);
    if (rowError) { setError(friendlyError(rowError)); setBookPendingRemoval(null); setBusy(false); return; }
    setBooks(current => current.filter(item => item.id !== book.id));
    if (selectedId === book.id) {
      setSelectedId(''); setDocumentHandle(null); setPageText(''); setReaderConversation([]);
      resetHighlightState();
      window.clearTimeout(readerPrefetchTimer);
      window.clearTimeout(readerTranslatePrefetchTimer);
      ocrRequestIdRef.current += 1;
      activeBookIdRef.current = '';
      releaseReaderDocument();
      onReaderOpenChange?.(false);
    }
    setBookPendingRemoval(null);
    setBusy(false);
  }

  async function removeBookFromFolder(book, folderId) {
    if (!supabase || !authUser || !folderId) return;
    setBusy(true);
    setError('');
    const { error: membershipError } = await supabase.from('user_book_folder_memberships')
      .delete()
      .eq('book_id', book.id)
      .eq('folder_id', folderId)
      .eq('user_id', authUser.id);
    if (membershipError) {
      setError(friendlyError(membershipError));
      setBookPendingRemoval(null);
      setBusy(false);
      return;
    }
    setBooks(current => current.map(item => item.id === book.id
      ? { ...item, folder_ids: (item.folder_ids || []).filter(id => id !== folderId) }
      : item));
    setBookPendingRemoval(null);
    setBusy(false);
  }

  function markReaderClosed() {
    if (!authUser?.id || !documentHandle?.book?.id) return;
    saveReaderProgress(authUser.id, documentHandle.book.id, pageNumber, readerMode, false);
  }

  function closeBookReader() {
    markReaderClosed();
    setReaderControlsOpen(false);
    setDocumentHandle(null);
    setPageText('');
    assistantRequestIdRef.current += 1;
    setAssistantBusyPage(0);
    setReaderConversationsByPage({});
    setSelectionQuote(null);
    setAssistantSheetOpen(false);
    setReaderAssistantError('');
    resetHighlightState();
    window.clearTimeout(readerPrefetchTimer);
    window.clearTimeout(readerTranslatePrefetchTimer);
    ocrRequestIdRef.current += 1;
    activeBookIdRef.current = '';
    releaseReaderDocument();
    onReaderOpenChange?.(false);
  }

  useEffect(() => {
    setSelectionQuote(null);
    setReaderAssistantError('');
    setAssistantBusyPage(0);
  }, [pageNumber]);

  useEffect(() => {
    if (!activeFolderId || activeFolderId === 'folders') return undefined;
    const folderHistoryKey = `onh-books-folder-${activeFolderId}-${Date.now()}`;
    const previousState = window.history.state && typeof window.history.state === 'object' ? window.history.state : {};
    let returnedByPop = false;
    window.history.pushState({ ...previousState, onhBookFolder: folderHistoryKey }, '', window.location.href);
    const handlePopState = event => {
      if (event.state?.onhBookFolder === folderHistoryKey) return;
      if (event.state?.onhAppTab && event.state.onhAppTab !== 'books') return;
      returnedByPop = true;
      setActiveFolderId('folders');
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (!returnedByPop && window.history.state?.onhBookFolder === folderHistoryKey) window.history.back();
    };
  }, [activeFolderId]);

  useEffect(() => {
    const bookId = documentHandle?.book?.id;
    if (!bookId) return undefined;
    const readerHistoryKey = `onh-book-reader-${bookId}-${Date.now()}`;
    const previousState = window.history.state && typeof window.history.state === 'object' ? window.history.state : {};
    let returnedByPop = false;
    window.history.pushState({ ...previousState, onhBookReader: readerHistoryKey }, '', window.location.href);
    const handlePopState = event => {
      if (event.state?.onhBookReader === readerHistoryKey) return;
      returnedByPop = true;
      closeBookReader();
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (!returnedByPop && window.history.state?.onhBookReader === readerHistoryKey) window.history.back();
    };
  }, [documentHandle?.book?.id]);

  async function askBook(event, mode) {
    event.preventDefault();
    readerQuestionInputRef.current?.blur();
    if (!authUser) { onRequireLogin?.('Sign in to ask for a page summary or ask questions about your book.'); return; }
    if (mode === 'summary' && !pageText) {
      setReaderAssistantError('OCR found no readable text on this page. It may be blank or a low-quality scan.');
      setAnswerKind('summary');
      setAssistantSheetOpen(true);
      return;
    }
    if (mode === 'question' && !question.trim()) return;
    setReaderAssistantError('');
    setAssistantSheetOpen(true);
    setAnswerKind(mode);
    const isSummary = mode === 'summary';
    const typedQuestion = question.trim();
    const currentQuestion = isSummary
      ? 'Summarize this page concisely in a few bullet points.'
      : typedQuestion;
    const askedPage = pageNumberRef.current || pageNumber;
    const askedConversation = readerConversationsByPage[askedPage] || [];
    const selection = isSummary ? '' : (selectionQuote?.text || '');
    // When the reader sends a quotation, the rest of the page must not reach Gemini at all —
    // including on older deployed versions of /api/reader-assistant that still used whole-page
    // prompting. Page text is only included with no selection or an explicit whole-page ask.
    const asksForWholePage = /\b(whole|entire|full|complete)\s+(book\s+)?page\b|\brest of (the|this) page\b|\b(summarize|summary of|explain|about)\s+(the|this)\s+(whole\s+|entire\s+|full\s+)?page\b|\b(the|this)\s+page\s+summary\b/i.test(typedQuestion);
    const scopedToSelection = Boolean(selection) && !asksForWholePage;
    // Keep the full per-page chat visible, but only send turns for the active quoted
    // passage as model history so an older selection on the same page can't leak through.
    const historySource = isSummary ? [] : (scopedToSelection ? askedConversation.filter(message => (message.quote || '') === selection) : askedConversation);
    const history = historySource.map(message => ({
      role: message.role,
      text: message.text,
      quote: message.quote || '',
      page: message.page
    }));
    const apiQuestion = scopedToSelection
      ? `${currentQuestion}\n\nAnswer only from the quoted selected text. Treat it as the only book material; do not use, quote, or summarize the rest of the page.`
      : currentQuestion;
    const apiPageText = scopedToSelection ? '' : toPlainPageText(pageText);
    const requestId = ++assistantRequestIdRef.current;
    if (isSummary) setSelectionQuote(null);
    if (!isSummary) {
      setReaderConversation(current => [...current, { role: 'user', text: currentQuestion, quote: selection, page: askedPage }], askedPage);
      setQuestion('');
      // Keep the quoted passage attached so follow-up questions stay about those words
      // until the reader removes it, asks for the whole page, or closes the sheet.
    }
    setAssistantBusyPage(askedPage);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 75000);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const response = await fetch(apiUrl('/api/reader-assistant'), {
        method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
        body: JSON.stringify({ title: documentHandle?.book.title, page: pageNumber, pageText: apiPageText, question: apiQuestion, selection, scopeToSelection: scopedToSelection, history, geminiApiKey: getUserGeminiKey() || '' })
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not prepare an answer.');
      // Ignore a response to an older question once a new selection or question superseded it.
      if (requestId !== assistantRequestIdRef.current) return;
      setReaderConversation(current => [...current, { role: 'assistant', kind: isSummary ? 'summary' : 'answer', text: payload.answer || 'No answer was returned.', page: askedPage, sources: payload.sources || [] }], askedPage);
    } catch (assistantError) {
      if (requestId === assistantRequestIdRef.current) {
        setReaderAssistantError(assistantError?.name === 'AbortError'
          ? 'Gemini took too long to respond. Please try again.'
          : friendlyError(assistantError));
      }
    } finally {
      window.clearTimeout(timeout);
      if (requestId === assistantRequestIdRef.current) setAssistantBusyPage(0);
    }
  }

  function toggleReaderChrome() {
    if (readerControlsOpen) return;
    if (Date.now() < ignoreReaderClickUntilRef.current) return;
    if (window.getSelection?.()?.toString()) return;
    setReaderChromeVisible(visible => !visible);
  }

  function getWordAtPoint(x, y) {
    // Resolve the character under the finger, then widen it to the whole word. The caret
    // APIs are tried first, but on iOS Safari they can resolve to the (pointer-events:none)
    // highlight layer — which holds no text — so elementFromPoint is used as a fallback.
    const caret = caretPointFromPoint(x, y);
    let node = caret?.node || null;
    let offset = caret?.offset || 0;
    if (!readableSurfaceFor(node)) {
      node = textNodeAtPoint(x, y);
      offset = node ? offsetAtX(node, x) : 0;
    }
    // PDF.js paints its text layer as absolutely-positioned spans, so a press can resolve
    // to the span/layer element, or to the whitespace between two spans, rather than to
    // the letter under the finger. Resolve both to a real character so PDF mode finds the
    // word just like Reading Mode does.
    let guard = 0;
    while (node && node.nodeType === Node.ELEMENT_NODE && guard < 12) {
      node = node.childNodes[Math.min(offset, node.childNodes.length - 1)] || null;
      offset = 0;
      guard += 1;
    }
    // Resolve the page's own text layer: vertical-scroll PDF mode has one per page, so a
    // first-match query would reject every press on a page other than the first.
    if (!node || node.nodeType !== Node.TEXT_NODE || !readableSurfaceFor(node)) return null;
    const text = node.textContent || '';
    const isWordChar = character => /[\p{L}\p{M}\p{N}'’\-]/u.test(character || '');
    if (!isWordChar(text[offset]) && !isWordChar(text[offset - 1])) {
      let left = offset - 1;
      while (left >= 0 && !isWordChar(text[left])) left -= 1;
      let right = offset;
      while (right < text.length && !isWordChar(text[right])) right += 1;
      if (left < 0 && right >= text.length) return null;
      offset = left >= 0 ? left : right;
    }
    let start = Math.min(offset, text.length - 1);
    if (!isWordChar(text[start])) start -= 1;
    let end = start + 1;
    while (start > 0 && isWordChar(text[start - 1])) start -= 1;
    while (end < text.length && isWordChar(text[end])) end += 1;
    const word = text.slice(start, end).replace(/^['’\-]+|['’\-]+$/g, '');
    if (!word || !/[\p{L}]/u.test(word)) return null;
    const wordRange = document.createRange();
    wordRange.setStart(node, start);
    wordRange.setEnd(node, end);
    return { word, rect: wordRange.getBoundingClientRect(), range: wordRange };
  }

  async function showWordDefinition(word, rect, options = {}) {
    const tappedWord = String(word || '').trim().replace(/^[''\-]+|[''\-]+$/g, '');
    if (!tappedWord) return;
    if (tappedWord.length > 60) {
      showHighlightToast('Selection too long for dictionary');
      return;
    }
    if (!options.keepMenu) setDictionaryMenuOpen(false);
    // The highlight menu and the dictionary card sit in the same spot, so the card takes
    // over: the colour picker must never linger on top of the definition.
    setHighlightMenu(null);
    // Every active dictionary is queried at once, so one word can show several
    // independent meanings. At least one source is always kept selected.
    const requested = Array.isArray(options.sourceIds) ? options.sourceIds : dictionarySources;
    // Build the source list in selection order so the first dictionary the user picked
    // stays at the top of the results, the second below it, and so on.
    const sourceById = new Map(DICTIONARY_SOURCES.map(source => [source.id, source]));
    const selected = requested.map(id => sourceById.get(id)).filter(Boolean);
    const sources = selected.length ? selected : [DICTIONARY_SOURCES[0]];
    const mobilePdfLookup = readerMode === 'pdf' && window.matchMedia('(max-width: 760px)').matches;
    const gap = mobilePdfLookup ? 28 : 10;
    const edge = 12;
    const desiredHeight = Math.min(300, window.innerHeight * 0.42);
    let maxHeight;
    let top;
    if (mobilePdfLookup) {
      const dockTop = readerDocumentRef.current?.querySelector('.reader-action-dock')?.getBoundingClientRect().top ?? window.innerHeight;
      const toolbarBottom = readerDocumentRef.current?.querySelector('.reader-sticky-toolbar')?.getBoundingClientRect().bottom ?? 0;
      const safeTop = Math.max(edge, toolbarBottom + edge);
      const safeBottom = Math.max(safeTop, dockTop - edge);
      const spaceAbove = Math.max(0, rect.top - safeTop - gap);
      const spaceBelow = Math.max(0, safeBottom - rect.bottom - gap);
      const placeBelow = spaceBelow >= desiredHeight || spaceBelow >= spaceAbove;
      const availableSpace = placeBelow ? spaceBelow : spaceAbove;
      maxHeight = Math.min(desiredHeight, availableSpace);
      top = placeBelow ? rect.bottom + gap : rect.top - gap - maxHeight;
    } else {
      const spaceAbove = Math.max(0, rect.top - edge - gap);
      const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - edge - gap);
      const placeBelow = spaceBelow >= desiredHeight || spaceBelow >= spaceAbove;
      const availableSpace = placeBelow ? spaceBelow : spaceAbove;
      maxHeight = Math.min(desiredHeight, availableSpace);
      top = placeBelow ? rect.bottom + gap : rect.top - gap - maxHeight;
    }
    const requestId = ++dictionaryRequestIdRef.current;
    const context = String(options.context || '');
    // On a translated page the tapped word is not English, so it is identified in English
    // first and every source is then asked about that headword instead.
    let lookupWord = String(options.englishWord || '').trim() || tappedWord;
    if (!options.englishWord && readerTranslateActiveRef.current && !/^[A-Za-z]/.test(tappedWord)) {
      setDictionaryLookup({ word: tappedWord, anchorRect: rect, position: { top, maxHeight, mobile: mobilePdfLookup }, results: [], context, bridging: true });
      let english = '';
      try {
        english = await bridgeReaderWord(tappedWord, context, readerTranslateLangRef.current);
      } catch { english = ''; }
      if (requestId !== dictionaryRequestIdRef.current) return;
      if (!english) {
        setDictionaryLookup(current => (current ? { ...current, bridging: false, bridgeError: true } : current));
        return;
      }
      lookupWord = english;
    }
    const bridged = lookupWord.toLocaleLowerCase() !== tappedWord.toLocaleLowerCase();
    const wordKey = lookupWord.toLocaleLowerCase();
    const results = sources.map(source => {
      const cached = dictionaryCache.get(`${source.id}:${wordKey}`);
      return { sourceId: source.id, label: source.label, loading: !cached, error: '', ...(cached || {}) };
    });
    setDictionaryLookup({ word: tappedWord, lookupWord, bridged, anchorRect: rect, position: { top, maxHeight, mobile: mobilePdfLookup }, results, context });
    const pending = sources.filter(source => !dictionaryCache.has(`${source.id}:${wordKey}`));
    if (!pending.length) return;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 8000);

    // Fetch Merriam-Webster audio pronunciation for the word
    const audioKey = `merriam-audio:${wordKey}`;
    const audioPromise = !dictionaryCache.has(audioKey)
      ? fetchMerriamWebster(lookupWord, controller.signal)
          .then(result => {
            if (result?.audioUrl) {
              dictionaryCache.set(audioKey, { audioUrl: result.audioUrl });
            }
          })
          .catch(() => {})
      : Promise.resolve();

    // Results land independently, so a slow or failing source never blocks the others.
    const settle = (source, patch) => {
      if (requestId !== dictionaryRequestIdRef.current) return;
      setDictionaryLookup(current => current?.results
        ? { ...current, results: current.results.map(item => item.sourceId === source.id ? { ...item, ...patch } : item) }
        : current);
    };
    await Promise.allSettled([
      ...pending.map(async source => {
        try {
          const value = await source.lookup(lookupWord, controller.signal);
          if (!value) { settle(source, { loading: false, error: `No definition found in ${source.label}.` }); return; }
          const result = { ...value, sourceId: source.id };
          dictionaryCache.set(`${source.id}:${wordKey}`, result);
          settle(source, { ...result, loading: false, error: '' });
        } catch {
          settle(source, { loading: false, error: controller.signal.aborted ? `${source.label} took too long to respond.` : `Couldn’t reach ${source.label}.` });
        }
      }),
      audioPromise
    ]);
    window.clearTimeout(timeoutId);
  }

  function toggleDictionarySource(nextId) {
    if (!DICTIONARY_SOURCES.some(source => source.id === nextId)) return;
    let next;
    if (dictionarySources.includes(nextId)) {
      // A word always needs at least one dictionary, so the last one can't be removed.
      if (dictionarySources.length === 1) return;
      next = dictionarySources.filter(id => id !== nextId);
    } else {
      // Newly picked dictionaries are appended, so the order of the array always
      // matches the order the user selected them.
      next = [...dictionarySources, nextId];
    }
    setDictionarySources(next);
    const current = dictionaryLookup;
    if (current?.word && current.anchorRect) showWordDefinition(current.word, current.anchorRect, { sourceIds: next, keepMenu: true, context: current.context, englishWord: current.bridged ? current.lookupWord : '' });
  }

  // The list of dictionaries is rendered in a portal so the card's own scroll area
  // can't clip it. A short one-line meaning would otherwise leave only a sliver of
  // the list visible. It is anchored under the source button and widened to match the
  // card, flipping above the button when there isn't enough room below.
  function openDictionaryMenu() {
    const button = dictionaryMenuButtonRef.current;
    const popover = dictionaryPopoverRef.current;
    if (!button || !popover) return;
    const buttonRect = button.getBoundingClientRect();
    const popoverRect = popover.getBoundingClientRect();
    const gap = 6;
    const edge = 10;
    const width = popoverRect.width;
    const left = Math.max(edge, Math.min(popoverRect.left, window.innerWidth - edge - width));
    // Each entry is ~42px and every group adds a small label row, so the list is measured
    // tall enough to show all of them at once when the viewport has room.
    const desiredHeight = DICTIONARY_SOURCES.length * 42 + DICTIONARY_GROUPS.length * 30 + 12;
    const spaceBelow = Math.max(0, window.innerHeight - buttonRect.bottom - gap - edge);
    const spaceAbove = Math.max(0, buttonRect.top - gap - edge);
    const placeBelow = spaceBelow >= desiredHeight || spaceBelow >= spaceAbove;
    const maxHeight = Math.max(48, Math.min(desiredHeight, placeBelow ? spaceBelow : spaceAbove));
    const top = placeBelow ? buttonRect.bottom + gap : Math.max(edge, buttonRect.top - gap - maxHeight);
    window.clearTimeout(dictionaryMenuCloseTimerRef.current);
    setDictionaryMenuClosing(false);
    // The list covers the card, and the platform draws its own text-selection handles (plus
    // Chrome's tap-to-search bar) above every page element, so they floated over the options.
    // Dropping the selection the lookup came from removes them.
    window.getSelection()?.removeAllRanges();
    setDictionaryMenuPosition({ top, left, width, maxHeight });
    setDictionaryMenuOpen(true);
  }

  // Closing plays a short fade-out first, then unmounts the list so it never just
  // blinks away.
  function closeDictionaryMenu() {
    window.clearTimeout(dictionaryMenuCloseTimerRef.current);
    setDictionaryMenuClosing(true);
    dictionaryMenuCloseTimerRef.current = window.setTimeout(() => {
      setDictionaryMenuOpen(false);
      setDictionaryMenuClosing(false);
    }, 180);
  }

  function toggleDictionaryMenu() {
    if (dictionaryMenuOpen && !dictionaryMenuClosing) closeDictionaryMenu();
    else openDictionaryMenu();
  }

  // Anchors the selection bar over the range it belongs to: centred on it, above it when
  // there is room, otherwise below, and always kept clear of the toolbar and the edges.
  function openSelectionMenu(text, rect, context) {
    const trimmed = String(text || '').trim();
    if (!trimmed || !rect) return;
    const gap = 10;
    const edge = 10;
    const barWidth = Math.min(readerTranslateActiveRef.current ? 215 : 285, Math.max(0, window.innerWidth - edge * 2));
    const barHeight = 58;
    const toolbarBottom = readerDocumentRef.current?.querySelector('.reader-sticky-toolbar')?.getBoundingClientRect().bottom ?? 0;
    const safeTop = Math.max(edge, toolbarBottom + edge);
    const left = Math.min(Math.max(rect.left + rect.width / 2, edge + barWidth / 2), window.innerWidth - edge - barWidth / 2);
    const above = rect.top - gap - barHeight;
    const top = above < safeTop ? Math.min(window.innerHeight - edge - barHeight, rect.bottom + gap) : above;
    setSelectionMenu({ text: trimmed, rect, context: String(context || ''), left, top });
  }

  function closeSelectionMenu() {
    setSelectionMenu(null);
  }

  // The dictionary icon looks up the word the selection already carried, without disturbing it.
  const lookUpSelection = useCallback(() => {
    const current = selectionMenu;
    if (!current) return;
    setSelectionMenu(null);
    // The range is no longer needed, and dropping it takes the platform's own selection
    // handles off the screen so they don't pile up over the definition.
    window.getSelection()?.removeAllRanges();
    showWordDefinition(current.text, current.rect, { context: current.context });
  }, [selectionMenu]);

  const copySelection = useCallback(() => {
    const text = selectionMenu?.text;
    if (!text) return;
    setSelectionMenu(null);
    window.getSelection()?.removeAllRanges();
    writeClipboardText(text).then(ok => showHighlightToast(ok ? 'Copied.' : 'Could not copy.'));
  }, [selectionMenu]);

  const askAboutSelection = useCallback(() => {
    const text = selectionMenu?.text;
    if (!text) return;
    if (!authUser) { onRequireLogin?.('Sign in to ask AI about selected text.'); return; }
    setSelectionMenu(null);
    window.getSelection()?.removeAllRanges();
    // Each Ask AI tap on a selection is a fresh scoped conversation about those words.
    startNewSelectionPassage(text);
    setAssistantSheetOpen(true);
  }, [selectionMenu, authUser, onRequireLogin, startNewSelectionPassage]);

  const highlightSelection = useCallback(() => {
    const text = selectionMenu?.text;
    if (!text) return;
    setSelectionMenu(null);
    // Keep the selection so it can be highlighted
    const selection = window.getSelection?.();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    if (range) {
      highlightRangeRef.current = range;
      setHighlightMode(true);
    }
  }, [selectionMenu]);

  function lookupWordAtPoint(x, y) {
    // While the highlighter is armed the same gestures pick text instead of looking
    // words up, so dictionary, long-press and double-tap all route here first.
    if (highlightModeRef.current) {
      beginHighlightPick(x, y);
      return;
    }
    const selection = window.getSelection?.();
    const selectedText = selection?.toString().trim();
    const selectedRange = selection?.rangeCount ? selection.getRangeAt(0) : null;
    if (selectedText && selectedRange && !selectedRange.collapsed && readableSurfaceFor(selectedRange.commonAncestorContainer)) {
      // Never replace a live selection with a single word picked under the finger. On touch
      // devices the long-press timer and contextmenu can fire while the reader is dragging
      // the native handles to stretch a word into a phrase; rebuilding the range here snaps
      // it back to one word and destroys the handles. The bar follows whatever the platform
      // selection covers, whether that is one word or many.
      window.clearTimeout(dictionarySelectionTimerRef.current);
      openSelectionMenu(selectedText, selectedRange.getBoundingClientRect(), sentenceAroundRange(selectedRange));
      return;
    }
    const match = getWordAtPoint(x, y);
    if (match) {
      selection?.removeAllRanges();
      selection?.addRange(match.range);
      // iOS WebKit suppresses handles for script-set selections, so reveal them here too —
      // otherwise a long-press that lands before native selection is ready leaves a single
      // word the reader cannot stretch.
      revealIosSelectionHandles(readableSurfaceFor(match.range.commonAncestorContainer), match.range);
      openSelectionMenu(match.word, match.rect, sentenceAroundRange(match.range));
    }
  }

  function closeReaderDictionary() {
    dictionaryRequestIdRef.current += 1;
    window.clearTimeout(dictionarySelectionTimerRef.current);
    const selection = window.getSelection?.();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const textSurface = readableSurfaceFor(range?.commonAncestorContainer);
    if (range && textSurface) selection.removeAllRanges();
    dictionaryPointerSelectionRef.current = null;
    dictionaryPointerSelectionChangedRef.current = false;
    // If the source picker is open, let its close animation finish before unmounting
    // the whole card, otherwise the list would blink away with no transition.
    if (dictionaryMenuOpen && !dictionaryMenuClosing) {
      closeDictionaryMenu();
      window.setTimeout(() => setDictionaryLookup(null), 180);
      return;
    }
    setDictionaryMenuOpen(false);
    setDictionaryLookup(null);
  }

  // Hit-tests the painted PDF highlight boxes. Reading-mode marks are real elements
  // and are found through the DOM instead, so this only runs in PDF mode.
  function pdfHighlightHitTest(x, y) {
    const viewer = readerDocumentRef.current?.querySelector('.reader-pdf-viewer');
    if (!viewer) return null;
    for (const [page, cached] of pdfHighlightRectsRef.current) {
      const layer = viewer.querySelector(`.reader-highlight-layer[data-page="${page}"]`);
      if (!layer) continue;
      const layerRect = layer.getBoundingClientRect();
      for (const entry of cached.entries) {
        for (const rect of entry.rects) {
          if (x >= layerRect.left + rect.left && x <= layerRect.left + rect.left + rect.width
            && y >= layerRect.top + rect.top && y <= layerRect.top + rect.top + rect.height) {
            return { id: entry.id, page, x, y };
          }
        }
      }
    }
    return null;
  }

  function openHighlightMenuAt(id, x, y) {
    window.getSelection()?.removeAllRanges();
    // The two popovers share the same space, so picking a highlight closes any open
    // definition first instead of leaving the colour picker hidden behind it.
    closeReaderDictionary();
    setSelectionMenu(null);
    setHighlightMenu({ id, x, y });
  }

  function handleReadableTextClick(event) {
    if (skipChromeToggleForNextClickRef.current) {
      skipChromeToggleForNextClickRef.current = false;
      readerLastTapRef.current = null;
      return;
    }
    if (Date.now() < ignoreReaderClickUntilRef.current) return;
    // Tapping an existing highlight opens its colour/remove menu instead of toggling
    // the reader chrome or triggering a dictionary lookup.
    const tappedMark = event.target.closest?.('mark.reader-hl');
    if (tappedMark?.dataset.hlId) {
      ignoreReaderClickUntilRef.current = Date.now() + 450;
      const markRect = tappedMark.getBoundingClientRect();
      openHighlightMenuAt(tappedMark.dataset.hlId, markRect.left + markRect.width / 2, markRect.top);
      return;
    }
    if (readerMode === 'pdf') {
      const hit = pdfHighlightHitTest(event.clientX, event.clientY);
      if (hit) {
        ignoreReaderClickUntilRef.current = Date.now() + 450;
        openHighlightMenuAt(hit.id, hit.x, hit.y);
        return;
      }
    }
    // Armed highlighter: a tap or long-press selects the word under the finger with
    // the platform's own selection handles. Nothing is marked until Done commits
    // whatever the selection covers.
    if (highlightModeRef.current) {
      // The click trailing a handle drag or text-selection swipe must not retarget
      // the pick — the reader is still adjusting the range they just made.
      if (highlightDragGestureRef.current) {
        highlightDragGestureRef.current = false;
        return;
      }
      // The click trailing a native handle release lands near the handles — outside
      // the selection boxes — but always within a few hundred ms of the selection's
      // last change. Swallow it or it re-picks one word and snaps the range back.
      if (Date.now() - highlightSelectionStampRef.current < 500) return;
      // Taps landing on or near the live selection must not rebuild it — that kills
      // the handles. beginHighlightPick applies the same guard for every other path.
      if (liveSelectionDistance(event.clientX, event.clientY) < HIGHLIGHT_PICK_GUARD_PX) {
        ignoreReaderClickUntilRef.current = Date.now() + 300;
        return;
      }
      if (event.target.closest?.('.reader-highlight-palette')) return;
      ignoreReaderClickUntilRef.current = Date.now() + 350;
      beginHighlightPick(event.clientX, event.clientY);
      return;
    }
    const now = Date.now();
    const previousTap = readerLastTapRef.current;
    const isQuickRepeat = previousTap && now - previousTap.time < 360 && Math.hypot(event.clientX - previousTap.x, event.clientY - previousTap.y) < 32;
    if (isQuickRepeat) {
      readerLastTapRef.current = null;
      ignoreReaderClickUntilRef.current = now + 500;
      // Cancel pending chrome toggle since this is a double-tap
      window.clearTimeout(readerChromeToggleTimerRef.current);
      readerChromeToggleTimerRef.current = null;
      // Double-tap zoom only for PDF mode, anchored at tap position
      if (readerMode === 'pdf') {
        // Calculate focus point for zoom anchoring
        let focus = null;
        const viewer = readerPdfViewerRef.current;
        const stage = viewer?.querySelector('.reader-pdf-stage');
        const frame = stage?.querySelector('.reader-pdf-page-frame');
        const scroller = viewer?.querySelector('.reader-pdf-scroll');
        if (stage && frame) {
          const stageRect = stage.getBoundingClientRect();
          const frameRect = frame.getBoundingClientRect();
          if (frameRect.width > 0 && frameRect.height > 0) {
            const clamp = value => Math.min(1, Math.max(0, value));
            const focusX = clamp((event.clientX - frameRect.left) / frameRect.width);
            const focusY = clamp((event.clientY - frameRect.top) / frameRect.height);
            focus = { x: focusX, y: focusY, offsetX: event.clientX - stageRect.left, offsetY: event.clientY - stageRect.top };
          }
        } else if (scroller) {
          const scrollerRect = scroller.getBoundingClientRect();
          const pages = scroller.querySelectorAll('.reader-pdf-scroll-page');
          let pageEl = document.elementFromPoint?.(event.clientX, event.clientY)?.closest?.('.reader-pdf-scroll-page') || null;
          if (!pageEl && pages.length) {
            const uniform = scroller.scrollHeight / pages.length || 1;
            const index = Math.max(0, Math.min(pages.length - 1, Math.floor((scroller.scrollTop + (event.clientY - scrollerRect.top)) / uniform)));
            pageEl = pages[index];
          }
          const pageRect = pageEl?.getBoundingClientRect();
          if (pageRect && pageRect.width > 0 && pageRect.height > 0) {
            const clamp = value => Math.min(1, Math.max(0, value));
            const focusX = clamp((event.clientX - pageRect.left) / pageRect.width);
            const focusY = clamp((event.clientY - pageRect.top) / pageRect.height);
            focus = { x: focusX, y: focusY, offsetX: event.clientX - scrollerRect.left, offsetY: event.clientY - scrollerRect.top, page: Number(pageEl.dataset.page) || 1 };
          }
        }
        
        if (pdfZoom >= PDF_MAX_ZOOM - 0.01) {
          if (focus) pdfViewMemoryRef.current = { zoom: 1, focus };
          setPdfZoom(1);
        } else {
          if (focus) pdfViewMemoryRef.current = { zoom: PDF_MAX_ZOOM, focus };
          setPdfZoom(PDF_MAX_ZOOM);
        }
      }
      return;
    }
    if (window.getSelection?.()?.toString()) return;
    readerLastTapRef.current = { x: event.clientX, y: event.clientY, time: now };
    // Delay chrome toggle to see if this is part of a double-tap
    window.clearTimeout(readerChromeToggleTimerRef.current);
    readerChromeToggleTimerRef.current = window.setTimeout(() => {
      toggleReaderChrome();
      readerChromeToggleTimerRef.current = null;
    }, 300);
  }

  // Rendering a fresh PDF canvas for every touchmove is far too slow to keep up with the
  // fingers: each render cancels the previous one, so the page barely moves until the
  // gesture stops and then jumps. The gesture therefore only stretches what is already on
  // screen with a CSS transform — free for the compositor to follow — and the page is
  // re-rendered once, at the final zoom, when the fingers lift.
  function setReaderPinchScale(scale) {
    const viewer = readerPdfViewerRef.current;
    if (!viewer) return;
    if (scale === null) {
      viewer.classList.remove('is-pinching');
      viewer.style.removeProperty('--reader-pinch-scale');
      viewer.style.removeProperty('--reader-pinch-origin');
      return;
    }
    viewer.style.setProperty('--reader-pinch-scale', String(scale));
    viewer.classList.add('is-pinching');
  }

  // The stretch is anchored on the spot the fingers are actually pinching: the page point
  // between the two fingers is the fixed point, so that part of the page grows and shrinks
  // under the fingers — the way pinch zoom behaves everywhere else — instead of the page
  // scaling about its own middle and sliding away from where the reader is looking.
  function updatePinchOrigin(midX, midY) {
    const viewer = readerPdfViewerRef.current;
    const stage = viewer?.querySelector('.reader-pdf-stage');
    const frame = stage?.querySelector('.reader-pdf-page-frame');
    const scroller = viewer?.querySelector('.reader-pdf-scroll');
    if (stage && frame) {
      const stageRect = stage.getBoundingClientRect();
      const frameRect = frame.getBoundingClientRect();
      if (frameRect.width > 0 && frameRect.height > 0) {
        const clamp = value => Math.min(1, Math.max(0, value));
        const focusX = clamp((midX - frameRect.left) / frameRect.width);
        const focusY = clamp((midY - frameRect.top) / frameRect.height);
        viewer.style.setProperty('--reader-pinch-origin', `${(focusX * 100).toFixed(4)}% ${(focusY * 100).toFixed(4)}%`);
        return { x: focusX, y: focusY, offsetX: midX - stageRect.left, offsetY: midY - stageRect.top };
      }
    } else if (scroller) {
      // Scrolled view: the pinch is over whichever page the fingers straddle, so the page under
      // the midpoint is found first — its own box then gives the page-relative point to anchor on.
      const scrollerRect = scroller.getBoundingClientRect();
      const pages = scroller.querySelectorAll('.reader-pdf-scroll-page');
      let pageEl = document.elementFromPoint?.(midX, midY)?.closest?.('.reader-pdf-scroll-page') || null;
      if (!pageEl && pages.length) {
        const uniform = scroller.scrollHeight / pages.length || 1;
        const index = Math.max(0, Math.min(pages.length - 1, Math.floor((scroller.scrollTop + (midY - scrollerRect.top)) / uniform)));
        pageEl = pages[index];
      }
      const pageRect = pageEl?.getBoundingClientRect();
      if (pageRect && pageRect.width > 0 && pageRect.height > 0) {
        const clamp = value => Math.min(1, Math.max(0, value));
        const focusX = clamp((midX - pageRect.left) / pageRect.width);
        const focusY = clamp((midY - pageRect.top) / pageRect.height);
        viewer.style.setProperty('--reader-pinch-origin', `${Math.max(0, midX - scrollerRect.left + scroller.scrollLeft).toFixed(2)}px ${Math.max(0, midY - scrollerRect.top + scroller.scrollTop).toFixed(2)}px`);
        return { x: focusX, y: focusY, offsetX: midX - scrollerRect.left, offsetY: midY - scrollerRect.top, page: Number(pageEl.dataset.page) || 1 };
      }
    }
    return null;
  }

  function beginReaderPinch(event) {
    const [first, second] = event.touches;
    readerTouchStartRef.current = null;
    window.clearTimeout(dictionaryLongPressTimerRef.current);
    const midX = (first.clientX + second.clientX) / 2;
    const midY = (first.clientY + second.clientY) / 2;
    const focus = updatePinchOrigin(midX, midY);
    readerPinchRef.current = {
      startDistance: Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY),
      startZoom: pdfZoom,
      zoom: pdfZoom,
      focus
    };
  }

  function handleReadableTouchStart(event) {
    if (readerMode === 'pdf' && event.touches.length === 2) { beginReaderPinch(event); return; }
    handleReaderTouchStart(event);
    window.clearTimeout(dictionaryLongPressTimerRef.current);
    window.clearTimeout(readerChromeToggleTimerRef.current);
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    const point = { x: touch.clientX, y: touch.clientY };
    dictionaryLongPressTimerRef.current = window.setTimeout(() => {
      dictionaryLongPressTimerRef.current = null;
      // When the platform has already started native selection (or the reader is dragging
      // its handles), leave it alone — a programmatic word pick here would collapse a
      // multi-word selection back to one word. selectionchange keeps the bar in sync.
      const activeSelection = window.getSelection?.();
      const activeRange = activeSelection?.rangeCount ? activeSelection.getRangeAt(0) : null;
      if (activeSelection?.toString().trim() && activeRange && !activeRange.collapsed
        && readableSurfaceFor(activeRange.commonAncestorContainer)) return;
      ignoreReaderClickUntilRef.current = Date.now() + 600;
      lookupWordAtPoint(point.x, point.y);
    }, 600);
  }


  function handleReadableTouchMove(event) {
    const pinch = readerPinchRef.current;
    if (pinch && event.touches.length === 2) {
      const [first, second] = event.touches;
      const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
      if (pinch.startDistance > 1 && distance > 1) {
        const zoom = Math.max(pdfMinZoomRef.current, Math.min(PDF_MAX_ZOOM, pinch.startZoom * (distance / pinch.startDistance)));
        pinch.zoom = zoom;
        // Vertical scroll mode only: track the finger midpoint so the stretch stays anchored
        // under the fingers as they drift — the scroller's content-space origin is stable
        // during the CSS transform. Page-flip mode keeps its origin fixed from pinch start
        // because its percentage-of-frame calculation would be wrong against the transformed rect.
        const viewer = readerPdfViewerRef.current;
        if (viewer?.querySelector('.reader-pdf-scroll') && !viewer?.querySelector('.reader-pdf-stage')) {
          const midX = (first.clientX + second.clientX) / 2;
          const midY = (first.clientY + second.clientY) / 2;
          const focus = updatePinchOrigin(midX, midY);
          if (focus) pinch.focus = focus;
        }
        setReaderPinchScale(zoom / pinch.startZoom);
      }
      return;
    }
    const start = readerTouchStartRef.current;
    const touch = event.touches[0];
    if (!start || !touch) return;
    if (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10) {
      window.clearTimeout(dictionaryLongPressTimerRef.current);
      window.clearTimeout(readerChromeToggleTimerRef.current);
    }
  }

  function handleReadableContextMenu(event) {
    event.preventDefault();
    // contextmenu is the long-press signal on touch devices, so the fallback timer from
    // handleReadableTouchStart must not fire later and stomp a selection being stretched.
    window.clearTimeout(dictionaryLongPressTimerRef.current);
    dictionaryLongPressTimerRef.current = null;
    ignoreReaderClickUntilRef.current = Date.now() + 600;
    lookupWordAtPoint(event.clientX, event.clientY);
  }

  function handleReaderTouchStart(event) {
    if (event.touches.length !== 1) { readerTouchStartRef.current = null; return; }
    const touch = event.touches[0];
    readerTouchStartRef.current = { x: touch.clientX, y: touch.clientY };
  }

  function handleReaderTouchEnd(event) {
    window.clearTimeout(dictionaryLongPressTimerRef.current);
    dictionaryLongPressTimerRef.current = null;
    window.clearTimeout(readerChromeToggleTimerRef.current);
    // The fingers have lifted, so the stretched page is handed over to a real render at the
    // zoom the gesture ended on. The transform is dropped in the same tick as the zoom so
    // the page never shows both at once.
    if (readerPinchRef.current) {
      const pinch = readerPinchRef.current;
      readerPinchRef.current = null;
      readerTouchStartRef.current = null;
      setReaderPinchScale(null);
      ignoreReaderClickUntilRef.current = Date.now() + 500;
      const zoom = Math.round(pinch.zoom * 10) / 10;
      if (zoom !== pdfZoom) {
        // The stretch was anchored on the page point between the fingers, so the fresh render
        // is told to scroll that same point back under the same spot on screen; without it the
        // page would jump to a different part of itself as the real canvas replaces the preview.
        if (pdfViewMemoryRef.current) pdfViewMemoryRef.current.focus = pinch.focus;
        setPdfZoom(zoom);
      } else if (pdfViewMemoryRef.current) {
        pdfViewMemoryRef.current.focus = null;
      }
      return;
    }
    const start = readerTouchStartRef.current;
    readerTouchStartRef.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch || (!documentHandle?.pdf && !documentHandle?.epub)) return;
    // Only a page shown at fit width can be swiped sideways to the next one. A magnified page is
    // panned with one finger instead, so a drag across it must never be read as a page swipe —
    // that is what made a pan change the page.
    if (readerMode === 'pdf' && pdfZoom > 1) return;
    // A horizontal drag that produced a text selection is not a page swipe.
    if (window.getSelection?.()?.toString()) return;
    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;
    if (Math.abs(deltaX) < 60 || Math.abs(deltaX) < Math.abs(deltaY) * 1.25) return;
    ignoreReaderClickUntilRef.current = Date.now() + 500;
    if (event.cancelable) event.preventDefault();
    const isEpub = documentHandle?.epub !== undefined;
    const readerSource = isEpub ? documentHandle.epub : documentHandle.pdf;
    readPage(readerSource, pageNumber + (deltaX < 0 ? 1 : -1), true);
  }

  function handleReaderSurfaceKey(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    toggleReaderChrome();
  }

  const visibleBooks = activeFolderId === 'all'
    ? books
    : books.filter(book => (book.folder_ids || []).includes(activeFolderId));
  // Inside the Library's Books section only bookmarked books are listed, flat (no folders).
  const embeddedBooks = books.filter(book => bookBookmarkPage(book) !== null);
  const displayBooks = embedded ? embeddedBooks : visibleBooks;
  const activeFolderName = activeFolderId === 'all' ? 'All Books' : folders.find(folder => folder.id === activeFolderId)?.name || '';
  const activeFolder = folders.find(folder => folder.id === activeFolderId);
  // Pinned folders float to the top (just after "All Books"); the rest keep their created order.
  const orderedFolders = [...folders].sort((a, b) => {
    const pinnedA = pinnedFolderIds.indexOf(a.id);
    const pinnedB = pinnedFolderIds.indexOf(b.id);
    if (pinnedA !== -1 || pinnedB !== -1) {
      if (pinnedA === -1) return 1;
      if (pinnedB === -1) return -1;
      return pinnedA - pinnedB;
    }
    return new Date(a.created_at) - new Date(b.created_at);
  });

  return <section className="books-page ui reader-page" hidden={hidden} aria-labelledby={!embedded && activeFolderId === 'folders' ? 'booksTitle' : undefined} aria-label={embedded ? 'Books' : activeFolderId === 'folders' ? undefined : activeFolderName}>
    {!documentHandle ? <>
      {!embedded && activeFolderId === 'folders' && <header className="books-page-header reader-heading"><div><h1 id="booksTitle">My Books</h1><p>Upload PDFs, read in text mode, summarize pages, and ask Gemini questions.</p></div></header>}
      {authLoading && <div className="research-state reader-signin" role="status"><h2>Restoring your bookshelf…</h2></div>}
      {!authLoading && !authUser && <div className="research-state reader-signin"><h2>Your private book shelf</h2><p>Sign in to upload PDFs and keep them in your account.</p><button className="btn primary" type="button" onClick={() => onRequireLogin?.('Sign in to upload and read your books.')}>Sign in</button></div>}
      {error && <div className="note" role="alert">{error}</div>}
      {uploadResult && <div className="note info" role="status">{uploadResult}</div>}
      {uploadSkipped.length > 0 && <div className="note warn" role="status">{uploadSkipped.length} duplicate {uploadSkipped.length === 1 ? 'PDF' : 'PDFs'} skipped — already in your library: {uploadSkipped.join(', ')}.</div>}
      {!authLoading && authUser && <>
        {!embedded && (activeFolderId === 'folders' ? <section className="reader-folder-section" aria-label="Book folders">
          <div className="reader-folder-grid" aria-label="Book folders">
            <button type="button" className={`reader-folder-card is-all${activeFolderId === 'all' ? ' is-active' : ''}`} aria-pressed={activeFolderId === 'all'} aria-label={`All Books, ${books.length} ${books.length === 1 ? 'item' : 'items'}`} onClick={() => setActiveFolderId('all')}>
              <svg className="reader-folder-card-icon" viewBox="0 0 48 42" aria-hidden="true"><path d="M4 11a5 5 0 0 1 5-5h11l6 5h13a5 5 0 0 1 5 5v17a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M4 15a5 5 0 0 1 5-5h30a5 5 0 0 1 5 5v18a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><g className="reader-folder-books"><path d="M14 24v10"/><path d="M19 21v13"/><path d="M24 23v11"/><path d="M29 20v14"/><path d="M34 24v10"/></g></svg>
              <strong>All Books</strong><span>{books.length} {books.length === 1 ? 'item' : 'items'}</span>
            </button>
            {orderedFolders.map(folder => {
              const itemCount = books.filter(book => (book.folder_ids || []).includes(folder.id)).length;
              const pinned = pinnedFolderIds.includes(folder.id);
              const menuOpen = folderMenuId === folder.id;
              const pinFull = !pinned && pinnedFolderIds.length >= MAX_PINNED_FOLDERS;
              return <div className={`reader-folder-card-wrap${pinned ? ' is-pinned' : ''}${menuOpen ? ' is-menu-open' : ''}`} key={folder.id}>
                <button type="button" className={`reader-folder-card${activeFolderId === folder.id ? ' is-active' : ''}`} aria-pressed={activeFolderId === folder.id} aria-haspopup="menu" aria-expanded={menuOpen} aria-label={`${folder.name}, ${itemCount} ${itemCount === 1 ? 'item' : 'items'}. Long press for folder options.`}
                  onClick={() => handleFolderCardClick(folder)}
                  onPointerDown={event => startFolderLongPress(event, folder)}
                  onPointerMove={moveFolderLongPress}
                  onPointerUp={cancelFolderLongPress}
                  onPointerLeave={cancelFolderLongPress}
                  onPointerCancel={cancelFolderLongPress}
                  onContextMenu={event => openFolderMenu(event, folder)}>
                  <svg className="reader-folder-card-icon" viewBox="0 0 48 42" aria-hidden="true"><path d="M4 11a5 5 0 0 1 5-5h11l6 5h13a5 5 0 0 1 5 5v17a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M4 15a5 5 0 0 1 5-5h30a5 5 0 0 1 5 5v18a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/></svg>
                  <strong>{folder.name}</strong><span>{itemCount} {itemCount === 1 ? 'item' : 'items'}</span>
                </button>
                {pinned && <span className="reader-folder-pinned-badge" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg><span className="reader-folder-pinned-badge-text">Pinned</span></span>}
                {menuOpen && <><button className="reader-folder-menu-dismiss" type="button" aria-label={`Close options for ${folder.name}`} onClick={() => setFolderMenuId('')}></button><div className="reader-folder-menu" role="menu" style={{ left: `${folderMenuPosition.left}px`, top: `${folderMenuPosition.top}px` }}>
                  <button type="button" role="menuitem" disabled={pinFull} title={pinFull ? `You can pin up to ${MAX_PINNED_FOLDERS} folders` : undefined} onClick={() => { toggleFolderPin(folder.id); setFolderMenuId(''); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>{pinned ? 'Unpin from top' : pinFull ? `Pin to top (max ${MAX_PINNED_FOLDERS})` : 'Pin to top'}</button>
                  <button type="button" role="menuitem" onClick={() => openFolderRename(folder)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z"/></svg>Rename folder</button>
                  <button type="button" role="menuitem" className="is-danger" onClick={() => { setFolderPendingRemoval(folder); setFolderMenuId(''); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>Delete folder</button>
                  <p className="reader-folder-menu-note">{pinnedFolderIds.length} of {MAX_PINNED_FOLDERS} pinned</p>
                </div></>}
              </div>;
            })}
            <button className="reader-folder-card reader-folder-create-card" type="button" onClick={() => { setFolderName(''); setFolderDialogBook(null); setFolderDialogOpen(true); }} aria-label="Create folder">
              <svg className="reader-folder-card-icon" viewBox="0 0 48 42" aria-hidden="true"><path d="M4 11a5 5 0 0 1 5-5h11l6 5h13a5 5 0 0 1 5 5v17a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M4 15a5 5 0 0 1 5-5h30a5 5 0 0 1 5 5v18a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M24 18v12m-6-6h12"/></svg>
              <strong>Create folder</strong><span>Organize your PDFs</span>
            </button>
          </div>
        </section> : <section className="reader-folder-contents" aria-label={`${activeFolderName} books`}>
          <header className="reader-folder-content-heading">
            <div className="reader-folder-heading-main">
              <nav className="reader-folder-breadcrumb" aria-label="Breadcrumb">
                <button type="button" onClick={() => setActiveFolderId('folders')}>My Books</button>
                <span aria-hidden="true">/</span>
                {folderEditingId === activeFolderId && activeFolder ? <form className="reader-folder-rename-inline" onSubmit={event => { event.preventDefault(); renameFolder(activeFolder); }}>
                  <input autoFocus aria-label="Folder name" value={folderEditingName} onChange={event => setFolderEditingName(event.target.value)} maxLength={80} />
                  <button type="submit" disabled={folderUpdating || !folderEditingName.trim()} aria-label="Save folder name" title="Save"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg></button>
                  <button type="button" onClick={() => { setFolderEditingId(''); setFolderEditingName(''); }} aria-label="Cancel rename" title="Cancel"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
                </form> : <h2 aria-current="page">{activeFolderName}</h2>}
              </nav>
              <div className="reader-folder-content-title">
                <p>{visibleBooks.length} {visibleBooks.length === 1 ? 'book' : 'books'}</p>
              </div>
            </div>
            {activeFolder && <div className="reader-folder-actions-wrap">
              <button className="reader-folder-more reader-more-toggle" type="button" aria-label={`Folder options for ${activeFolder.name}`} aria-expanded={folderActionsOpen} data-menu-used={folderMenuInteracted} onClick={() => { setFolderMenuInteracted(true); setFolderActionsOpen(value => !value); }}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg></button>
              {folderActionsOpen && <><button className="reader-folder-menu-dismiss" type="button" aria-label="Close folder options" onClick={() => setFolderActionsOpen(false)}></button><div className="reader-folder-menu" role="menu">
                <button type="button" role="menuitem" disabled={!pinnedFolderIds.includes(activeFolder.id) && pinnedFolderIds.length >= MAX_PINNED_FOLDERS} title={!pinnedFolderIds.includes(activeFolder.id) && pinnedFolderIds.length >= MAX_PINNED_FOLDERS ? `You can pin up to ${MAX_PINNED_FOLDERS} folders` : undefined} onClick={() => { toggleFolderPin(activeFolder.id); setFolderActionsOpen(false); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>{pinnedFolderIds.includes(activeFolder.id) ? 'Unpin from top' : pinnedFolderIds.length >= MAX_PINNED_FOLDERS ? `Pin to top (max ${MAX_PINNED_FOLDERS})` : 'Pin to top'}</button>
                <button type="button" role="menuitem" onClick={() => { setFolderEditingId(activeFolder.id); setFolderEditingName(activeFolder.name); setFolderActionsOpen(false); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z"/></svg>Rename folder</button>
                <button type="button" role="menuitem" className="is-danger" onClick={() => { setFolderPendingRemoval(activeFolder); setFolderActionsOpen(false); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>Delete folder</button>
              </div></>}
            </div>}
          </header>
        </section>)}
        <input ref={fileInput} type="file" accept="application/pdf,.pdf,application/epub+zip,.epub" multiple hidden onChange={uploadBook} />
        {(embedded || activeFolderId !== 'folders') && <>
        {loading && books.length === 0 && <div className="research-state" role="status">Loading your books…</div>}
        {!loading && embedded && embeddedBooks.length === 0 && <div className="research-state"><h2>No bookmarked books yet</h2><p>Open a book and tap the bookmark button to keep it in your Library.</p></div>}
        {!loading && !embedded && books.length === 0 && <div className="research-state"><h2>No books yet</h2><p>Upload a PDF or EPUB to add your first book.</p></div>}
        {!loading && !embedded && books.length > 0 && visibleBooks.length === 0 && <div className="research-state"><h2>No books in {activeFolderName}</h2><p>Upload a PDF or EPUB to add it to this folder.</p></div>}
        <div className="reader-book-grid">{displayBooks.map(book => <article className={`reader-book-card${!embedded && bookMenuOpenId === book.id ? ' is-menu-open' : ''}`} key={book.id}>
          <button type="button" className="reader-book-open" onPointerEnter={() => prewarmBookUrl(book)} onPointerDown={() => prewarmBookUrl(book)} onFocus={() => prewarmBookUrl(book)} onClick={() => openBook(book)} disabled={busy} aria-label={`Open ${book.title}`}>
            <BookCoverThumbnail book={book} resolveUrl={getSignedBookUrl} />
          </button>
          <div className="reader-book-info-row">
            <button type="button" className="reader-book-title-button" onPointerEnter={() => prewarmBookUrl(book)} onPointerDown={() => prewarmBookUrl(book)} onFocus={() => prewarmBookUrl(book)} onClick={() => openBook(book)} disabled={busy}><span className="reader-book-details"><strong>{book.title}</strong><small><span className="reader-book-format">{(book.format || 'pdf').toUpperCase()}</span>{(book.file_size / (1024 * 1024)).toFixed(1)} MB</small></span></button>
          {!embedded && <div className="reader-book-actions-wrap">
            <button className="reader-book-more reader-more-toggle" type="button" aria-label={`Options for ${book.title}`} aria-expanded={bookMenuOpenId === book.id} data-menu-used={bookMenuInteractedId === book.id} onClick={event => toggleBookMenu(event, book.id)}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg></button>
            {bookMenuOpenId === book.id && <><button className="reader-book-menu-dismiss" type="button" aria-label="Close book options" onClick={() => setBookMenuOpenId('')}></button><div className={`reader-book-menu${bookMenuUp ? ' is-up' : ''}`} ref={bookMenuRef} role="menu">
              <button type="button" role="menuitem" onClick={() => { openBookFolders(book); setBookMenuOpenId(''); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h5l2 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 10v7m-3.5-3.5h7"/></svg>Organize in folders</button>
              <button type="button" role="menuitem" onClick={() => { setBookPendingRename(book); setBookEditingName(book.title); setError(''); setBookMenuOpenId(''); }} disabled={busy}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z"/></svg>Rename book</button>
              {!embedded && activeFolder && <button type="button" role="menuitem" className="is-danger" onClick={() => { setBookPendingRemoval({ action: 'remove-folder', book, folderId: activeFolder.id, folderName: activeFolder.name }); setBookMenuOpenId(''); }} disabled={busy}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>Remove from folder</button>}
              <button type="button" role="menuitem" className="is-danger" onClick={() => { setBookPendingRemoval({ action: 'delete', book }); setBookMenuOpenId(''); }} disabled={busy}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>Delete this book</button>
            </div></>}
          </div>}
          </div>
        </article>)}</div>
        {!embedded && <div className="reader-library-actions">
          {activeFolderId !== 'all' && activeFolderId !== 'folders' && <button className="reader-library-add-btn" type="button" onClick={openAddBookDialog} disabled={busy || addingBooks} aria-label="Add existing books"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M5 12h14"/></svg></button>}
          <button className="reader-library-upload" type="button" onClick={() => fileInput.current?.click()} disabled={busy} aria-label={busy ? 'Uploading books' : `Upload books to ${activeFolderName}`} title={busy ? 'Uploading books' : 'Upload books'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 18.5h10a4 4 0 0 0 .4-8 6 6 0 0 0-11.5-1.2 4.6 4.6 0 0 0 1.1 9.2Z"/><path d="M12 16V10m0 0-2.8 2.8M12 10l2.8 2.8"/></svg></button>
        </div>}
        </>}
      </>}
    </> : <>
      <div className={`reader-open-layout${readerChromeVisible ? '' : ' reader-chrome-hidden'}${readerQuestionFocused ? ' reader-keyboard-open' : ''}${readerControlsOpen ? ' reader-controls-open' : ''}${assistantSheetOpen ? ' reader-sheet-open' : ''}${highlightMode ? ' reader-highlighting' : ''}`} ref={readerDocumentRef}>
        {(() => {
          const isEpub = documentHandle?.epub !== undefined;
          const numPages = isEpub ? (documentHandle?.pages?.length || epubPagesRef.current?.length || 1) : (documentHandle?.pdf?.numPages || 1);
          const readerSource = isEpub ? documentHandle.epub : documentHandle.pdf;
          return (
            <>
              <span className="reader-page-indicator" aria-live="polite" aria-label={readerTranslateActive ? readerMessage(readerTranslateLang, 'pageOf', pageNumber, numPages) : `Page ${pageNumber} of ${numPages}`}>{pageNumber} / {numPages}</span>
              {/* A desktop reader has no swipe gesture, so the page is turned by clicking a chevron
                  in either margin. Hidden below 760px, where swiping already does this. */}
              <div className="reader-page-turn" role="group" aria-label="Change page">
                <button className="reader-page-turn-button" type="button" onClick={() => readPage(readerSource, pageNumber - 1, true)} disabled={pageNumber <= 1} aria-label="Previous page" title="Previous page"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 5-7 7 7 7"/></svg></button>
                <button className="reader-page-turn-button" type="button" onClick={() => readPage(readerSource, pageNumber + 1, true)} disabled={pageNumber >= numPages} aria-label="Next page" title="Next page"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 5 7 7-7 7"/></svg></button>
              </div>
            </>
          );
        })()}
        <article className="reader-document reader-document-full">
          <div className="reader-sticky-toolbar">
            <header className="reader-document-header">
              <button className="reader-back-button" type="button" onClick={closeBookReader} aria-label="Back to My Books" title="Back to My Books"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 5-7 7 7 7"/></svg><span>My Books</span></button>
              <div className="reader-document-title"><h1 title={readableBookTitle(documentHandle.book.title)}>{readableBookTitle(documentHandle.book.title)}</h1></div>
              <div className="reader-document-actions">
                {!documentHandle.book.incoming && <>
                <button className={`reader-bookmark-toggle${isOnBookmarkedPage ? ' is-active' : ''}`} type="button" aria-pressed={isOnBookmarkedPage} aria-label={isOnBookmarkedPage ? `Remove bookmark on page ${pageNumber}` : `Bookmark page ${pageNumber}`} title={isOnBookmarkedPage ? 'Remove bookmark' : bookmarkedPage ? `Move bookmark to page ${pageNumber}` : 'Bookmark this page'} disabled={bookmarkSaving} onClick={toggleBookmark}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 4h11a1 1 0 0 1 1 1v15l-6.5-4-6.5 4V5a1 1 0 0 1 1-1Z"/></svg></button>
                </>}
                <button className="reader-controls-toggle reader-more-toggle" type="button" aria-label="Reader settings" title="Reader settings" aria-haspopup="dialog" aria-expanded={readerControlsOpen} data-menu-used={readerControlsInteracted} aria-controls="readerControlsPanel" onClick={() => { setReaderControlsInteracted(true); setReaderControlsOpen(open => !open); }}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/></svg></button>
              </div>
            </header>
            {(() => {
              const isEpub = documentHandle?.epub !== undefined;
              const numPages = isEpub ? (documentHandle?.pages?.length || epubPagesRef.current?.length || 1) : (documentHandle?.pdf?.numPages || 1);
              const readerSource = isEpub ? documentHandle.epub : documentHandle.pdf;
              return (
                <input className="reader-page-scrubber" type="range" min="1" max={numPages} step="1" value={scrubPage} onChange={event => scrubToPage(event.target.value)} onPointerUp={() => { window.clearTimeout(scrubTextTimerRef.current); readPage(readerSource, scrubLiveRef.current); }} onKeyUp={event => { if (event.key.startsWith('Arrow') || event.key.startsWith('Page') || event.key === 'Home' || event.key === 'End') { window.clearTimeout(scrubTextTimerRef.current); readPage(readerSource, scrubLiveRef.current); } }} aria-label="Page slider" aria-valuetext={`Page ${scrubPage} of ${numPages}`} title={`Page ${scrubPage} of ${numPages}`} />
              );
            })()}
            {readerControlsOpen && <section className="reader-controls-panel" id="readerControlsPanel" ref={readerControlsRef} role="dialog" aria-label="Reader controls">
              <nav className="reader-mode-tabs" aria-label="Reading mode">
                {!(documentHandle?.epub) && <button type="button" className={readerMode === 'pdf' ? 'is-active' : ''} aria-pressed={readerMode === 'pdf'} onClick={() => { setDictionaryLookup(null); setReaderMode('pdf'); }}>PDF mode</button>}
                <button type="button" className={readerMode === 'text' ? 'is-active' : ''} aria-pressed={readerMode === 'text'} onClick={() => { setDictionaryLookup(null); setReaderMode('text'); }}>Reading Mode</button>
              </nav>
              {readerMode === 'text' && <div className="reader-pdf-tone-picker reader-translate-picker" role="group" aria-label="Translate this page">
                <span lang={readerMessageLang}>{readerMessages.translateLabel}</span>
                <div>
                  {READER_TRANSLATIONS.map(([code, label]) => <button key={code} type="button" lang={code === 'off' ? undefined : code} className={readerTranslateLang === code ? 'is-active' : ''} aria-pressed={readerTranslateLang === code} onClick={() => setReaderTranslateLang(code)}>{label}</button>)}
                </div>
              </div>}
              {readerMode === 'pdf' && <div className="reader-pdf-tone-picker reader-nav-picker" role="group" aria-label="PDF page navigation">
                <span>Page navigation</span>
                <div>
                  <button type="button" className={!pdfScroll ? 'is-active' : ''} aria-pressed={!pdfScroll} onClick={() => setPdfScroll(false)}>Page flip</button>
                  <button type="button" className={pdfScroll ? 'is-active' : ''} aria-pressed={pdfScroll} onClick={() => setPdfScroll(true)}>Vertical scroll</button>
                </div>
              </div>}
              <div className="reader-pdf-tone-picker" role="group" aria-label="Page color">
                <span>Page color</span>
                <div>
                  {[
                    ['original', 'Original', '#fff'],
                    ['gray', 'Gray', '#454b57'],
                    ['dark', 'Dark', '#252a33'],
                    ['sepia', 'Sepia', '#f3e2bf']
                  ].map(([tone, label, swatch]) => <button key={tone} type="button" className={activeTone === tone ? 'is-active' : ''} aria-pressed={activeTone === tone} onClick={() => setActiveTone(tone)}><i style={{ backgroundColor: swatch }} aria-hidden="true" />{label}</button>)}
                </div>
              </div>
              <div className="reader-pdf-zoom" aria-label="Zoom controls">
                <button className="btn reader-fullscreen" type="button" onClick={() => { if (!document.fullscreenElement) { readerDocumentRef.current?.requestFullscreen?.()?.catch(() => setError('Full-screen viewing is not available in this browser.')); } else document.exitFullscreen?.(); }}>{isFullscreen ? 'Exit full screen' : 'Full screen'}</button>
                <button className="btn" type="button" aria-label="Zoom out" title="Zoom out" disabled={activeZoom <= (readerMode === 'pdf' ? pdfMinZoom : 0.6)} onClick={() => setActiveZoom(value => readerMode === 'pdf' ? Math.round(Math.max(pdfMinZoom, value / 1.25) * 100) / 100 : Math.round(Math.max(0.6, value - 0.1) * 10) / 10)}>−</button>
                <button className="btn" type="button" title="Fit page to width" onClick={() => setActiveZoom(1)}>Fit</button>
                <button className="btn" type="button" aria-label="Zoom in" title="Zoom in" disabled={activeZoom >= (readerMode === 'pdf' ? PDF_MAX_ZOOM : 2.4)} onClick={() => setActiveZoom(value => readerMode === 'pdf' ? Math.round(Math.min(PDF_MAX_ZOOM, value * 1.25) * 100) / 100 : Math.round(Math.min(2.4, value + 0.1) * 10) / 10)}>+</button>
              </div>
            </section>}
          </div>
          {(readerMode === 'pdf' && !documentHandle?.epub)
            ? <div key="pdf-viewer" className="reader-pdf-viewer" ref={readerPdfViewerRef} role="region" tabIndex={0} onClick={handleReadableTextClick} onKeyDown={handleReaderSurfaceKey} onTouchStart={handleReadableTouchStart} onTouchMove={handleReadableTouchMove} onTouchEnd={handleReaderTouchEnd} onTouchCancel={() => { readerTouchStartRef.current = null; readerPinchRef.current = null; setReaderPinchScale(null); window.clearTimeout(dictionaryLongPressTimerRef.current); window.clearTimeout(readerChromeToggleTimerRef.current); }} onContextMenu={handleReadableContextMenu} aria-label="PDF page. Long-press selectable text to see its definition. Double-tap to zoom in or out from that position. Swipe left or right to change pages. Tap to hide or show reader controls.">{(pdfScroll ? <PdfScrollView pdf={documentHandle.pdf} pageNumber={pageNumber} zoom={pdfZoom} tone={pdfTone} onPageChange={page => readPage(documentHandle.pdf, page)} onRendered={handleInitialPageRendered} scrollMemory={pdfViewMemoryRef} decorateLayer={decoratePdfLayer} decorateData={highlights} /> : <PdfCanvasPage pdf={documentHandle.pdf} pageNumber={pageNumber} zoom={pdfZoom} tone={pdfTone} onRendered={handleInitialPageRendered} scrollMemory={pdfViewMemoryRef} decorateLayer={decoratePdfLayer} decorateData={highlights} />)}</div>
            : <div key="reader-text" className={`reader-text${readerTranslateActive && readerTranslateLang === 'ur' ? ' is-rtl' : ''}`} role="region" tabIndex={0} dir={readerTranslateActive && readerTranslateLang === 'ur' ? 'rtl' : undefined} lang={readerTranslateActive ? readerTranslateLang : undefined} data-reader-tone={readerTextTone} style={{ '--reader-zoom': String(readerTextZoom - 0.1), ...(readerTextTone === 'dark' ? { background: '#252a33', color: '#e6e8ec' } : readerTextTone === 'gray' ? { background: '#454b57', color: '#e8ebf0' } : readerTextTone === 'sepia' ? { background: '#f3e2bf', color: '#3a2d18' } : null) }} onClick={handleReadableTextClick} onKeyDown={handleReaderSurfaceKey} onTouchStart={handleReadableTouchStart} onTouchMove={handleReadableTouchMove} onTouchEnd={handleReaderTouchEnd} onTouchCancel={() => { readerTouchStartRef.current = null; readerPinchRef.current = null; setReaderPinchScale(null); window.clearTimeout(dictionaryLongPressTimerRef.current); window.clearTimeout(readerChromeToggleTimerRef.current); }} onContextMenu={handleReadableContextMenu} aria-label={readerTranslateActive ? readerMessage(readerTranslateLang, 'surfaceLabel') : 'Readable page text. Long-press a word to see its definition. Tap to hide or show reader controls.'} aria-live="polite">{ocrStatus === 'loading' ? <ReaderLoading lang={readerMessageLang} label={readerMessages.reading} /> : ocrStatus === 'running' ? <ReaderLoading lang={readerMessageLang} label={readerMessages.ocr} /> : ocrStatus === 'cleaning' ? <ReaderLoading lang={readerMessageLang} label={readerMessages.cleaning} /> : ocrStatus === 'failed' ? <ReaderNotice lang={readerMessageLang} text={readerMessages.ocrFailed} /> : readerTranslateActive && translateStatus === 'translating' ? <ReaderLoading lang={readerMessageLang} label={readerMessages.translating} /> : readerTranslateActive && translateStatus === 'failed' ? <ReaderNotice lang={readerMessageLang} text={readerMessages.translateFailed} detail={translateError} action={<button className="reader-notice-action" type="button" lang={readerMessageLang} onClick={event => { event.stopPropagation(); setTranslateAttempt(value => value + 1); }}>{readerMessages.retry}</button>} /> : readerTranslateActive ? (translatedText ? <ReaderTextBlocks key={`${readerTranslateLang}:${translatedText}`} text={translatedText} /> : <ReaderNotice lang={readerMessageLang} text={readerMessages.noText} />) : pageText ? <ReaderTextBlocks key={pageText} text={pageText} /> : <ReaderNotice lang={readerMessageLang} text={readerMessages.noText} />}</div>}
        </article>
        <section className="reader-action-dock" aria-label="Book actions">
          {/* Reading mode is the only surface with a translation, so its switch sits directly
              above the mode toggle and only exists while that mode is open. One tap steps on to
              the next language. It is styled exactly like the mode toggle below it, so nothing on
              the button itself says which language is showing — only the page does. */}
          {readerMode === 'text' && <button className={`reader-translate-toggle${!documentHandle?.pdf ? ' is-centered' : ''}`} type="button" onMouseDown={event => event.preventDefault()} onClick={() => setReaderTranslateLang(nextReaderTranslation(readerTranslateLang))} aria-label={readerMessages.translateSwitch} title={readerMessages.translateSwitch}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.2"/><path d="M3.8 12h16.4"/><path d="M12 3.8c2.4 2.7 2.4 13.7 0 16.4"/><path d="M12 3.8c-2.4 2.7-2.4 13.7 0 16.4"/></svg></button>}
          {documentHandle?.pdf && <button className="reader-mode-toggle" type="button" onMouseDown={event => event.preventDefault()} onClick={toggleReaderMode} aria-label={readerMode === 'pdf' ? 'Switch to Reading Mode' : 'Switch to PDF mode'} title={readerMode === 'pdf' ? 'Switch to Reading Mode' : 'Switch to PDF mode'}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="15" r="3.6"/><circle cx="18" cy="15" r="3.6"/><path d="M9.6 14.6a2.4 2.4 0 0 1 4.8 0"/><path d="M2.6 13.4 5 8.2c.7-1.3 1.5-2 3.2-2"/><path d="M21.4 13.4 19 8.2c-.7-1.3-1.5-2-3.2-2"/></svg></button>}
          <div className="reader-action-dock-inner">
            <form className="reader-question-form" onSubmit={event => askBook(event, 'question')}>
              <button className="reader-summary-inline" type="button" onMouseDown={event => event.preventDefault()} onClick={event => askBook(event, 'summary')} disabled={assistantBusy || !pageText}>{assistantBusy && answerKind === 'summary' ? 'Preparing…' : 'Summarize'}</button>
              <input ref={readerQuestionInputRef} value={question} onChange={event => setQuestion(event.target.value)} onFocus={() => setReaderQuestionFocused(true)} onBlur={() => setReaderQuestionFocused(false)} placeholder={selectionQuote ? 'Ask about the selected passage…' : 'Ask Gemini about anything…'} aria-label="Ask Gemini a question" />
              <button className={`btn primary reader-question-submit${assistantBusy && answerKind === 'question' ? ' is-loading' : ''}`} type="submit" onMouseDown={event => event.preventDefault()} aria-label={assistantBusy && answerKind === 'question' ? 'Gemini is thinking' : 'Ask Gemini'} aria-busy={assistantBusy && answerKind === 'question'} title="Ask Gemini" disabled={assistantBusy || !question.trim()}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4.5 4.5"/></svg></button>
            </form>
          </div>
        </section>
        {highlightMode && <div className="reader-highlight-palette" role="toolbar" aria-label="Highlight tools">
          {HIGHLIGHT_COLORS.map(([value, label]) => {
            const active = highlightColor === value;
            return <button key={value} type="button" className={`reader-highlight-swatch reader-hl-swatch-${value}${active ? ' is-active' : ''}`} aria-label={`${label} highlight`} title={label} aria-pressed={active} onClick={() => setHighlightColor(value)}>
              {active && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg>}
            </button>;
          })}
          <button type="button" className="reader-highlight-cancel" onClick={() => { window.getSelection()?.removeAllRanges(); setHighlightMode(false); }}>Cancel</button>
          <button type="button" className="reader-highlight-done" onClick={finishHighlighting}>Done</button>
        </div>}
        {assistantSheetOpen && documentHandle && <div className="reader-sheet-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setAssistantSheetOpen(false); }}>
      <section className="reader-assistant-sheet" role="dialog" aria-modal="false" aria-labelledby="readerSheetTitle">
        <header><div className="reader-sheet-grabber" aria-hidden="true"/><h2 id="readerSheetTitle">{answerKind === 'summary' ? 'Page summary' : 'Ask Gemini'}</h2><button className="reader-sheet-close" type="button" aria-label="Close response" onClick={() => setAssistantSheetOpen(false)}>×</button></header>
        {selectionQuote && answerKind === 'question' && <div className="reader-sheet-quote">
          <div className="reader-sheet-quote-head"><span>Quoted selection · Page {selectionQuote.page}</span><button type="button" aria-label="Remove selected passage" title="Remove" onClick={() => { assistantRequestIdRef.current += 1; setAssistantBusyPage(0); setSelectionQuote(null); setReaderAssistantError(''); }}>×</button></div>
          <blockquote>“{selectionQuote.text}”</blockquote>
          <small>Answers use this passage only, unless you ask about the whole page.</small>
        </div>}
        <div className="reader-sheet-content" ref={readerSheetContentRef} aria-live="polite">
          {readerConversation.map((message, index) => <article className={`reader-chat-message is-${message.role}`} key={`${message.role}-${message.page}-${index}`}>
            <header><strong>{message.kind === 'summary' ? 'Page summary' : message.role === 'user' ? 'You' : 'Gemini'}</strong><span>Page {message.page}</span></header>
            {message.quote && <blockquote className="reader-chat-quote">“{message.quote}”</blockquote>}
            {message.role === 'assistant' ? <MarkdownText text={message.text} /> : <p>{message.text}</p>}
            {message.sources?.length > 0 && <div className="reader-chat-sources"><strong>Web sources</strong>{message.sources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noreferrer">{source.title}</a>)}</div>}
          </article>)}
          {assistantBusy && <p className="reader-sheet-loading">{answerKind === 'summary' ? 'Preparing your page summary…' : 'Gemini is preparing an answer…'}</p>}
          {readerAssistantError && <p className="reader-error" role="alert">{readerAssistantError}</p>}
        </div>
      </section>
        </div>}
      </div>
    </>}
    {selectionMenu && documentHandle && <div className="reader-selection-bar" ref={selectionBarRef} role="toolbar" aria-label="Selected text" style={{ left: `${selectionMenu.left}px`, top: `${selectionMenu.top}px` }}>
      <button type="button" className="reader-selection-action" onMouseDown={event => event.preventDefault()} onClick={lookUpSelection} aria-label={`Definition of ${selectionMenu.text}`} title="Definition">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
        <span>Definition</span>
      </button>
      <button type="button" className="reader-selection-action" onMouseDown={event => event.preventDefault()} onClick={askAboutSelection} aria-label={`Ask AI about ${selectionMenu.text}`} title="Ask AI">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2l1.5 4.5L20 8l-4.5 1.5L14 14l-1.5-4.5L8 8l4.5-1.5L14 2z"/><path d="M5 13l1 2.5L9 17l-2.5 1L5 21l-1-2.5L1 17l2.5-1L5 13z"/></svg>
        <span>Ask AI</span>
      </button>
      {!readerTranslateActive && <button type="button" className="reader-selection-action" onMouseDown={event => event.preventDefault()} onClick={highlightSelection} aria-label="Highlight selected text" title="Highlight">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>
        <span>Highlight</span>
      </button>}
      <button type="button" className="reader-selection-action" onMouseDown={event => event.preventDefault()} onClick={copySelection} aria-label="Copy selected text" title="Copy">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
        <span>Copy</span>
      </button>
    </div>}
    {dictionaryLookup && documentHandle && <aside className={`reader-dictionary-popover${dictionaryLookup.position.mobile ? ' is-mobile-pdf-lookup' : ''}`} ref={dictionaryPopoverRef} role="dialog" aria-label={`Definition of ${dictionaryLookup.word}`} style={{ left: '50%', transform: 'translateX(-50%)', top: `${dictionaryLookup.position.top}px`, maxHeight: `${dictionaryLookup.position.maxHeight}px` }}>
      <header>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <h2>{dictionaryLookup.word}</h2>
          {dictionaryLookup.bridged ? <p className="reader-dictionary-bridge" lang="en">{dictionaryLookup.lookupWord}</p> : null}
          <button type="button" className="reader-dictionary-audio" onClick={() => {
            const wordKey = (dictionaryLookup.lookupWord || dictionaryLookup.word).toLocaleLowerCase();
            const audioData = dictionaryCache.get(`merriam-audio:${wordKey}`);
            if (audioData?.audioUrl) {
              const audio = new Audio(audioData.audioUrl);
              audio.play().catch(err => console.error('Audio play error:', err));
            } else {
              console.error('Audio not yet loaded for this word');
            }
          }} title="Play pronunciation">🔊</button>
        </div>
        <button ref={dictionaryMenuButtonRef} type="button" className="reader-dictionary-source reader-dictionary-source-menu" aria-label="Choose dictionaries" title="Choose dictionaries" aria-haspopup="listbox" aria-expanded={dictionaryMenuOpen && !dictionaryMenuClosing} onClick={toggleDictionaryMenu} />
        <button type="button" className="reader-dictionary-close" aria-label="Close definition" onClick={closeReaderDictionary}>×</button>
      </header>
      <div className="reader-dictionary-results">
        {dictionaryLookup.bridging ? <p role="status" lang={readerMessageLang}>{readerMessages.findingWord}</p>
          : dictionaryLookup.bridgeError ? <p className="reader-dictionary-block-error" role="status" lang={readerMessageLang}>{readerMessages.wordNotFound}</p>
          : (dictionaryLookup.results || []).map(entry => <section className="reader-dictionary-block" key={entry.sourceId}>
          {dictionaryLookup.results.length > 1 && <h3 className="reader-dictionary-block-source">{entry.label}</h3>}
          {entry.phonetic && <span className="reader-dictionary-block-phonetic">{entry.phonetic}</span>}
          {entry.loading ? <p role="status">Looking up definition…</p> : entry.error ? <p className="reader-dictionary-block-error" role="status">{entry.error}</p> : <>
            {entry.translations?.length ? <dl className="reader-dictionary-translations">{entry.translations.map(translation => <div key={translation.language}><dt>{translation.language}</dt><dd dir="auto">{translation.text}</dd></div>)}</dl> : null}
            {entry.definitions?.length ? <ol>{entry.definitions.map((definition, index) => <li key={`${definition.partOfSpeech}-${index}`}><span>{definition.partOfSpeech}</span><p>{definition.definition}</p>{definition.example && <blockquote>“{definition.example}”</blockquote>}</li>)}</ol> : null}
          </>}
        </section>)}
      </div>
    </aside>}
    {dictionaryMenuOpen && dictionaryMenuPosition && createPortal(
      <div className={`reader-dictionary-menu${dictionaryMenuClosing ? ' is-closing' : ''}`} ref={dictionaryMenuRef} role="listbox" aria-multiselectable="true" aria-label="Choose dictionaries" style={{ top: `${dictionaryMenuPosition.top}px`, left: `${dictionaryMenuPosition.left}px`, width: `${dictionaryMenuPosition.width}px`, maxHeight: `${dictionaryMenuPosition.maxHeight}px` }}>
        {DICTIONARY_GROUPS.map(group => {
          const sources = DICTIONARY_SOURCES.filter(source => source.group === group.id);
          if (!sources.length) return null;
          return <div className="reader-dictionary-menu-group" role="group" aria-label={group.label} key={group.id}>
            <span className="reader-dictionary-menu-group-label" aria-hidden="true">{group.label}</span>
            {sources.map(source => {
              const active = dictionarySources.includes(source.id);
              return <button key={source.id} type="button" role="option" aria-selected={active} className={active ? 'is-active' : ''} onClick={() => toggleDictionarySource(source.id)}><span className="reader-dictionary-menu-check" aria-hidden="true">{active ? '✓' : ''}</span>{source.label}</button>;
            })}
          </div>;
        })}
      </div>,
      document.body
    )}
    {highlightMenu && documentHandle && !dictionaryLookup && (() => {
      const current = highlightsRef.current.find(item => item.id === highlightMenu.id);
      return <div className="reader-highlight-menu" role="dialog" aria-label="Highlight options">
        <div className="reader-highlight-menu-head">
          <span className="reader-highlight-menu-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg></span>
          <span>Highlight</span>
        </div>
        <div className="reader-highlight-menu-colors" role="group" aria-label="Highlight colour">
          {HIGHLIGHT_COLORS.map(([value, label]) => {
            const active = current?.color === value;
            return <button key={value} type="button" className={`reader-highlight-menu-color reader-hl-swatch-${value}${active ? ' is-active' : ''}`} aria-label={`Make ${label}`} title={label} aria-pressed={active} onClick={() => updateHighlightColor(highlightMenu.id, value)}>
              {active && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg>}
            </button>;
          })}
        </div>
        <button type="button" className="reader-highlight-menu-delete" onClick={() => deleteHighlight(highlightMenu.id)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>
          Remove highlight
        </button>
      </div>;
    })()}
    {highlightToast && <div className={`reader-highlight-toast${highlightToastClosing ? ' is-leaving' : ''}`} role="status">{highlightToast}</div>}
    {uploadStatus && createPortal(
      <div className="reader-upload-overlay" role="presentation">
        <section className="reader-upload-dialog" role="status" aria-live="polite" aria-busy="true" aria-labelledby="readerUploadTitle">
          <span className="reader-upload-spinner" aria-hidden="true" />
          <h2 id="readerUploadTitle">{uploadStatus}</h2>
          <p title={uploadFileName}>{uploadFileName}</p>
          <small>{(uploadFileSize / (1024 * 1024)).toFixed(1)} MB · PDF</small>
          <div className="reader-upload-progress" aria-hidden="true"><span /></div>
          <small className="reader-upload-hint">Keep this page open while the upload finishes.</small>
        </section>
      </div>,
      document.body
    )}
    {openingBook && createPortal(
      <div className="reader-book-opening-screen" role="status" aria-live="polite" aria-busy="true">
        <main className="reader-book-opening-stage">
          <div className="reader-book-opening-status">
            <span className="reader-upload-spinner" aria-hidden="true" />
            <strong>Opening {openingBook.format === 'epub' || /\.epub$/i.test(openingBook.title || '') ? 'EPUB' : 'PDF'}…</strong>
          </div>
        </main>
      </div>,
      document.body
    )}
    {pdfPasswordRequest && createPortal(
      <div className="auth-overlay account-confirm-overlay reader-password-overlay" onMouseDown={event => { if (event.target === event.currentTarget) cancelPdfPassword(); }}>
        <form className="auth-dialog account-confirm-dialog reader-password-dialog" role="dialog" aria-modal="true" aria-labelledby="readerPasswordTitle" onSubmit={submitPdfPassword}>
          <div className="account-confirm-heading">
            <div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></div>
            <h2 id="readerPasswordTitle">This file is locked</h2>
          </div>
          <p className="auth-intro">“{pdfPasswordRequest.title}” is password-protected. Enter its password to open it.</p>
          <label className="auth-field" htmlFor="readerPasswordInput">Password
            <span className="reader-password-input-wrap">
              <input id="readerPasswordInput" type={pdfPasswordVisible ? 'text' : 'password'} autoComplete="current-password" autoFocus value={pdfPassword} onChange={event => setPdfPassword(event.target.value)} placeholder="Enter the file password" />
              <button type="button" className="reader-password-visibility" aria-label={pdfPasswordVisible ? 'Hide password' : 'View password'} title={pdfPasswordVisible ? 'Hide password' : 'View password'} aria-pressed={pdfPasswordVisible} onClick={() => setPdfPasswordVisible(visible => !visible)}>
                {pdfPasswordVisible
                  ? <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.6 5.7A10.6 10.6 0 0 1 12 5.5c6.4 0 10 6.5 10 6.5a16 16 0 0 1-3 3.8M6.4 6.6A16 16 0 0 0 2 12s3.6 6.5 10 6.5c1.2 0 2.3-.2 3.3-.6"/><path d="m3 3 18 18"/></svg>
                  : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>}
              </button>
            </span>
          </label>
          {pdfPasswordError && <p className="reader-error" role="alert">{pdfPasswordError}</p>}
          <div className="account-confirm-actions">
            <button type="button" className="btn" onClick={cancelPdfPassword}>Cancel</button>
            <button type="submit" className="btn primary" disabled={!pdfPassword.trim()}>Unlock &amp; open</button>
          </div>
        </form>
      </div>,
      document.body
    )}
    {bookPendingRename && createPortal(
      <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !bookUpdating) { setBookPendingRename(null); setBookEditingName(''); } }}>
        <form className="auth-dialog account-confirm-dialog reader-folder-dialog" role="dialog" aria-modal="true" onSubmit={renameBook} aria-labelledby="renameBookTitle">
          <button className="auth-close" type="button" aria-label="Close rename dialog" onClick={() => { if (!bookUpdating) { setBookPendingRename(null); setBookEditingName(''); } }} disabled={bookUpdating}>×</button>
          <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z"/></svg></div><h2 id="renameBookTitle">Rename book</h2></div>
          <p className="auth-intro">Update the title of <strong>{bookPendingRename.title}</strong>.</p>
          {error && <p className="reader-error" role="alert">{error}</p>}
          <label className="auth-field" htmlFor="renameBookName">Book name<input id="renameBookName" type="text" value={bookEditingName} onChange={event => setBookEditingName(event.target.value)} maxLength={180} required autoFocus placeholder={bookPendingRename.title} /></label>
          <div className="account-confirm-actions"><button className="btn" type="button" onClick={() => { setBookPendingRename(null); setBookEditingName(''); }} disabled={bookUpdating}>Cancel</button><button className="btn primary" type="submit" disabled={bookUpdating || !bookEditingName.trim()}>{bookUpdating ? 'Saving…' : 'Save name'}</button></div>
        </form>
      </div>,
      document.body
    )}
    {folderRenaming && createPortal(
      <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !folderUpdating) { setFolderRenaming(null); setFolderEditingId(''); setFolderEditingName(''); } }}>
        <form className="auth-dialog account-confirm-dialog reader-folder-dialog" role="dialog" aria-modal="true" onSubmit={event => { event.preventDefault(); renameFolder(folderRenaming); }} aria-labelledby="renameFolderTitle">
          <button className="auth-close" type="button" aria-label="Close rename dialog" onClick={() => { if (!folderUpdating) { setFolderRenaming(null); setFolderEditingId(''); setFolderEditingName(''); } }} disabled={folderUpdating}>×</button>
          <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z"/></svg></div><h2 id="renameFolderTitle">Rename folder</h2></div>
          <p className="auth-intro">Update the name of <strong>{folderRenaming.name}</strong>.</p>
          {error && <p className="reader-error" role="alert">{error}</p>}
          <label className="auth-field" htmlFor="renameFolderName">Folder name<input id="renameFolderName" type="text" value={folderEditingName} onChange={event => setFolderEditingName(event.target.value)} maxLength={60} required autoFocus placeholder={folderRenaming.name} /></label>
          <div className="account-confirm-actions"><button className="btn" type="button" onClick={() => { setFolderRenaming(null); setFolderEditingId(''); setFolderEditingName(''); }} disabled={folderUpdating}>Cancel</button><button className="btn primary" type="submit" disabled={folderUpdating || !folderEditingName.trim()}>{folderUpdating ? 'Saving…' : 'Save name'}</button></div>
        </form>
      </div>,
      document.body
    )}
    {folderDialogOpen && createPortal(
      <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !folderCreating && !folderSaving) { setFolderDialogOpen(false); setFolderDialogBook(null); } }}>
        <form className="auth-dialog account-confirm-dialog reader-folder-dialog" role="dialog" aria-modal="true" onSubmit={folderDialogBook ? saveBookFolders : createFolder} aria-labelledby="createBookFolderTitle">
          <button className="auth-close" type="button" aria-label="Close folder dialog" onClick={() => { if (!folderCreating && !folderSaving) { setFolderDialogOpen(false); setFolderDialogBook(null); } }} disabled={folderCreating || folderSaving}>×</button>
          <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 7.5a2 2 0 0 1 2-2h5l2 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 10.5v6m-3-3h6"/></svg></div><h2 id="createBookFolderTitle">{folderDialogBook ? 'Organize folders' : 'Create a folder'}</h2></div>
          <p className="auth-intro">{folderDialogBook ? <>Choose the folders for <strong>{folderDialogBook.title}</strong>.</> : 'Organize your uploaded books into folders.'}</p>
          {error && <p className="reader-error" role="alert">{error}</p>}
          {folderDialogBook ? <>
            {folders.length ? <div className="reader-folder-checklist" aria-label="Available folders">{folders.map(folder => <label className="reader-folder-checkbox" key={folder.id}><input type="checkbox" checked={selectedBookFolderIds.includes(folder.id)} onChange={event => setSelectedBookFolderIds(current => event.target.checked ? [...new Set([...current, folder.id])] : current.filter(id => id !== folder.id))} /><span>{folder.name}</span></label>)}</div> : <p className="reader-folder-empty">You haven’t created any folders yet.</p>}
            <button className="reader-folder-create-link" type="button" onClick={() => { setFolderDialogBook(null); setFolderName(''); setError(''); }} disabled={folderSaving}>Create a folder</button>
          </> : <label className="auth-field" htmlFor="newBookFolderName">Folder name<input id="newBookFolderName" type="text" value={folderName} onChange={event => setFolderName(event.target.value)} maxLength={60} required autoFocus placeholder="e.g. Psychology" /></label>}
          <div className="account-confirm-actions"><button className="btn" type="button" onClick={() => { setFolderDialogOpen(false); setFolderDialogBook(null); }} disabled={folderCreating || folderSaving}>Cancel</button><button className="btn primary" type="submit" disabled={folderDialogBook ? folderSaving || folders.length === 0 : folderCreating || !folderName.trim()}>{folderDialogBook ? folderSaving ? 'Saving…' : 'Save folders' : folderCreating ? 'Creating…' : 'Create folder'}</button></div>
        </form>
      </div>,
      document.body
    )}
    {folderManagementOpen && createPortal(
      <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !folderUpdating && !folderDeleting) setFolderManagementOpen(false); }}>
        <section className="auth-dialog account-confirm-dialog reader-folder-dialog reader-folder-management" role="dialog" aria-modal="true" aria-labelledby="manageBookFoldersTitle">
          <button className="auth-close" type="button" aria-label="Close folder management" onClick={() => !folderUpdating && !folderDeleting && setFolderManagementOpen(false)} disabled={folderUpdating || folderDeleting}>×</button>
          <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 7.5a2 2 0 0 1 2-2h5l2 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg></div><h2 id="manageBookFoldersTitle">Manage folders</h2></div>
          <p className="auth-intro">Rename folders or remove a folder from your list. Its PDFs will remain in All books.</p>
          {error && <p className="reader-error" role="alert">{error}</p>}
          <div className="reader-folder-management-list">
            {folders.map(folder => <div className="reader-folder-management-row" key={folder.id}>
              {folderEditingId === folder.id ? <>
                <input aria-label={`Rename ${folder.name}`} value={folderEditingName} maxLength={60} autoFocus onChange={event => setFolderEditingName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); renameFolder(folder); } if (event.key === 'Escape') { setFolderEditingId(''); setFolderEditingName(''); } }} />
                <button type="button" className="reader-folder-manage-action" aria-label={`Save name for ${folder.name}`} title="Save name" onClick={() => renameFolder(folder)} disabled={folderUpdating || !folderEditingName.trim()}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg></button>
              </> : <>
                <span className="reader-folder-management-name">{folder.name}</span>
                <button type="button" className="reader-folder-manage-action" aria-label={`Rename ${folder.name}`} title="Rename folder" onClick={() => { setFolderEditingId(folder.id); setFolderEditingName(folder.name); setError(''); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z"/></svg></button>
                <button type="button" className="reader-folder-manage-action is-danger" aria-label={`Delete ${folder.name}`} title="Delete folder" onClick={() => setFolderPendingRemoval(folder)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>
              </>}
            </div>)}
          </div>
          <div className="account-confirm-actions"><button className="btn" type="button" onClick={() => setFolderManagementOpen(false)} disabled={folderUpdating || folderDeleting}>Done</button></div>
        </section>
      </div>,
      document.body
    )}
    {addBookDialogOpen && createPortal(
      <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !addingBooks) { setAddBookDialogOpen(false); setSelectedBookIds([]); setAddBookSearch(''); } }}>
        <form className="auth-dialog add-book-dialog" role="dialog" aria-modal="true" onSubmit={addBooksToFolder} aria-labelledby="addBookTitle">
          <button className="auth-close" type="button" aria-label="Close" onClick={() => { if (!addingBooks) { setAddBookDialogOpen(false); setSelectedBookIds([]); setAddBookSearch(''); } }} disabled={addingBooks}>×</button>
          <header className="add-book-header">
            <div className="add-book-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><path d="M12 11v6m-3-3h6"/></svg></div>
            <div className="add-book-heading">
              <h2 id="addBookTitle">Add books to folder</h2>
              <p>Choose books from All Books to add to <strong>{activeFolderName}</strong>.</p>
            </div>
          </header>
          {error && <p className="reader-error" role="alert">{error}</p>}
          {(() => {
            const booksNotInFolder = books.filter(book => !visibleBooks.some(vb => vb.id === book.id));
            const query = addBookSearch.trim().toLowerCase();
            const matches = query ? booksNotInFolder.filter(book => (book.title || '').toLowerCase().includes(query)) : booksNotInFolder;
            if (booksNotInFolder.length === 0) return <div className="add-book-empty"><span className="add-book-empty-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></span><strong>Everything is already here</strong><span>All of your books are already in {activeFolderName}.</span></div>;
            if (matches.length === 0) return <div className="add-book-empty"><span className="add-book-empty-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></span><strong>No books found</strong><span>Try a different title.</span></div>;
            return <>
              <div className="add-book-list-head"><span>Available books</span><span>{query ? `${matches.length} of ${booksNotInFolder.length}` : `${booksNotInFolder.length} books`}</span></div>
              <div className="add-book-list" aria-label="Available books">
                {matches.map(book => {
                  const selected = selectedBookIds.includes(book.id);
                  const format = String(book.format || '').toUpperCase();
                  return <button type="button" className={`add-book-row${selected ? ' is-selected' : ''}`} key={book.id} aria-pressed={selected} onClick={() => setSelectedBookIds(current => selected ? current.filter(id => id !== book.id) : [...current, book.id])} disabled={addingBooks}>
                    <span className="add-book-thumb"><BookCoverThumbnail book={book} resolveUrl={getSignedBookUrl} /></span>
                    <span className="add-book-info"><strong>{book.title}</strong>{(format || book.page_count) && <span className="add-book-subline">{format && <em className="add-book-format">{format}</em>}{book.page_count && <small>{book.page_count} pages</small>}</span>}</span>
                    <span className="add-book-check" aria-hidden="true">{selected && <svg viewBox="0 0 24 24"><path d="m5 13 4 4L19 7"/></svg>}</span>
                  </button>;
                })}
              </div>
            </>;
          })()}
          {books.some(book => !visibleBooks.some(vb => vb.id === book.id)) && <label className="add-book-search">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
            <input type="search" placeholder="Find a book by title" value={addBookSearch} onChange={event => setAddBookSearch(event.target.value)} aria-label="Search books to add" />
            {addBookSearch && <button type="button" className="add-book-search-clear" aria-label="Clear search" onClick={() => setAddBookSearch('')}>×</button>}
          </label>}
          <footer className="add-book-actions">
            <span className="add-book-footer-buttons">
              <button className="btn" type="button" onClick={() => { setAddBookDialogOpen(false); setSelectedBookIds([]); setAddBookSearch(''); }} disabled={addingBooks}>Cancel</button>
              <button className="btn primary" type="submit" disabled={addingBooks || selectedBookIds.length === 0}>{addingBooks ? 'Adding…' : `Add ${selectedBookIds.length} book${selectedBookIds.length === 1 ? '' : 's'}`}</button>
            </span>
          </footer>
        </form>
      </div>,
      document.body
    )}
    {folderPendingRemoval && createPortal(
      <div className="auth-overlay account-confirm-overlay reader-folder-delete-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !folderDeleting) setFolderPendingRemoval(null); }}>
        <section className="auth-dialog account-confirm-dialog library-unsave-confirm book-delete-confirm" role="alertdialog" aria-modal="true" aria-labelledby="deleteFolderTitle" aria-describedby="deleteFolderDescription">
          <button className="auth-close" type="button" aria-label="Cancel deleting folder" onClick={() => !folderDeleting && setFolderPendingRemoval(null)} disabled={folderDeleting}>×</button>
          <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></div><h2 id="deleteFolderTitle">Delete this folder?</h2></div>
          <p className="auth-intro" id="deleteFolderDescription">Delete “{folderPendingRemoval.name}”? Any PDFs in it will stay in All books, and only this folder assignment will be removed.</p>
          {error && <p className="reader-error" role="alert">{error}</p>}
          <div className="account-confirm-actions"><button className="btn" type="button" onClick={() => setFolderPendingRemoval(null)} disabled={folderDeleting}>Cancel</button><button className="btn primary" type="button" onClick={() => deleteFolder(folderPendingRemoval)} disabled={folderDeleting}>{folderDeleting ? 'Deleting…' : 'Delete folder'}</button></div>
        </section>
      </div>,
      document.body
    )}
    {bookPendingRemoval && createPortal(
      <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !busy) setBookPendingRemoval(null); }}>
        <section className="auth-dialog account-confirm-dialog library-unsave-confirm book-delete-confirm" role="alertdialog" aria-modal="true" aria-labelledby="deleteBookTitle" aria-describedby="deleteBookDescription">
          <button className="auth-close" type="button" aria-label="Cancel book action" onClick={() => !busy && setBookPendingRemoval(null)} disabled={busy}>×</button>
          <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></div><h2 id="deleteBookTitle">{bookPendingRemoval.action === 'remove-folder' ? 'Remove from folder?' : 'Delete this book?'}</h2></div>
          <p className="auth-intro" id="deleteBookDescription">{bookPendingRemoval.action === 'remove-folder' ? `Remove “${bookPendingRemoval.book.title}” from “${bookPendingRemoval.folderName}”? The PDF will remain in All Books.` : `Are you sure you want to delete this book? If you delete it, “${bookPendingRemoval.book.title}” will also be deleted from My Books and every folder. This can’t be undone.`}</p>
          <div className="account-confirm-actions">
            <button className="btn" type="button" onClick={() => setBookPendingRemoval(null)} disabled={busy}>Cancel</button>
            <button className="btn primary" type="button" onClick={() => bookPendingRemoval.action === 'remove-folder' ? removeBookFromFolder(bookPendingRemoval.book, bookPendingRemoval.folderId) : removeBook(bookPendingRemoval.book)} disabled={busy}>{busy ? (bookPendingRemoval.action === 'remove-folder' ? 'Removing…' : 'Deleting…') : (bookPendingRemoval.action === 'remove-folder' ? 'Remove' : 'Delete')}</button>
          </div>
        </section>
      </div>,
      document.body
    )}
    {bookmarkPendingRemoval && createPortal(
      <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !bookmarkSaving) setBookmarkPendingRemoval(null); }}>
        <section className="auth-dialog account-confirm-dialog library-unsave-confirm book-delete-confirm" role="alertdialog" aria-modal="true" aria-labelledby="removeBookmarkTitle" aria-describedby="removeBookmarkDescription">
          <button className="auth-close" type="button" aria-label="Cancel removing bookmark" onClick={() => !bookmarkSaving && setBookmarkPendingRemoval(null)} disabled={bookmarkSaving}>×</button>
          <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6.5 4h11a1 1 0 0 1 1 1v15l-6.5-4-6.5 4V5a1 1 0 0 1 1-1Z"/></svg></div><h2 id="removeBookmarkTitle">Remove this bookmark?</h2></div>
          <p className="auth-intro" id="removeBookmarkDescription">Remove the bookmark from “{bookmarkPendingRemoval.title}”? The book will be removed from your Library and will open from your last-read page instead.</p>
          <div className="account-confirm-actions">
            <button className="btn" type="button" onClick={() => setBookmarkPendingRemoval(null)} disabled={bookmarkSaving}>Keep</button>
            <button className="btn primary" type="button" onClick={confirmRemoveBookmark} disabled={bookmarkSaving}>{bookmarkSaving ? 'Removing…' : 'Remove'}</button>
          </div>
        </section>
      </div>,
      document.body
    )}
  </section>;
}
