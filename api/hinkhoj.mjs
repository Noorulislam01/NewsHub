// Shared Vercel/Netlify handler: English → Hindi dictionary lookup backed by HinKhoj.
// HinKhoj publishes no API and sends no CORS headers, so the browser cannot call it
// directly. This reads the public word page server-side and returns the Hindi meanings
// it lists, so the reader can show a proper English → Hindi entry.
//
// Optional: ALLOWED_ORIGIN (the deployed site origin), HINKHOJ_TIMEOUT_MS.

const WORD_PATTERN = /^[a-zA-Z][a-zA-Z' -]{0,58}$/;

import { withCors, allowedOrigin } from '../cors.mjs';

const json = (code, body) => new Response(JSON.stringify(body), {
  status: code,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' }
});

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

const stripTags = value => decodeEntities(String(value || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

// Each sense on the word page is marked up as:
//   <li class="ds-meaning-item"> … <span itemprop="itemListElement">किताब</span>
//   … <span class="ds-pos">Noun</span> …
function parseHinkhojMeanings(html) {
  const list = String(html || '').match(/<ul class="ds-meaning-list">([\s\S]*?)<\/ul>/i);
  if (!list) return [];
  const meanings = [];
  const seen = new Set();
  for (const item of list[1].matchAll(/<li class="ds-meaning-item">([\s\S]*?)<\/li>/gi)) {
    const block = item[1];
    const hindi = block.match(/<span itemprop="itemListElement">([\s\S]*?)<\/span>/i);
    if (!hindi) continue;
    const text = stripTags(hindi[1]);
    if (!text || seen.has(text)) continue;
    const part = block.match(/<span class="ds-pos">([\s\S]*?)<\/span>/i);
    seen.add(text);
    meanings.push({ hindi: text, partOfSpeech: part ? stripTags(part[1]) : '' });
  }
  return meanings;
}

async function fetchHinkhojWord(word) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.HINKHOJ_TIMEOUT_MS) || 8000);
  try {
    const url = `https://hinkhojdictionary.com/english-hindi/${encodeURIComponent(word.toLowerCase())}-meaning-in-hindi`;
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OneNewsHub/1.0)', Accept: 'text/html,application/xhtml+xml' }
    });
    if (!response.ok) return '';
    if (!(response.headers.get('content-type') || '').includes('html')) return '';
    return await response.text();
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

export async function handleHinkhoj(req) {
  if (req.method !== 'GET') return json(405, { error: 'Use GET.' });

  const allowed = process.env.ALLOWED_ORIGIN;
  if (allowed) {
    const origin = req.headers.get('origin') || '';
    if (origin && !allowedOrigin(origin, allowed)) return json(403, { error: 'Origin not allowed.' });
  }

  const word = new URL(req.url, 'http://localhost').searchParams.get('word')?.trim() || '';
  if (!WORD_PATTERN.test(word)) return json(400, { error: 'Invalid word.' });

  const html = await fetchHinkhojWord(word);
  if (!html) return json(200, { word, meanings: [] });

  return json(200, { word, meanings: parseHinkhojMeanings(html) });
}

// Vercel's Web Handler format also keeps this implementation usable by Netlify.
export default { fetch: withCors(handleHinkhoj) };
