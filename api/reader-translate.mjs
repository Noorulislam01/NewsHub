// Vercel/Netlify handler: translates one cleaned book page into Urdu or Hindi for
// Reading mode. The page's layout prefixes (# heading, ## subheading, > page number)
// are preserved so the translated page renders with the same block styling as the
// original.

const MAX_TEXT_CHARS = 14000;
const LANGUAGES = {
  ur: 'Urdu',
  hi: 'Hindi'
};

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
  if (!/^Bearer\s+\S+$/i.test(authorization)) return { error: json(401, { error: 'Sign in to translate a page.' }) };
  try {
    const response = await fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: authorization } });
    if (!response.ok) return { error: json(401, { error: 'Your session expired. Sign in again.' }) };
    return { user: await response.json() };
  } catch { return { error: json(503, { error: 'Could not verify your sign-in. Please try again.' }) }; }
}

function buildSystemPrompt(language) {
  return [
    `You are a professional literary translator. Translate the user's book-page text into ${language}.`,
    'The input is one page of a book that has already been cleaned up. It may use these line prefixes: "# " for a main heading, chapter or section title, "## " for a subheading, "> " for a running header, footer or page number. Keep the same prefix on the matching translated line, and keep the same paragraph and block structure separated by blank lines.',
    `Write a faithful, natural, fluent translation in ${language} that reads like a native book. Keep names, numbers, dates and proper nouns accurate.`,
    'Do not add notes, commentary, romanization, titles or explanations, and do not summarize, omit, translate word-by-word, or reorder content.',
    'Return only the translated page text.'
  ].join(' ');
}

async function handle(request) {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' });
  const session = await verifySession(request);
  if (session.error) return session.error;
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Invalid request.' }); }
  const source = String(body.text || '').replace(/\r\n?/g, '\n').trim().slice(0, MAX_TEXT_CHARS);
  const language = LANGUAGES[String(body.language || '').toLowerCase()] || '';
  if (!language) return json(400, { error: 'Choose a language to translate into.' });
  if (!source) return json(200, { text: '' });
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return json(503, { error: 'Gemini is not configured for page translation.' });

  const models = [...new Set([
    process.env.GEMINI_MODEL || 'gemini-3.8-flash',
    process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite'
  ])];
  let lastStatus = 0;
  let lastReason = '';
  for (let index = 0; index < models.length; index++) {
    const model = models[index];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: buildSystemPrompt(language) }] },
          contents: [{ role: 'user', parts: [{ text: source }] }],
          generationConfig: { maxOutputTokens: 3000, temperature: 0.1, thinkingConfig: { thinkingLevel: 'LOW' } }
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
      const canFallback = index < models.length - 1 && [400, 404, 429, 500, 502, 503, 504].includes(lastStatus);
      if (canFallback) {
        console.warn(`Gemini model ${model} failed (${lastStatus}); trying ${models[index + 1]}`);
        continue;
      }
      break;
    } catch (error) {
      lastStatus = 0;
      lastReason = error?.name === 'AbortError' ? 'request timed out' : 'network request failed';
      if (index < models.length - 1) continue;
    } finally {
      clearTimeout(timer);
    }
  }
  console.error('Page translation Gemini request failed:', lastStatus || 'network', lastReason);
  if ([401, 403].includes(lastStatus)) return json(502, { error: 'Gemini rejected its API key. Check GEMINI_API_KEY in the deployment environment.' });
  if (lastStatus === 404) return json(502, { error: 'Neither configured Gemini model was found. Check GEMINI_MODEL and GEMINI_FALLBACK_MODEL in the deployment environment.' });
  if (lastStatus === 429) return json(429, { error: 'Gemini is busy or the API quota is exhausted. Try again shortly.' });
  if (lastReason === 'request timed out') return json(504, { error: 'Gemini took too long to translate the page. Please try again.' });
  if (lastStatus) return json(502, { error: `Gemini returned HTTP ${lastStatus}. Please try again.` });
  return json(502, { error: 'Could not reach Gemini. Check the deployment network and try again.' });
}

export default { fetch: withCors(handle) };
