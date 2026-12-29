// Shared Vercel/Netlify handler: fetches a news article and returns a short AI summary.
// Uses GEMINI_API_KEY first, then configured AI Gateway or Anthropic credentials as fallbacks.
// Optional: GEMINI_MODEL (default below), ALLOWED_ORIGIN (the deployed site origin).

// gemini-3.8-flash answers 429 "quota exceeded" on this key, so the lite model leads and the
// larger one is only tried when the lite model cannot answer.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.8-flash';
const CLAUDE_MODEL = 'claude-haiku-5-5';
const MAX_ARTICLE_CHARS = 9000; // shorter input = fewer tokens per minute used

import { withCors, allowedOrigin } from '../cors.mjs';

const json = (code, body) => new Response(JSON.stringify(body), {
  status: code,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});

function isSafeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(h)) return false;
  if (h.includes(':')) return false; // IPv6 literals
  return true;
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function extractText(html) {
  html = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, ' ');
  // Prefer an <article> block if the page has one
  const art = html.match(/<article[\s\S]*?<\/article>/i);
  const scope = art ? art[0] : html;
  const paras = [...scope.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
    .map(m => decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim())
    .filter(t => t.length > 40);
  return paras.join('\n\n').slice(0, MAX_ARTICLE_CHARS);
}

async function fetchArticle(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; NewsHubSummarizer/1.0)',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });
    if (!res.ok) return '';
    const type = res.headers.get('content-type') || '';
    if (!type.includes('html')) return '';
    return extractText(await res.text());
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBookDescription(workKey) {
  if (!/^\/works\/OL\d+W$/.test(workKey)) return '';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`https://openlibrary.org${workKey}.json`, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'OneNewsHub/1.0 (book overview)' }
    });
    if (!response.ok) return '';
    const work = await response.json();
    const value = work.description;
    return (typeof value === 'string' ? value : value?.value || '').replace(/\s+/g, ' ').slice(0, MAX_ARTICLE_CHARS);
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

function titleMatchScore(candidate, target) {
  const words = value => String(value || '').toLowerCase().normalize('NFKD')
    .replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(word => word.length > 2);
  const targetWords = [...new Set(words(target))];
  const candidateWords = new Set(words(candidate));
  if (!targetWords.length) return 0;
  return targetWords.filter(word => candidateWords.has(word)).length / targetWords.length;
}

async function fetchGoogleBookDescription(title, authorNames) {
  if (!title) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const url = new URL('https://www.googleapis.com/books/v1/volumes');
    url.searchParams.set('q', `intitle:${title}`);
    url.searchParams.set('maxResults', '5');
    url.searchParams.set('printType', 'books');
    url.searchParams.set('langRestrict', 'en');
    if (process.env.GOOGLE_BOOKS_API_KEY) url.searchParams.set('key', process.env.GOOGLE_BOOKS_API_KEY);
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'OneNewsHub/1.0 (book overview)' }
    });
    if (!response.ok) return null;
    const payload = await response.json();
    const targetAuthors = Array.isArray(authorNames) ? authorNames.join(' ') : '';
    const item = (payload.items || []).find(candidate => {
      const info = candidate.volumeInfo || {};
      if (titleMatchScore(info.title, title) < 0.6) return false;
      return !targetAuthors || !(info.authors || []).length || titleMatchScore(info.authors.join(' '), targetAuthors) > 0.25;
    });
    const description = item?.volumeInfo?.description;
    if (typeof description !== 'string' || description.trim().length < 40) return null;
    return {
      description: description.replace(/\s+/g, ' ').slice(0, MAX_ARTICLE_CHARS),
      url: item.volumeInfo.infoLink || `https://books.google.com/books?id=${encodeURIComponent(item.id || '')}`
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

class ProviderError extends Error {
  constructor(status, message, code = '', reason = '') {
    super(message);
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

async function postJson(url, headers, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new ProviderError(res.status, await res.text());
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function geminiProvider(name, base, headers) {
  return {
    name,
    async run(system, userMsg) {
      const models = [...new Set([GEMINI_MODEL, GEMINI_FALLBACK_MODEL].filter(Boolean))];
      for (let i = 0; i < models.length; i++) {
        const model = models[i];
        try {
          const out = await postJson(
            `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            headers,
            {
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: 'user', parts: [{ text: userMsg }] }],
              generationConfig: {
                maxOutputTokens: 1200,
                temperature: 0.3,
                thinkingConfig: { thinkingLevel: 'LOW' }
              }
            }
          );
          const candidate = out?.candidates?.[0];
          const parts = candidate?.content?.parts || [];
          const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join('\n').trim();
          if (text) return text;
          const reason = candidate?.finishReason || out?.promptFeedback?.blockReason || 'no text returned';
          throw new ProviderError(502, `Gemini returned no text (${reason})`, 'EMPTY_RESPONSE', reason);
        } catch (e) {
          const canFallback = i < models.length - 1 && (
            e.status === 429 || e.status === 503 || e.code === 'EMPTY_RESPONSE' || !e.status ||
            e.name === 'AbortError' || e.name === 'TimeoutError'
          );
          if (!canFallback) throw e;
          console.warn(`Gemini model ${model} failed (${e.status || e.code}); trying ${models[i + 1]}`);
        }
      }
      return '';
    }
  };
}

function claudeProvider(name, url, headers) {
  return {
    name,
    async run(system, userMsg) {
      const out = await postJson(url, { 'anthropic-version': '2023-06-01', ...headers }, {
        model: CLAUDE_MODEL, max_tokens: 500, system, messages: [{ role: 'user', content: userMsg }]
      });
      return (out.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    }
  };
}

// Order: the reader's own Gemini key first, then the deployment's Gemini key, then
// Netlify AI Gateway (Gemini, then Claude) as backups.
function buildProviders(userGeminiKey) {
  const env = process.env;
  const list = [];
  const trim = u => String(u).replace(/\/+$/, '');
  const base = trim(env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com');
  const userKey = String(userGeminiKey || '').trim();
  if (userKey) {
    list.push(geminiProvider('Gemini (your key)', base, { 'x-goog-api-key': userKey }));
  }
  if (env.GEMINI_API_KEY && env.GEMINI_API_KEY !== userKey) {
    list.push(geminiProvider('Gemini', base, { 'x-goog-api-key': env.GEMINI_API_KEY }));
  }
  if (env.NETLIFY_AI_GATEWAY_URL && env.NETLIFY_AI_GATEWAY_KEY) {
    const gw = trim(env.NETLIFY_AI_GATEWAY_URL);
    list.push(geminiProvider('AI Gateway Gemini', gw, { 'x-goog-api-key': env.NETLIFY_AI_GATEWAY_KEY }));
    list.push(claudeProvider('AI Gateway Claude', `${gw}/anthropic/v1/messages`,
      { authorization: `Bearer ${env.NETLIFY_AI_GATEWAY_KEY}` }));
  } else if (env.ANTHROPIC_API_KEY) {
    list.push(claudeProvider('Claude', `${trim(env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com')}/v1/messages`,
      { 'x-api-key': env.ANTHROPIC_API_KEY }));
  }
  return list;
}

export async function handleSummarize(req) {
  if (req.method === 'GET') return json(200, { ok: true, service: 'summary', diagnostics: 'provider-errors-v2' });
  if (req.method !== 'POST') return json(405, { error: 'Use POST.' });

  const allowed = process.env.ALLOWED_ORIGIN;
  if (allowed) {
    const origin = req.headers.get('origin') || '';
    let isSameOrigin = false;
    try { isSameOrigin = Boolean(origin) && new URL(origin).origin === new URL(req.url).origin; } catch {}
    if (!isSameOrigin && !allowedOrigin(origin, allowed)) return json(403, { error: 'Origin not allowed.' });
  }

  let data;
  try { data = JSON.parse((await req.text()) || '{}'); } catch { return json(400, { error: 'Bad request.' }); }

  const providers = buildProviders(data.geminiApiKey);
  if (!providers.length) {
    return json(503, { error: 'No AI provider key is configured. Add GEMINI_API_KEY to this Vercel project for the Production environment, then redeploy.' });
  }

  const isBook = data.kind === 'book';
  const url = String(data.url || '');
  const title = String(data.title || '').slice(0, 400);
  const snippet = String(data.snippet || '').slice(0, 1500);
  const book = data.book && typeof data.book === 'object' ? data.book : {};
  if (!isBook && !isSafeUrl(url)) return json(400, { error: 'Invalid article link.' });

  const [openLibraryDescription, googleBook] = isBook
    ? await Promise.all([
        fetchBookDescription(String(book.key || '')),
        fetchGoogleBookDescription(title, book.authors)
      ])
    : ['', null];
  const descriptionSources = [];
  if (openLibraryDescription) {
    descriptionSources.push({ label: 'Open Library description', url: /^\/works\/OL\d+W$/.test(String(book.key || '')) ? `https://openlibrary.org${book.key}` : url });
  }
  if (googleBook) descriptionSources.push({ label: 'Google Books description', url: googleBook.url });
  if (isBook && !descriptionSources.length && snippet && /^\/works\/OL\d+W$/.test(String(book.key || ''))) {
    descriptionSources.push({ label: 'Open Library catalog', url: `https://openlibrary.org${book.key}` });
  }
  const bookDescription = [
    openLibraryDescription && `Open Library description:\n${openLibraryDescription}`,
    googleBook?.description && `Google Books description:\n${googleBook.description}`,
    !openLibraryDescription && !googleBook?.description && snippet && `Catalog preview:\n${snippet}`
  ].filter(Boolean).join('\n\n');
  const fullText = isBook ? bookDescription : await fetchArticle(url);
  const haveFull = fullText.length > 600;
  const authors = Array.isArray(book.authors) ? book.authors.filter(value => typeof value === 'string').slice(0, 5).join(', ') : '';
  const subjects = Array.isArray(book.subjects) ? book.subjects.filter(value => typeof value === 'string').slice(0, 8).join(', ') : '';
  const year = Number.isFinite(Number(book.year)) ? String(book.year) : '';
  const readerInterest = String(book.readerInterest || '').slice(0, 100);
  if (isBook && bookDescription.trim().length < 40) {
    return json(422, { error: 'There is not enough book description available to prepare a useful overview.' });
  }
  const material = isBook
    ? `Book: ${title}\nAuthor(s): ${authors || 'Not listed'}\nPublication year: ${year || 'Not listed'}\nCatalog subjects: ${subjects || 'Not listed'}\nReader interest: ${readerInterest || 'psychology, human behavior, philosophy, AI, and technology'}\n\nAvailable online book descriptions:\n${bookDescription}`
    : haveFull ? fullText : [title, snippet].filter(Boolean).join('\n\n');
  if (!isBook && material.length < 40) return json(422, { error: 'Could not read this article.' });

  const system = isBook
    ? 'You help a reader decide whether a book is relevant to them. Write a distinct book overview in 4 concise bullet points: what it covers, its main ideas or themes, who may find it useful, and how it matches the reader interest supplied. Use only the supplied descriptions and metadata. These are catalog/publisher descriptions, not the full book text: do not claim this is a chapter-by-chapter or complete-text summary, and do not invent arguments, examples, conclusions, or plot details. If the descriptions do not support a confident relevance judgment, say so. Do not use outside information. Output only the bullets.'
    :
    'You summarize news articles for a busy reader. Write a clear, neutral summary of 4 to 6 short ' +
    'bullet points (each starting with "• "), covering who, what, when, where and why it matters. ' +
    'Use only facts present in the text provided. Do not add opinions or outside information. ' +
    'Reply in the same language as the article. Output only the bullets.';

  const userMsg = isBook
    ? material
    : `Headline: ${title}\n\n` +
      (haveFull ? 'Article text:\n' : 'Only a short snippet is available:\n') +
      material;
  const summaryBasis = isBook ? 'book-descriptions' : (haveFull ? 'full' : 'snippet');

  // Try each provider in turn. If one is rate limited (429) or failing, fall back to the next,
  // so a busy free-tier key doesn't stop summaries from working.
  let sawRateLimit = false;
  let lastFailure = null;
  for (const p of providers) {
    try {
      const text = await p.run(system, userMsg);
      if (text) return json(200, { summary: text, basis: summaryBasis, ...(isBook ? { sources: descriptionSources } : {}) });
      lastFailure = { provider: p.name, status: 0, code: 'EMPTY_RESPONSE', reason: 'no text returned' };
      console.error(p.name, 'returned an empty summary');
    } catch (e) {
      // A rejected saved key is a settings problem, not a quota problem — say so
      // instead of quietly spending the shared key's quota on the same request.
      // Gemini reports a bad key as HTTP 400 ("API key not valid"), not 401.
      if (p.name === 'Gemini (your key)' && ([401, 403].includes(e.status)
        || (e.status === 400 && /api key/i.test(String(e.message || ''))))) {
        return json(502, { error: 'The Gemini API key in Account settings was rejected. Update or remove it there.' });
      }
      if (e.status === 429) sawRateLimit = true;
      lastFailure = { provider: p.name, status: e.status || 0, code: e.code || '', reason: e.reason || '' };
      console.error(p.name, 'failed', e.status || '', String(e.message || e).slice(0, 300));
    }
  }
  let error = 'The summary service returned an error.';
  if (sawRateLimit) error = 'Too many summaries right now. Please try again in a minute.';
  else if (lastFailure?.code === 'EMPTY_RESPONSE') {
    error = `${lastFailure.provider} returned no summary text (${lastFailure.reason}). Try again or choose a different article.`;
  }
  else if (lastFailure?.provider === 'Gemini' && [401, 403].includes(lastFailure.status)) {
    error = 'Gemini rejected the API key. Check GEMINI_API_KEY in Vercel, enable it for Production, and confirm its restrictions allow the Gemini API.';
  } else if (lastFailure?.provider === 'Gemini' && lastFailure.status === 404) {
    error = 'Gemini could not find the configured model. Check GEMINI_MODEL in Vercel; the default is gemini-3.5-flash-lite.';
  } else if (lastFailure?.provider === 'Gemini' && lastFailure.status === 400) {
    error = 'Gemini rejected the request. Check the Vercel function logs for details.';
  } else if (lastFailure?.status) {
    error = `${lastFailure.provider} returned HTTP ${lastFailure.status}. Check the Vercel function logs for details.`;
  } else if (lastFailure) {
    error = `${lastFailure.provider} timed out or could not be reached. Try again, then check the Vercel function logs if it continues.`;
  }
  return json(sawRateLimit ? 429 : 502, {
    error
  });
}

// Vercel's Web Handler format also keeps this implementation usable by Netlify.
export default { fetch: withCors(handleSummarize) };
