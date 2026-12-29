import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiUrl } from '../../shared/apiBase.js';
import { getUserGeminiKey } from '../../shared/aiKey.js';
import { MultiSelect } from '../preferences/FilterPanel.jsx';
import RefreshButton from '../../components/RefreshButton.jsx';
import { SOURCES } from '../news/newsSources.js';
import { createNewsService } from '../news/newsService.js';
import { DICTIONARY_GROUPS, DICTIONARY_SOURCES, DEFAULT_DICTIONARY_SOURCE, READER_PREFS_STORAGE_KEY, READER_DICTIONARY_SOURCES_EVENT } from '../books/BooksPage.jsx';
import { storage } from '../../shared/storage.js';

const FILTERS_KEY = 'onh_podcast_filters_v1';
const FILTERS_VERSION = 3;
const TOPICS = [
  { id: 'ai', name: 'AI' },
  { id: 'technology', name: 'Technology' },
  { id: 'computer-science', name: 'Computer Science' },
  { id: 'science', name: 'Science' },
  { id: 'health', name: 'Health' },
  { id: 'leaders', name: 'CEOs & Founders' },
  { id: 'scientists-engineers', name: 'Scientists & Engineers' }
];
const ALL_TOPIC_IDS = TOPICS.map(topic => topic.id);
const PODCAST_SOURCES = [...new Map(SOURCES.map(source => {
  const host = source.searchHost || (source.feeds[0] ? new URL(source.feeds[0]).hostname.replace(/^(www|publish)\./, '') : source.id);
  return [host, source];
})).values()];
const ALL_SOURCE_IDS = ['youtube', ...PODCAST_SOURCES.map(source => source.id)];
const SOURCE_OPTIONS = [{ id: 'youtube', name: 'YouTube' }, ...PODCAST_SOURCES.map(source => ({ id: source.id, name: source.name.replace(/\s*\(AI\)$/i, '') }))];
const DATE_RANGES = [
  { id: '24h', label: 'Past 24 hours' },
  { id: '7d', label: 'Past 7 days' },
  { id: '30d', label: 'Past 30 days' },
  { id: 'all', label: 'Any time' }
];
const PAGE_SIZE_OPTIONS = [10, 20, 30, 40, 50];
const DEFAULT_PAGE_SIZE = 20;
const PAGE_BUTTON_COUNT = 5;
const SUMMARY_TYPES = [
  { id: 'detailed', label: 'Summary' },
  { id: 'qa', label: 'Questions & answers' }
];
function removeLegacyPodcastCaches() {
  try {
    const keys = [];
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (key?.startsWith('onh_podcast_feed_') && !key.startsWith('onh_podcast_feed_v11_')) keys.push(key);
    }
    keys.forEach(key => window.localStorage.removeItem(key));
  } catch {
    // Cache cleanup is best effort; loading the page must not depend on browser storage.
  }
}

function readCache(key, fallback) {
  try { return JSON.parse(window.localStorage.getItem(key) || 'null') || fallback; } catch { return fallback; }
}

function readPodcastFilters() {
  removeLegacyPodcastCaches();
  const saved = readCache(FILTERS_KEY, {});
  const topics = Array.isArray(saved.topics) ? saved.topics.filter(id => ALL_TOPIC_IDS.includes(id)) : [];
  const savedVersion = Number(saved.version) || 1;
  if (savedVersion < 2 && topics.length) topics.push('leaders');
  if (savedVersion < 3 && topics.length) topics.push('scientists-engineers');
  const sources = Array.isArray(saved.sources) ? saved.sources.filter(id => ALL_SOURCE_IDS.includes(id)) : [];
  return {
    topics: topics.length ? [...new Set(topics)] : ALL_TOPIC_IDS.slice(),
    sources: sources.length ? [...new Set(sources)] : ALL_SOURCE_IDS.slice(),
    range: DATE_RANGES.some(range => range.id === saved.range) ? saved.range : '7d'
  };
}

function feedCacheKey(filters) {
  return `onh_podcast_feed_v11_${filters.topics.slice().sort().join('-')}_${filters.sources.slice().sort().join('-')}_${filters.range}`;
}

function saveFeedCache(key, items) {
  const compactItems = items.map(item => ({ ...item, description: String(item.description || '').slice(0, 320) }));
  const value = JSON.stringify({ items: compactItems, savedAt: Date.now() });
  try {
    window.localStorage.setItem(key, value);
    return;
  } catch {
    // Podcast results are disposable cache data; keep current cards usable if storage is full.
  }
  try {
    const oldKeys = [];
    for (let index = 0; index < window.localStorage.length; index++) {
      const existing = window.localStorage.key(index);
      if (existing?.startsWith('onh_podcast_feed_') && existing !== key) oldKeys.push(existing);
    }
    oldKeys.forEach(existing => window.localStorage.removeItem(existing));
    window.localStorage.setItem(key, value);
  } catch {
    // The live feed remains in React state and can be fetched again next visit.
  }
}

function isEnglishContent(text) {
  const value = String(text || '');
  const letters = value.match(/\p{L}/gu) || [];
  if (!letters.length) return false;
  const nonLatinCount = letters.filter(letter => !/\p{Script=Latin}/u.test(letter)).length;
  if (nonLatinCount / letters.length > 0.12) return false;
  const englishClues = (value.match(/\b(the|and|is|are|was|were|with|for|from|this|that|what|when|where|how|why|you|your|have|has|will|can|about|into|their|they|we|our|of|to|in|on|at|by|as)\b/gi) || []).length;
  if (englishClues >= 3) return true;
  const foreignLanguageClues = [
    /\b(el|la|los|las|del|una|que|para|con|por|como|entrevista|episodio|sobre|pero)\b/gi,
    /\b(le|les|des|une|avec|pour|dans|est|sont|sur|mais|cette|entretien|episode)\b/gi,
    /\b(der|die|das|und|mit|für|von|ist|sind|wie|nicht|über|folge|gespräch)\b/gi,
    /\b(uma|uns|dos|das|com|para|por|como|não|mais|entrevista|episódio)\b/gi,
    /\b(il|lo|gli|della|delle|con|per|sono|come|non|intervista|episodio)\b/gi,
    /\b(hai|hain|kya|aur|ke|ki|ka|mein|nahi|se|par|liye|raha|rahi|ko|aap|yeh|woh)\b/gi
  ];
  return !foreignLanguageClues.some(pattern => (value.match(pattern) || []).length >= 3);
}
const podcastTerms = /\b(podcasts?|interviews?|in conversation|conversation with|talks with|q\s*&\s*a|fireside chat)\b/i;
function matchesTopic(text, topic) {
  const patterns = {
    ai: /\b(artificial intelligence|\bAI\b|machine learning|robotics|LLM|ChatGPT|Gemini|OpenAI|Anthropic|Claude|Mistral|DeepMind)\b/i,
    technology: /\b(technology|tech|startup|software|computing|digital|gadget)\b/i,
    'computer-science': /\b(computer science|programming|software engineering|coding|developer|computer systems)\b/i,
    science: /\b(science|scientist|research|physics|biology|chemistry|space|astronomy)\b/i,
    health: /\b(health|medical|medicine|doctor|patient|wellness|hospital|healthcare|clinical)\b/i,
    leaders: /\b(CEO|chief executive|founder|co-founder|chairman|president|Sam Altman|Dario Amodei|Arthur Mensch|Patrick Collison|John Collison|Brian Armstrong|Jack Dorsey|Vlad Tenev|David Velez|fintech)\b/i,
    'scientists-engineers': /\b(scientist|researcher|engineer|professor|physicist|biologist|chemist|astronomer|roboticist|research lab|research interview|Geoffrey Hinton|Fei-Fei Li|Yann LeCun|Andrew Ng)\b/i
  };
  return patterns[topic]?.test(String(text || '')) || false;
}
function sourceCategory(text) {
  const value = String(text || '');
  if (/\b(CEO|chief executive|founder|co-founder|chairman|president|Sam Altman|Dario Amodei|Arthur Mensch|Patrick Collison|John Collison|Brian Armstrong|Jack Dorsey|Vlad Tenev|David Velez|fintech)\b/i.test(value)) return 'CEOs & Founders';
  if (/\b(scientist|researcher|engineer|professor|physicist|biologist|chemist|astronomer|roboticist|research lab|research interview|Geoffrey Hinton|Fei-Fei Li|Yann LeCun|Andrew Ng)\b/i.test(value)) return 'Scientists & Engineers';
  if (/\b(health|medical|medicine|doctor|patient|wellness|hospital)\b/i.test(value)) return 'Health';
  if (/\b(computer science|programming|software engineering|coding|developer)\b/i.test(value)) return 'Computer Science';
  if (/\b(artificial intelligence|\bAI\b|machine learning|robotics|LLM|ChatGPT|Gemini|OpenAI|Anthropic|Claude|Mistral|DeepMind)\b/i.test(value)) return 'AI';
  if (/\b(science|scientist|research|physics|biology|space)\b/i.test(value)) return 'Science';
  return 'Technology';
}

function readFeed(filters) {
  const cached = readCache(feedCacheKey(filters), null);
  return Array.isArray(cached?.items) ? cached.items : [];
}

function mergePodcastItems(items, range) {
  let merged = items.filter(item => isEnglishContent(`${item.title} ${item.description || ''}`));
  const sinceMs = { '24h': 86400000, '7d': 604800000, '30d': 2592000000 }[range];
  if (sinceMs) merged = merged.filter(item => !item.publishedAt || Date.now() - Date.parse(item.publishedAt) <= sinceMs);
  const byUrl = new Map();
  for (const item of merged) {
    const key = item.url || item.id;
    if (!key) continue;
    const categories = [...new Set(item.categories?.length ? item.categories : [item.category].filter(Boolean))];
    const current = byUrl.get(key);
    if (current) current.categories = [...new Set([...current.categories, ...categories])];
    else byUrl.set(key, { ...item, categories });
  }
  return [...byUrl.values()].sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
}

function formatPublishedAt(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return 'Publication time unavailable';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function renderInlineSummary(text) {
  const parts = String(text || '').split(/(\*\*.+?\*\*|__.+?__|\*[^*]+\*|_[^_]+_|`[^`]+`)/g);
  return parts.filter(Boolean).map((part, index) => {
    if ((part.startsWith('**') && part.endsWith('**')) || (part.startsWith('__') && part.endsWith('__'))) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if ((part.startsWith('*') && part.endsWith('*')) || (part.startsWith('_') && part.endsWith('_'))) {
      return <em key={index}>{part.slice(1, -1)}</em>;
    }
    if (part.startsWith('`') && part.endsWith('`')) return <code key={index}>{part.slice(1, -1)}</code>;
    return <span key={index}>{part}</span>;
  });
}

function PodcastSummaryText({ text, mode }) {
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [text, mode]);
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const blocks = [];
  let sectionNumber = 0;
  for (let index = 0; index < lines.length;) {
    const line = lines[index].trim();
    if (!line) { index++; continue; }
    if (/^(?:-{3,}|_{3,}|\*{3,})$/.test(line)) {
      blocks.push({ type: 'hr' });
      index++;
      continue;
    }
    const heading = line.match(/^#{1,4}\s+(.+)$/) || line.match(/^\*\*(.+?)\*\*:?$/);
    if (heading) {
      blocks.push({ type: 'heading', text: heading[1].replace(/\*\*/g, '') });
      index++;
      continue;
    }
    const question = line.match(/^(?:\d+[.)]\s*)?Question:\s*(.+)$/i);
    if (question) {
      const answerLine = lines[index + 1]?.trim().match(/^Answer:\s*(.*)$/i);
      blocks.push({ type: 'qa', question: question[1], answer: answerLine?.[1] || 'Answer not provided.' });
      index += answerLine ? 2 : 1;
      continue;
    }
    const sectionHeading = line.match(/^\d+[.)]\s+(.+)$/);
    const nextContent = lines.slice(index + 1).find(value => value.trim());
    if (sectionHeading && nextContent && /^[-*•]\s+/.test(nextContent.trim())) {
      sectionNumber++;
      blocks.push({ type: 'numbered-heading', number: sectionNumber, text: sectionHeading[1] });
      index++;
      continue;
    }
    const bullet = line.match(/^([-*•]|\d+[.)])\s+(.+)$/);
    if (bullet) {
      const ordered = /^\d/.test(bullet[1]);
      const items = [];
      while (index < lines.length) {
        const match = lines[index].trim().match(/^([-*•]|\d+[.)])\s+(.+)$/);
        if (!match || /^\d/.test(match[1]) !== ordered) break;
        items.push(match[2]);
        index++;
      }
      blocks.push({ type: ordered ? 'ol' : 'ul', items });
      continue;
    }
    const paragraph = [line];
    index++;
    while (index < lines.length && lines[index].trim() && !/^#{1,4}\s+/.test(lines[index].trim()) && !/^([-*•]|\d+[.)])\s+/.test(lines[index].trim())) {
      paragraph.push(lines[index].trim());
      index++;
    }
    blocks.push({ type: 'p', text: paragraph.join(' ') });
  }
  const qaPageSize = 12;
  const qaBlocks = mode === 'qa' ? blocks.filter(block => block.type === 'qa') : [];
  const pageCount = Math.ceil(qaBlocks.length / qaPageSize);
  const visibleBlocks = pageCount > 1
    ? qaBlocks.slice((page - 1) * qaPageSize, page * qaPageSize)
    : blocks;
  return <div className="podcast-summary-copy">{visibleBlocks.map((block, index) => {
    if (block.type === 'heading') return <h3 key={index}>{renderInlineSummary(block.text)}</h3>;
    if (block.type === 'numbered-heading') return <h3 className="podcast-summary-numbered-heading" key={index}><span>{block.number}.</span>{renderInlineSummary(block.text)}</h3>;
    if (block.type === 'hr') return <hr key={index} />;
    if (block.type === 'qa') return <section className="podcast-summary-qa-item" key={index}>
      <p className="podcast-qa-line"><span className="podcast-qa-label" aria-label="Question">Q</span><span>{renderInlineSummary(block.question)}</span></p>
      <p className="podcast-qa-line"><span className="podcast-qa-label" aria-label="Answer">A</span><span>{renderInlineSummary(block.answer)}</span></p>
    </section>;
    if (block.type === 'ul' || block.type === 'ol') {
      const List = block.type;
      return <List key={index}>{block.items.map((item, itemIndex) => <li key={itemIndex}>{renderInlineSummary(item)}</li>)}</List>;
    }
    return <p key={index}>{renderInlineSummary(block.text)}</p>;
  })}
    {pageCount > 1 && <nav className="podcast-qa-pagination" aria-label="Questions and answers pages">
      <button className="btn pagination-button" type="button" disabled={page <= 1} onClick={() => setPage(current => Math.max(1, current - 1))}>Previous</button>
      <span aria-live="polite">Page {page} of {pageCount} · Questions {(page - 1) * qaPageSize + 1}–{Math.min(page * qaPageSize, qaBlocks.length)} of {qaBlocks.length}</span>
      <button className="btn pagination-button" type="button" disabled={page >= pageCount} onClick={() => setPage(current => Math.min(pageCount, current + 1))}>Next</button>
    </nav>}
  </div>;
}

export default function PodcastsPage({ hidden = false, authUser = null }) {
  const [filters, setFilters] = useState(readPodcastFilters);
  const [draftTopics, setDraftTopics] = useState(filters.topics);
  const [draftSources, setDraftSources] = useState(filters.sources);
  const [draftRange, setDraftRange] = useState(filters.range);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [activeTopicId, setActiveTopicId] = useState('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchDraft, setSearchDraft] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [items, setItems] = useState(() => readFeed(filters));
  const [loading, setLoading] = useState(false);
  const [loadingMessage, setLoadingMessage] = useState('');
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [activeMode, setActiveMode] = useState('');
  const [dictionaryLookup, setDictionaryLookup] = useState(null);
  const [dictionarySources, setDictionarySources] = useState([DEFAULT_DICTIONARY_SOURCE]);
  const [dictionaryMenuOpen, setDictionaryMenuOpen] = useState(false);
  const [dictionaryMenuClosing, setDictionaryMenuClosing] = useState(false);
  const [dictionaryMenuPosition, setDictionaryMenuPosition] = useState(null);
  const [dictionaryPrefsLoadedForUser, setDictionaryPrefsLoadedForUser] = useState('');
  // Summary results live only in React state, so they survive section/tab switches
  // during this app session and clear when the app is closed.
  const [summaries, setSummaries] = useState({});
  const feedRequest = useRef(0);
  const summaryRequestId = useRef(0);
  const activeSummaryRequest = useRef(null);
  const dictionaryTimer = useRef(null);
  const dictionaryRequest = useRef(0);
  const dictionaryCache = useRef(new Map());
  const dictionaryTouchPoint = useRef(null);
  const dictionaryLastOpenedAt = useRef(0);
  const dictionaryPointerSelection = useRef(null);
  const dictionaryPointerSelectionChanged = useRef(false);
  const dictionaryMenuButtonRef = useRef(null);
  const dictionaryPopoverRef = useRef(null);
  const dictionaryMenuRef = useRef(null);
  const dictionaryMenuCloseTimer = useRef(0);
  const searchInputRef = useRef(null);
  const sourceService = useRef(null);
  sourceService.current ||= createNewsService({ cache: storage, getRange: () => '168' });

  useEffect(() => () => {
    window.clearTimeout(dictionaryTimer.current);
    window.clearTimeout(dictionaryMenuCloseTimer.current);
    dictionaryRequest.current += 1;
  }, []);

  useEffect(() => {
    const userId = authUser?.id;
    if (!userId) {
      setDictionaryPrefsLoadedForUser('');
      setDictionarySources([DEFAULT_DICTIONARY_SOURCE]);
      return;
    }
    let stored = null;
    try { stored = JSON.parse(window.localStorage.getItem(READER_PREFS_STORAGE_KEY) || 'null'); } catch { stored = null; }
    if (stored?.userId === userId && Array.isArray(stored.dictionarySources)) {
      const valid = stored.dictionarySources.filter(id => DICTIONARY_SOURCES.some(source => source.id === id));
      setDictionarySources(valid.length ? valid : [DEFAULT_DICTIONARY_SOURCE]);
    } else setDictionarySources([DEFAULT_DICTIONARY_SOURCE]);
    setDictionaryPrefsLoadedForUser(userId);
  }, [authUser?.id]);

  useEffect(() => {
    const userId = authUser?.id;
    if (!userId || dictionaryPrefsLoadedForUser !== userId) return;
    try {
      let stored = null;
      try { stored = JSON.parse(window.localStorage.getItem(READER_PREFS_STORAGE_KEY) || 'null'); } catch { stored = null; }
      const base = stored?.userId === userId ? stored : {
        userId, pdfTone: 'original', readerTextTone: 'original', pdfZoom: 1, readerTextZoom: 1, pdfScroll: false
      };
      window.localStorage.setItem(READER_PREFS_STORAGE_KEY, JSON.stringify({ ...base, userId, dictionarySources }));
      window.dispatchEvent(new CustomEvent(READER_DICTIONARY_SOURCES_EVENT, { detail: { userId, dictionarySources } }));
    } catch { /* Dictionary preferences remain available for this session. */ }
  }, [authUser?.id, dictionaryPrefsLoadedForUser, dictionarySources]);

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

  useEffect(() => {
    if (!dictionaryLookup) return undefined;
    const dismiss = event => {
      if (event.type === 'keydown' && event.key === 'Escape') {
        closePodcastDictionary();
        return;
      }
      if (event.type === 'pointerdown') {
        if (dictionaryPopoverRef.current?.contains(event.target) || dictionaryMenuRef.current?.contains(event.target)) {
          if (dictionaryMenuOpen && !dictionaryMenuClosing && !dictionaryMenuRef.current?.contains(event.target) && !event.target.closest?.('.reader-dictionary-source-menu')) closeDictionaryMenu();
          dictionaryPointerSelection.current = null;
          return;
        }
        dictionaryPointerSelection.current = window.getSelection?.()?.toString().trim() || '';
        dictionaryPointerSelectionChanged.current = false;
        return;
      }
      if (event.type === 'pointerup') {
        if (dictionaryPointerSelection.current === null) return;
        const currentSelection = window.getSelection?.()?.toString().trim() || '';
        const selectionChanged = dictionaryPointerSelectionChanged.current || currentSelection !== dictionaryPointerSelection.current;
        dictionaryPointerSelection.current = null;
        dictionaryPointerSelectionChanged.current = false;
        if (selectionChanged && currentSelection) return;
        closePodcastDictionary();
        return;
      }
      if (event.type === 'pointercancel') {
        const startedInside = dictionaryPointerSelection.current === null;
        dictionaryPointerSelection.current = null;
        if (!startedInside && window.getSelection?.()?.toString().trim()) return;
        if (!startedInside) closePodcastDictionary();
        return;
      }
      if (event.type === 'scroll' && dictionaryPointerSelection.current !== null && dictionaryPointerSelectionChanged.current) return;
      if (event.type === 'scroll' && (dictionaryPopoverRef.current?.contains(event.target) || dictionaryMenuRef.current?.contains(event.target))) return;
      if (event.type === 'scroll' || event.type === 'resize') closePodcastDictionary();
    };
    const selectionChanged = () => {
      if (dictionaryPointerSelection.current !== null) dictionaryPointerSelectionChanged.current = true;
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('pointerup', dismiss);
    document.addEventListener('pointercancel', dismiss);
    document.addEventListener('keydown', dismiss);
    document.addEventListener('scroll', dismiss, true);
    document.addEventListener('selectionchange', selectionChanged);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('pointerup', dismiss);
      document.removeEventListener('pointercancel', dismiss);
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('scroll', dismiss, true);
      document.removeEventListener('selectionchange', selectionChanged);
      window.removeEventListener('resize', dismiss);
    };
  }, [dictionaryLookup, dictionaryMenuOpen, dictionaryMenuClosing]);

  useEffect(() => {
    if (!hidden) return;
    dictionaryRequest.current += 1;
    window.clearTimeout(dictionaryMenuCloseTimer.current);
    setDictionaryMenuOpen(false);
    setDictionaryMenuClosing(false);
    setDictionaryLookup(null);
  }, [hidden]);

  function wordAtPoint(x, y) {
    const range = document.caretRangeFromPoint?.(x, y);
    const position = document.caretPositionFromPoint?.(x, y);
    let node = range?.startContainer || position?.offsetNode;
    let offset = range?.startOffset ?? position?.offset ?? 0;
    let guard = 0;
    while (node && node.nodeType === Node.ELEMENT_NODE && guard < 12) {
      node = node.childNodes[Math.min(offset, node.childNodes.length - 1)] || null;
      offset = 0;
      guard += 1;
    }
    if (!node || node.nodeType !== Node.TEXT_NODE) return null;
    const text = node.textContent || '';
    if (offset === text.length) offset -= 1;
    const isWord = character => /[\p{L}\p{M}\p{N}'’-]/u.test(character || '');
    if (!isWord(text[offset]) && !isWord(text[offset - 1])) return null;
    if (!isWord(text[offset])) offset -= 1;
    let start = offset;
    let end = offset + 1;
    while (start > 0 && isWord(text[start - 1])) start -= 1;
    while (end < text.length && isWord(text[end])) end += 1;
    const word = text.slice(start, end).replace(/^['’\-]+|['’\-]+$/g, '');
    if (!word || !/[\p{L}]/u.test(word)) return null;
    const wordRange = document.createRange();
    wordRange.setStart(node, start);
    wordRange.setEnd(node, end);
    return { word, rect: wordRange.getBoundingClientRect() };
  }

  async function lookupWord(word, anchorRect, requestedSources = dictionarySources, options = {}) {
    const lookupWord = String(word || '').trim().replace(/^['’\-]+|['’\-]+$/g, '');
    if (!lookupWord || lookupWord.length > 60 || !anchorRect) return;
    if (!options.keepMenu) {
      setDictionaryMenuOpen(false);
      setDictionaryMenuClosing(false);
    }
    dictionaryLastOpenedAt.current = Date.now();
    const requestId = ++dictionaryRequest.current;
    const sourceById = new Map(DICTIONARY_SOURCES.map(source => [source.id, source]));
    const sources = requestedSources.map(id => sourceById.get(id)).filter(Boolean);
    const selectedSources = sources.length ? sources : [DICTIONARY_SOURCES[0]];
    const gap = 10;
    const edge = 12;
    const desiredHeight = Math.min(300, window.innerHeight * 0.42);
    const bottomNavTop = document.querySelector('.bottom-navigation-shell')?.getBoundingClientRect().top ?? window.innerHeight;
    const safeBottom = Math.max(edge, bottomNavTop - edge);
    const spaceAbove = Math.max(0, anchorRect.top - edge - gap);
    const spaceBelow = Math.max(0, safeBottom - anchorRect.bottom - gap);
    const placeBelow = spaceBelow >= desiredHeight || spaceBelow >= spaceAbove;
    const availableSpace = placeBelow ? spaceBelow : spaceAbove;
    const maxHeight = Math.min(desiredHeight, availableSpace);
    const top = placeBelow ? anchorRect.bottom + gap : anchorRect.top - gap - maxHeight;
    const wordKey = lookupWord.toLocaleLowerCase();
    const results = selectedSources.map(source => {
      const cached = dictionaryCache.current.get(`${source.id}:${wordKey}`);
      return { sourceId: source.id, label: source.label, loading: !cached, error: '', ...(cached || {}) };
    });
    setDictionaryLookup({ word: lookupWord, anchorRect, results, position: { top, maxHeight } });
    const pending = selectedSources.filter(source => !dictionaryCache.current.has(`${source.id}:${wordKey}`));
    if (!pending.length) return;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 8000);
    const settle = (source, patch) => {
      if (requestId !== dictionaryRequest.current) return;
      setDictionaryLookup(current => current?.results
        ? { ...current, results: current.results.map(result => result.sourceId === source.id ? { ...result, ...patch } : result) }
        : current);
    };
    await Promise.allSettled(pending.map(async source => {
      try {
        const value = await source.lookup(lookupWord, controller.signal);
        if (!value) { settle(source, { loading: false, error: `No definition found in ${source.label}.` }); return; }
        const result = { ...value, sourceId: source.id };
        dictionaryCache.current.set(`${source.id}:${wordKey}`, result);
        settle(source, { ...result, loading: false, error: '' });
      } catch {
        settle(source, { loading: false, error: controller.signal.aborted ? `${source.label} took too long to respond.` : `Couldn’t reach ${source.label}.` });
      }
    }));
    window.clearTimeout(timeoutId);
  }

  async function openDictionaryAt(x, y, selectedText = '') {
    const selection = window.getSelection?.();
    const selectedRange = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const text = String(selectedText || '').trim();
    const target = text
      ? { word: text, rect: selectedRange?.getBoundingClientRect?.() || { top: y, bottom: y, left: x, right: x, width: 1, height: 1 } }
      : wordAtPoint(x, y);
    if (target) {
      selection?.removeAllRanges();
      return lookupWord(target.word, target.rect);
    }
  }

  function closeDictionaryMenu() {
    window.clearTimeout(dictionaryMenuCloseTimer.current);
    setDictionaryMenuClosing(true);
    dictionaryMenuCloseTimer.current = window.setTimeout(() => {
      setDictionaryMenuOpen(false);
      setDictionaryMenuClosing(false);
    }, 180);
  }

  function openDictionaryMenu() {
    const button = dictionaryMenuButtonRef.current;
    const popover = dictionaryPopoverRef.current;
    if (!button || !popover) return;
    const buttonRect = button.getBoundingClientRect();
    const popoverRect = popover.getBoundingClientRect();
    const gap = 6;
    const edge = 10;
    const width = popoverRect.width;
    const desiredHeight = DICTIONARY_SOURCES.length * 42 + DICTIONARY_GROUPS.length * 30 + 12;
    const bottomNavTop = document.querySelector('.bottom-navigation-shell')?.getBoundingClientRect().top ?? window.innerHeight;
    const spaceBelow = Math.max(0, Math.min(window.innerHeight, bottomNavTop) - buttonRect.bottom - gap - edge);
    const spaceAbove = Math.max(0, buttonRect.top - gap - edge);
    const placeBelow = spaceBelow >= desiredHeight || spaceBelow >= spaceAbove;
    const availableSpace = placeBelow ? spaceBelow : spaceAbove;
    const maxHeight = Math.max(48, Math.min(desiredHeight, availableSpace));
    const top = placeBelow ? buttonRect.bottom + gap : Math.max(edge, buttonRect.top - gap - maxHeight);
    const left = Math.max(edge, Math.min(popoverRect.left, window.innerWidth - edge - width));
    window.clearTimeout(dictionaryMenuCloseTimer.current);
    setDictionaryMenuClosing(false);
    // Match Books: dismiss native text-selection handles before drawing the picker.
    window.getSelection()?.removeAllRanges();
    setDictionaryMenuPosition({ top, left, width, maxHeight });
    setDictionaryMenuOpen(true);
  }

  function toggleDictionaryMenu() {
    if (dictionaryMenuOpen && !dictionaryMenuClosing) closeDictionaryMenu();
    else openDictionaryMenu();
  }

  function closePodcastDictionary() {
    dictionaryRequest.current += 1;
    window.getSelection()?.removeAllRanges();
    if (dictionaryMenuOpen && !dictionaryMenuClosing) {
      closeDictionaryMenu();
      window.setTimeout(() => setDictionaryLookup(null), 180);
      return;
    }
    setDictionaryMenuOpen(false);
    setDictionaryLookup(null);
  }

  function toggleDictionarySource(sourceId) {
    if (!DICTIONARY_SOURCES.some(source => source.id === sourceId)) return;
    let next;
    if (dictionarySources.includes(sourceId)) {
      if (dictionarySources.length === 1) return;
      next = dictionarySources.filter(id => id !== sourceId);
    } else next = [...dictionarySources, sourceId];
    if (!next.length) return;
    setDictionarySources(next);
    if (dictionaryLookup?.word && dictionaryLookup.anchorRect) lookupWord(dictionaryLookup.word, dictionaryLookup.anchorRect, next, { keepMenu: true });
  }

  function beginDictionaryLongPress(x, y) {
    window.clearTimeout(dictionaryTimer.current);
    dictionaryTouchPoint.current = { x, y };
    dictionaryTimer.current = window.setTimeout(() => {
      dictionaryTimer.current = null;
      openDictionaryAt(x, y);
    }, 600);
  }

  function clearDictionaryLongPress() {
    window.clearTimeout(dictionaryTimer.current);
    dictionaryTimer.current = null;
    dictionaryTouchPoint.current = null;
  }

  function handlePodcastTouchStart(event) {
    if (event.touches.length !== 1) return clearDictionaryLongPress();
    const touch = event.touches[0];
    beginDictionaryLongPress(touch.clientX, touch.clientY);
  }

  function handlePodcastTouchMove(event) {
    const start = dictionaryTouchPoint.current;
    const touch = event.touches[0];
    if (start && touch && (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10)) clearDictionaryLongPress();
  }

  function handlePodcastTouchEnd(event) {
    clearDictionaryLongPress();
    const selection = window.getSelection?.()?.toString().trim();
    const touch = event.changedTouches?.[0];
    if (selection && touch) openDictionaryAt(touch.clientX, touch.clientY, selection);
  }

  function handlePodcastMouseUp(event) {
    const selection = window.getSelection?.()?.toString().trim();
    if (selection) openDictionaryAt(event.clientX, event.clientY, selection);
  }

  function handlePodcastContextMenu(event) {
    event.preventDefault();
    clearDictionaryLongPress();
    if (Date.now() - dictionaryLastOpenedAt.current > 800) openDictionaryAt(event.clientX, event.clientY);
  }

  const loadFeed = useCallback(async (refresh = false, requestedFilters = filters) => {
    const requestId = ++feedRequest.current;
    const cached = readCache(feedCacheKey(requestedFilters), null);
    if (!refresh && cached?.items && Date.now() - cached.savedAt < 30 * 60 * 1000) {
      if (requestId !== feedRequest.current) return;
      setItems(cached.items);
      setError('');
      setLoading(false);
      setLoadingMessage('');
      return;
    }
    setItems(Array.isArray(cached?.items) ? cached.items : []);
    setLoading(true);
    setError('');
    const selected = requestedFilters.sources || ALL_SOURCE_IDS;
    const includeYouTube = selected.includes('youtube');
    const publisherSources = PODCAST_SOURCES.filter(source => selected.includes(source.id));
    const totalSources = publisherSources.length + (includeYouTube ? 1 : 0);
    const publisherItems = [];
    const completedPublisherIds = new Set();
    let youtubeItems = [];
    let youtubeError = null;
    let youtubeSucceeded = false;
    let completedSources = 0;
    setLoadingMessage(`Updating podcasts… 0/${totalSources} sources checked`);
    const getVisibleItems = () => {
      const retainedCache = (cached?.items || []).filter(item => {
        if (item.provider === 'publisher' && completedPublisherIds.has(item.sourceId)) return false;
        if (item.provider !== 'publisher' && youtubeSucceeded) return false;
        return true;
      });
      return mergePodcastItems([...youtubeItems, ...publisherItems, ...retainedCache], requestedFilters.range);
    };
    const publishProgress = () => {
      if (requestId !== feedRequest.current) return;
      setItems(getVisibleItems());
      setLoadingMessage(`Updating podcasts… ${completedSources}/${totalSources} sources checked`);
    };
    const completeSource = () => {
      completedSources += 1;
      publishProgress();
    };
    const youtubeTask = includeYouTube ? (async () => {
      try {
        const params = new URLSearchParams({ topics: requestedFilters.topics.join(','), range: requestedFilters.range });
        if (refresh) params.set('refresh', String(Date.now()));
        const response = await fetch(apiUrl(`/api/podcasts?${params}`), { cache: refresh ? 'no-store' : 'default' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Could not load YouTube podcasts.');
        youtubeItems = data.items || [];
        youtubeSucceeded = true;
      } catch (error) {
        youtubeError = error;
      } finally {
        completeSource();
      }
    })() : Promise.resolve();
    let nextSource = 0;
    const workers = Array.from({ length: Math.min(5, publisherSources.length) }, async () => {
      while (nextSource < publisherSources.length) {
        const source = publisherSources[nextSource++];
        try {
          // Read the publisher's own feed and keep entries whose title or feed section
          // identifies them as a podcast, interview, or conversation.
          const result = await sourceService.current.loadSource(source, false);
          const articles = (result.items || []).filter(article => {
            const text = `${article.title} ${article.summary} ${(article.rssCats || []).join(' ')}`;
            const sectionText = `${article.title} ${(article.rssCats || []).join(' ')}`;
            return podcastTerms.test(sectionText)
              && isEnglishContent(`${article.title} ${article.summary}`)
              && requestedFilters.topics.some(topic => matchesTopic(text, topic));
          });
          completedPublisherIds.add(source.id);
          for (const article of articles) {
            const text = `${article.title} ${article.summary} ${(article.rssCats || []).join(' ')}`;
            const matchedTopics = requestedFilters.topics.filter(topic => matchesTopic(text, topic));
            const categories = matchedTopics.map(topic => TOPICS.find(value => value.id === topic)?.name).filter(Boolean);
            publisherItems.push({
              id: `source:${source.id}:${article.link}`, provider: 'publisher', sourceId: source.id,
              title: article.title, channel: source.name, description: article.summary || '',
              publishedAt: article.date ? new Date(article.date).toISOString() : '', thumbnail: article.img || '',
              category: categories[0] || sourceCategory(text), categories, url: article.link
            });
          }
        } catch (sourceError) {
          console.warn(`Podcast feed unavailable for ${source.name}:`, sourceError?.message || 'feed request failed');
        }
        completeSource();
      }
    });
    try {
      await Promise.all([youtubeTask, ...workers]);
      if (requestId !== feedRequest.current) return;
      const merged = getVisibleItems();
      setItems(merged);
      const publisherFallbackCount = merged.filter(item => item.provider === 'publisher').length;
      setError(youtubeError
        ? publisherFallbackCount
          ? 'YouTube is unavailable; showing matching podcast and interview items from your selected publishers.'
          : `${youtubeError.message} No matching podcast or interview items were found from the selected publishers for this topic and date range.`
        : '');
      saveFeedCache(feedCacheKey(requestedFilters), merged);
    } catch (loadError) {
      if (requestId !== feedRequest.current) return;
      setError(loadError.message || 'Could not load podcasts and interviews.');
    } finally {
      if (requestId === feedRequest.current) {
        setLoading(false);
        setLoadingMessage('');
      }
    }
  }, [filters]);

  useEffect(() => {
    try { window.localStorage.setItem(FILTERS_KEY, JSON.stringify({ ...filters, version: FILTERS_VERSION })); } catch { /* Keep filters available for this session. */ }
  }, [filters]);

  useEffect(() => {
    if (!hidden && !selectedId) loadFeed();
  }, [hidden, selectedId, filters, loadFeed]);

  useEffect(() => {
    if (!filtersOpen) return undefined;
    const closeOnEscape = event => { if (event.key === 'Escape') setFiltersOpen(false); };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [filtersOpen]);

  useEffect(() => {
    if (searchOpen && !selectedId) searchInputRef.current?.focus();
  }, [searchOpen, selectedId]);

  function openFilters() {
    setDraftTopics(filters.topics.slice());
    setDraftSources(filters.sources.slice());
    setDraftRange(filters.range);
    setFiltersOpen(true);
  }

  function applyFilters() {
    if (!draftTopics.length || !draftSources.length) return;
    setFilters({ topics: draftTopics.slice(), sources: draftSources.slice(), range: draftRange });
    setActiveTopicId('all');
    setPage(1);
    setFiltersOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function requestSummary(item, mode) {
    const key = `${item.id}:${mode}`;
    if (summaries[key]?.text) return;
    if (activeSummaryRequest.current?.key === key) return;
    const controller = new AbortController();
    const requestId = ++summaryRequestId.current;
    activeSummaryRequest.current = { key, controller, requestId };
    const timeout = window.setTimeout(() => controller.abort(), 295000);
    setSummaries(current => ({ ...current, [key]: { loading: true } }));
    try {
      const response = await fetch(apiUrl('/api/podcast-summary'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(item.provider === 'publisher'
            ? { sourceId: item.sourceId, url: item.url, description: item.description }
            : { videoId: item.id }),
          title: item.title, mode, geminiApiKey: getUserGeminiKey()
        }),
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.summary) throw new Error(data.error || 'Could not generate the summary.');
      if (activeSummaryRequest.current?.requestId !== requestId) return;
      activeSummaryRequest.current = null;
      setSummaries(current => ({ ...current, [key]: { text: data.summary } }));
    } catch (summaryError) {
      if (activeSummaryRequest.current?.requestId !== requestId) return;
      activeSummaryRequest.current = null;
      const message = controller.signal.aborted || summaryError.name === 'TimeoutError'
        ? 'Gemini is taking too long to analyze this video. Please retry.'
        : summaryError.message || 'Could not generate the summary.';
      setSummaries(current => ({ ...current, [key]: { error: message } }));
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function selectSummaryMode(item, mode) {
    const key = `${item.id}:${mode}`;
    const previous = activeSummaryRequest.current;
    if (previous && previous.key !== key) {
      activeSummaryRequest.current = null;
      previous.controller.abort();
      setSummaries(current => {
        if (!current[previous.key]?.loading) return current;
        const next = { ...current };
        delete next[previous.key];
        return next;
      });
    }
    setActiveMode(mode);
    requestSummary(item, mode);
  }

  const selectedPodcast = items.find(item => item.id === selectedId);
  const activeTopicName = activeTopicId === 'all' ? '' : TOPICS.find(topic => topic.id === activeTopicId)?.name;
  const filteredItems = items.filter(item => {
    const needle = query.trim().toLowerCase();
    const matchesTopic = !activeTopicName || (item.categories || [item.category]).includes(activeTopicName);
    return matchesTopic && (!needle || `${item.title} ${item.channel} ${item.description} ${item.category}`.toLowerCase().includes(needle));
  });
  const pageCount = Math.ceil(filteredItems.length / pageSize);
  const currentPage = Math.min(page, Math.max(1, pageCount));
  const firstPage = Math.max(1, Math.min(currentPage - Math.floor(PAGE_BUTTON_COUNT / 2), pageCount - PAGE_BUTTON_COUNT + 1));
  const lastPage = Math.min(pageCount, firstPage + PAGE_BUTTON_COUNT - 1);
  const pageItems = filteredItems.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  function changePage(nextPage) {
    setPage(nextPage);
    document.getElementById('podcastsTitle')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function openPodcast(item) {
    closePodcastDictionary();
    setSelectedId(item.id);
    setActiveMode('detailed');
    selectSummaryMode(item, 'detailed');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function backToPodcasts() {
    closePodcastDictionary();
    setSelectedId('');
    setActiveMode('');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  return <section className="podcasts-page ui" hidden={hidden} aria-labelledby={selectedPodcast ? 'podcastDetailTitle' : 'podcastsTitle'}>
    {!selectedPodcast && <header className="podcasts-header">
      <div><h1 id="podcastsTitle">Podcasts &amp; Interviews</h1><p>Long-form conversations from YouTube and your selected news publishers on AI, technology, computer science, science, and health.</p></div>
    </header>}
    {!selectedPodcast && <div className="podcast-topicbar">
      <nav className="podcast-topic-tabs" aria-label="Selected podcast topics">
        <button className={`research-subject${activeTopicId === 'all' ? ' is-active' : ''}`} type="button" aria-pressed={activeTopicId === 'all'} onClick={() => { setActiveTopicId('all'); setPage(1); }}>All</button>
        {TOPICS.filter(topic => filters.topics.includes(topic.id)).map(topic => <button className={`research-subject${activeTopicId === topic.id ? ' is-active' : ''}`} key={topic.id} type="button" aria-pressed={activeTopicId === topic.id} onClick={() => { setActiveTopicId(topic.id); setPage(1); }}>{topic.name}</button>)}
        <button className={`research-subject research-filter-pill podcast-filter-button${filtersOpen ? ' is-active' : ''}`} type="button" onClick={() => filtersOpen ? setFiltersOpen(false) : openFilters()} aria-label={filtersOpen ? 'Close podcast filters' : 'Open podcast filters'} aria-expanded={filtersOpen} title="Podcast filters">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10m-7 6h4" /></svg>
        </button>
      </nav>
    </div>}
    {selectedPodcast && <div className="podcast-detail-page" onTouchStart={handlePodcastTouchStart} onTouchMove={handlePodcastTouchMove} onTouchEnd={handlePodcastTouchEnd} onTouchCancel={clearDictionaryLongPress} onMouseUp={handlePodcastMouseUp} onContextMenu={handlePodcastContextMenu}>
      <div className="podcast-detail-topline">
      <button className="podcast-back-button" type="button" onClick={backToPodcasts} aria-label="Back to podcast list">← Back</button>
      </div>
      <div className="podcast-detail-heading">
        <div className="podcast-detail-title-row">
          <h1 id="podcastDetailTitle">{selectedPodcast.title}</h1>
          <span className="podcast-category">{selectedPodcast.category}</span>
        </div>
        <p>{selectedPodcast.channel} · Published {formatPublishedAt(selectedPodcast.publishedAt)}</p>
      </div>
      <section className="podcast-summary-panel" aria-labelledby="podcastSummaryTitle">
        <div className="podcast-summary-panel-heading">
          <div><h2 id="podcastSummaryTitle">Podcast summaries</h2></div>
          <a className="podcast-youtube-link" href={selectedPodcast.url} target="_blank" rel="noopener noreferrer">{selectedPodcast.provider === 'publisher' ? 'Open publisher page' : 'Watch on YouTube'}</a>
        </div>
        <div className="podcast-summary-tabs" role="tablist" aria-label="Summary type">
          {SUMMARY_TYPES.map(type => {
            const result = summaries[`${selectedPodcast.id}:${type.id}`];
            return <button
              className={`podcast-summary-tab${activeMode === type.id ? ' is-active' : ''}`}
              key={type.id}
              id={`podcast-tab-${type.id}`}
              type="button"
              role="tab"
              aria-selected={activeMode === type.id}
              aria-controls="podcastSummaryPanel"
              aria-label={result?.loading ? `${type.label}, generating` : undefined}
              onClick={() => selectSummaryMode(selectedPodcast, type.id)}
            >
              <span>{type.label}</span>
            </button>;
          })}
        </div>
        <div className={`podcast-summary-tabpanel${!activeMode || summaries[`${selectedPodcast.id}:${activeMode}`]?.loading || summaries[`${selectedPodcast.id}:${activeMode}`]?.error ? ' is-centered' : ''}`} id="podcastSummaryPanel" role="tabpanel" aria-labelledby={activeMode ? `podcast-tab-${activeMode}` : undefined}>
          {!activeMode && <div className="podcast-summary-state podcast-summary-prompt">Choose Short, Detailed, or Questions &amp; answers to begin.</div>}
          {activeMode && summaries[`${selectedPodcast.id}:${activeMode}`]?.loading && <div className="podcast-summary-state" role="status"><span className="podcast-spinner podcast-spinner-large" aria-hidden="true" /><span>{selectedPodcast.provider === 'publisher' ? 'Gemini is reading the publisher page and preparing your summary.' : 'Gemini is analyzing the video. Longer podcasts can take up to a minute.'}</span></div>}
          {activeMode && summaries[`${selectedPodcast.id}:${activeMode}`]?.error && <div className="podcast-summary-state podcasts-error" role="alert"><span>{summaries[`${selectedPodcast.id}:${activeMode}`].error}</span><button type="button" onClick={() => selectSummaryMode(selectedPodcast, activeMode)}>Retry</button></div>}
          {activeMode && summaries[`${selectedPodcast.id}:${activeMode}`]?.text && <PodcastSummaryText text={summaries[`${selectedPodcast.id}:${activeMode}`].text} mode={activeMode} />}
        </div>
      </section>
    </div>}
    {selectedPodcast && dictionaryLookup && createPortal(<aside className="reader-dictionary-popover" ref={dictionaryPopoverRef} role="dialog" aria-label={`Definition of ${dictionaryLookup.word}`} style={{ left: '50%', transform: 'translateX(-50%)', top: `${dictionaryLookup.position.top}px`, maxHeight: `${dictionaryLookup.position.maxHeight}px` }}>
      <header>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <h2>{dictionaryLookup.word}</h2>
          <button type="button" className="reader-dictionary-audio" title="Play pronunciation" aria-label={`Play pronunciation of ${dictionaryLookup.word}`} onClick={() => {
            const audioUrl = dictionaryLookup.results.find(result => result.audioUrl)?.audioUrl;
            if (audioUrl) new Audio(audioUrl).play().catch(error => console.error('Dictionary audio playback failed:', error));
          }}>🔊</button>
        </div>
        <button ref={dictionaryMenuButtonRef} type="button" className="reader-dictionary-source reader-dictionary-source-menu" aria-label="Choose dictionaries" title="Choose dictionaries" aria-haspopup="listbox" aria-expanded={dictionaryMenuOpen && !dictionaryMenuClosing} onClick={toggleDictionaryMenu} />
        <button type="button" className="reader-dictionary-close" aria-label="Close definition" onClick={closePodcastDictionary}>×</button>
      </header>
      <div className="reader-dictionary-results">
        {dictionaryLookup.results.map(result => <section className="reader-dictionary-block" key={result.sourceId}>
          {dictionaryLookup.results.length > 1 && <h3 className="reader-dictionary-block-source">{result.label}</h3>}
          {result.loading ? <p role="status">Looking up {result.label}...</p> : result.error ? <p className="reader-dictionary-block-error" role="status">{result.error}</p> : <>
            {result.phonetic && <span className="reader-dictionary-block-phonetic">{result.phonetic}</span>}
            {result.translations?.length > 0 && <dl className="reader-dictionary-translations">{result.translations.map(translation => <div key={translation.language}><dt>{translation.language}</dt><dd dir="auto">{translation.text}</dd></div>)}</dl>}
            {result.definitions?.length > 0 && <ol>{result.definitions.map((definition, index) => <li key={`${definition.partOfSpeech}-${index}`}><span>{definition.partOfSpeech}</span><p>{definition.definition}</p>{definition.example && <blockquote>&quot;{definition.example}&quot;</blockquote>}</li>)}</ol>}
          </>}
        </section>)}
      </div>
    </aside>, document.body)}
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
    {loading && loadingMessage && <p className="note info research-refresh-progress" role="status" aria-live="polite">{loadingMessage}</p>}
    {loading && !items.length && <div className="podcasts-state" role="status">Finding podcasts and interviews from selected sources…</div>}
    {error && <div className="podcasts-state podcasts-error" role="alert">{error}</div>}
    {!loading && !error && !items.length && <div className="podcasts-state">No matching podcasts found. Try refreshing later.</div>}
    {!loading && !error && items.length > 0 && query && filteredItems.length === 0 && <div className="podcasts-state">No podcasts match “{query}”.</div>}
    {!selectedPodcast && <div className="podcast-grid">
      {pageItems.map(item => <article className="podcast-card" key={item.id}>
        <button className="podcast-card-open" type="button" onClick={() => openPodcast(item)} aria-label={`Open podcast: ${item.title}`}>
          {item.thumbnail && <img className="podcast-thumbnail" src={item.thumbnail} alt="" loading="lazy" />}
          <span className="podcast-card-body">
            <span className="podcast-card-meta"><span className="podcast-category">{item.category} · {item.provider === 'publisher' ? item.channel : 'YouTube'}</span><span className="podcast-published">{formatPublishedAt(item.publishedAt)}</span></span>
            <strong>{item.title}</strong>
            <span className="podcast-channel">{item.channel}</span>
            {item.description && <span className="podcast-description">{item.description}</span>}
          </span>
        </button>
      </article>)}
    </div>}
    {!selectedPodcast && pageCount > 1 && <nav className="pagination podcast-pagination" aria-label="Podcast pages">
      <label className="pagination-size">
        <span>Podcasts per page</span>
        <span className="pagination-select-wrap">
          <select value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }} aria-label="Podcasts per page">
            {PAGE_SIZE_OPTIONS.map(size => <option key={size} value={size}>{size}</option>)}
          </select>
          <svg className="pagination-select-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
        </span>
      </label>
      <div className="pagination-controls">
        <button className="btn pagination-button pagination-prev" type="button" disabled={currentPage <= 1} onClick={() => changePage(currentPage - 1)} aria-label="Previous page">
          <span className="pagination-arrow" aria-hidden="true">‹</span>
          <span className="pagination-button-label pagination-desktop-label">Previous</span>
          <span className="pagination-button-label pagination-mobile-label">Prev</span>
        </button>
        {Array.from({ length: lastPage - firstPage + 1 }, (_, index) => firstPage + index).map(pageNumber => <button
          className={`btn pagination-button${pageNumber === currentPage ? ' active' : ''}`}
          type="button"
          key={pageNumber}
          aria-current={pageNumber === currentPage ? 'page' : undefined}
          aria-label={`Page ${pageNumber}`}
          onClick={() => changePage(pageNumber)}
        >{pageNumber}</button>)}
        <button className="btn pagination-button pagination-next" type="button" disabled={currentPage >= pageCount} onClick={() => changePage(currentPage + 1)} aria-label="Next page">
          <span className="pagination-button-label">Next</span>
          <span className="pagination-arrow" aria-hidden="true">›</span>
        </button>
      </div>
      <span className="pagination-status" aria-live="polite">Page {currentPage} of {pageCount}</span>
    </nav>}
    {!selectedPodcast && <form className={`research-search podcast-search${searchOpen ? ' is-open' : ''}`} role="search" onSubmit={event => {
      event.preventDefault();
      if (searchOpen) { setQuery(searchDraft.trim()); setPage(1); }
    }}>
      <input
        ref={searchInputRef}
        type="search"
        inputMode="search"
        value={searchDraft}
        onChange={event => { setSearchDraft(event.target.value); if (!event.target.value) { setQuery(''); setPage(1); } }}
        placeholder="Search podcasts..."
        aria-label="Search podcasts"
      />
      {searchOpen && <button className="research-close" type="button" aria-label="Close podcast search" title="Close search" onClick={() => { setSearchOpen(false); setSearchDraft(''); setQuery(''); setPage(1); }}>
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </button>}
      {searchOpen && <RefreshButton inline refreshing={loading} itemLabel="podcasts" onRefresh={() => loadFeed(true)} />}
      <button className="btn primary research-submit" type={searchOpen ? 'submit' : 'button'} aria-label={searchOpen ? 'Search podcasts' : 'Open podcast search'} aria-expanded={searchOpen} title="Search podcasts" onClick={() => { if (!searchOpen) setSearchOpen(true); }}>
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.4 15.4 4.1 4.1" /></svg>
      </button>
    </form>}
    {filtersOpen && createPortal(
      <div className="filter-dialog-layer">
        <button className="filter-dialog-backdrop" type="button" aria-label="Cancel and close filters" onClick={() => setFiltersOpen(false)} />
        <section className="filter-dialog ui" role="dialog" aria-modal="true" aria-labelledby="podcastFilterTitle">
          <header className="filter-dialog-header">
            <div><h2 id="podcastFilterTitle">Podcast filters</h2><p>Choose topics, source publishers, and when items were published.</p></div>
            <button className="filter-dialog-close" type="button" aria-label="Close filters" onClick={() => setFiltersOpen(false)}>×</button>
          </header>
          <div className="filter-dialog-fields">
            <MultiSelect
              id="ddPodcastTopics"
              label="Select Topics"
              items={TOPICS}
              selected={draftTopics}
              allText="Select All"
              allSelection={ALL_TOPIC_IDS}
              onChange={setDraftTopics}
            />
            <MultiSelect
              id="ddPodcastSources"
              label="Select Sources"
              items={SOURCE_OPTIONS}
              selected={draftSources}
              allText="Select All Sources"
              allSelection={ALL_SOURCE_IDS}
              onChange={setDraftSources}
            />
            <select value={draftRange} aria-label="Podcast date range" onChange={event => setDraftRange(event.target.value)}>
              {DATE_RANGES.map(range => <option key={range.id} value={range.id}>{range.label}</option>)}
            </select>
          </div>
          <div className="filter-dialog-actions">
            <button className="btn filter-clear" type="button" onClick={() => { setDraftTopics(ALL_TOPIC_IDS.slice()); setDraftSources(ALL_SOURCE_IDS.slice()); setDraftRange('7d'); }}>Clear filters</button>
            <button className="btn primary" type="button" disabled={!draftTopics.length || !draftSources.length} onClick={applyFilters}>Show podcasts</button>
          </div>
        </section>
      </div>,
      document.body
    )}
  </section>;
}
