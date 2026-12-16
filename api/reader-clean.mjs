// Vercel/Netlify handler: takes raw OCR-extracted page text and asks Gemini to
// repair its irregularities (stray commas, broken spacing, hyphenated wraps) and
// rebuild the page layout (headings, subheadings, page numbers, paragraphs) with
// lightweight line prefixes so the reader can render each block with its own style.

const MAX_TEXT_CHARS = 14000;
const CLEAN_SYSTEM_PROMPT = [
  'You clean up raw OCR text extracted from a scanned book page and rebuild its layout.',
  'First fix OCR errors: broken or merged words, spacing, punctuation (especially stray, missing or misplaced commas), capitalization, and hyphenated line breaks.',
  'Then mark the page structure using ONLY these line prefixes: start a main heading, chapter title or section title with "# "; start a subheading with "## "; start a running header, footer or page-number line with "> "; write ordinary body text with no prefix.',
  'Separate every block with a blank line and keep paragraphs together on one line.',
  'Preserve the original wording, meaning, language and reading order exactly.',
  'Do not add, remove, summarize, translate or reorder content, and do not use any other Markdown, notes, commentary, titles or explanations.',
  'Return only the corrected page text.'
].join(' ');

import { withCors } from '../cors.mjs';

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});

async function verifySession(request) {
  const url = String(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const authorization = request.headers.get('authorization') || '';
  if (!url || !key) return { error: json(503, { error: 'Sign-in verification is not configured.' }) };
  if (!/^Bearer\s+\S+$/i.test(authorization)) return { error: json(401, { error: 'Sign in to clean up the extracted text.' }) };
  try {
    const response = await fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: authorization } });
    if (!response.ok) return { error: json(401, { error: 'Your session expired. Sign in again.' }) };
    return { user: await response.json() };
  } catch { return { error: json(503, { error: 'Could not verify your sign-in. Please try again.' }) }; }
}

async function handle(request) {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' });
  const session = await verifySession(request);
  if (session.error) return session.error;
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Invalid request.' }); }
  const source = String(body.text || '').replace(/\r\n?/g, '\n').trim().slice(0, MAX_TEXT_CHARS);
  if (!source) return json(200, { text: '' });
  // A key saved in the app's Account settings leads; the deployment key is only
  // tried when the saved key is out of quota or unavailable — a rejected key is
  // reported as such instead of silently spending the shared quota.
  const userApiKey = String(body.geminiApiKey || '').trim();
  const apiKeys = [...new Set([userApiKey, process.env.GEMINI_API_KEY].filter(Boolean))];
  if (!apiKeys.length) return json(503, { error: 'Gemini is not configured for text cleanup.' });

  // gemini-3.8-flash answers 429 "quota exceeded" on this key, so leading with it made every
  // page pay a failed attempt before the fallback did the work. The lite model leads, exactly
  // as it does for page translation.
  const models = [...new Set([
    process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.8-flash'
  ])];
  const attempts = apiKeys.flatMap((key, keyIndex) => models.map(model => ({ key, model, keyIndex, isUserKey: Boolean(userApiKey) && key === userApiKey })));
  let lastStatus = 0;
  let lastReason = '';
  let lastKeyWasUser = false;
  for (let index = 0; index < attempts.length; index++) {
    const attempt = attempts[index];
    const apiKey = attempt.key;
    const model = attempt.model;
    lastKeyWasUser = attempt.isUserKey;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: CLEAN_SYSTEM_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: source }] }],
          generationConfig: { maxOutputTokens: 2048, temperature: 0.1, thinkingConfig: { thinkingLevel: 'LOW' } }
        })
      });
      if (response.ok) {
        const result = await response.json();
        const candidate = result?.candidates?.[0];
        const text = (candidate?.content?.parts || [])
          .filter(part => part.text && !part.thought)
          .map(part => part.text)
          .join('\n')
          .trim();
        if (text) return json(200, { text: text.slice(0, MAX_TEXT_CHARS) });
        lastStatus = 502;
        lastReason = candidate?.finishReason || result?.promptFeedback?.blockReason || 'no text returned';
      } else {
        lastStatus = response.status;
        try {
          const payload = await response.json();
          lastReason = String(payload?.error?.message || '').slice(0, 240);
        } catch { lastReason = ''; }
      }
      const next = attempts[index + 1];
      const sameKey = next && next.keyIndex === attempt.keyIndex;
      // Within one key every configured model is worth a turn; moving to the next
      // key is only justified by quota or availability failures, never by a bad request.
      const canFallback = next && (sameKey
        ? [400, 404, 429, 500, 502, 503, 504].includes(lastStatus)
        : [429, 500, 502, 503, 504].includes(lastStatus));
      if (canFallback) {
        console.warn(`Gemini ${attempt.isUserKey ? 'saved key' : 'server key'} model ${model} failed (${lastStatus}); trying the next option`);
        continue;
      }
      break;
    } catch (error) {
      lastStatus = 0;
      lastReason = error?.name === 'AbortError' ? 'request timed out' : 'network request failed';
      if (index < attempts.length - 1) continue;
    } finally {
      clearTimeout(timer);
    }
  }
  console.error('Text cleanup Gemini request failed:', lastStatus || 'network', lastReason);
  if ([401, 403].includes(lastStatus)) return json(502, { error: lastKeyWasUser ? 'The Gemini API key in Account settings was rejected. Update or remove it there.' : 'Gemini rejected its API key. Check GEMINI_API_KEY in the deployment environment.' });
  if (lastStatus === 404) return json(502, { error: 'Neither configured Gemini model was found. Check GEMINI_MODEL and GEMINI_FALLBACK_MODEL in the deployment environment.' });
  if (lastStatus === 429) return json(429, { error: 'Gemini is busy or the API quota is exhausted. Try again shortly.' });
  if (lastReason === 'request timed out') return json(504, { error: 'Gemini took too long to clean up the text. Please try again.' });
  if (lastStatus === 400 && lastKeyWasUser && /api key/i.test(lastReason)) return json(502, { error: 'The Gemini API key in Account settings was rejected. Update or remove it there.' });
  if (lastStatus) return json(502, { error: `Gemini returned HTTP ${lastStatus}. Please try again.` });
  return json(502, { error: 'Could not reach Gemini. Check the deployment network and try again.' });
}

export default { fetch: withCors(handle) };
