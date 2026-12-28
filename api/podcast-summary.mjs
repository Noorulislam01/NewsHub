import { withCors } from '../cors.mjs';
import { ALLOWED_HOSTS } from './news-feed.mjs';
import { SOURCES } from '../src/features/news/newsSources.js';

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});

function publisherSourceUrl(raw, sourceId) {
  const source = SOURCES.find(item => item.id === sourceId);
  if (!source) return null;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const allowed = url.protocol === 'https:' && ALLOWED_HOSTS.some(value => host === value || host.endsWith(`.${value}`));
    return allowed ? { url, source } : null;
  } catch {
    return null;
  }
}

function decodeHtml(value) {
  return String(value || '').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/&#x([\da-f]+);/gi, (_, number) => String.fromCodePoint(parseInt(number, 16)));
}

function extractPublisherText(html) {
  const cleaned = String(html || '').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const article = cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] || cleaned;
  const paragraphs = [...article.matchAll(/<(p|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map(match => decodeHtml(match[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim())
    .filter(text => text.length > 25);
  return paragraphs.join('\n\n').slice(0, 18000);
}

async function fetchPublisherText(url, signal) {
  let current = url;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetch(current, {
      signal,
      redirect: 'manual',
      headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'Mozilla/5.0 (compatible; OneNewsHub/1.0)' }
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || redirects === 3) return '';
      const next = new URL(location, current);
      if (next.protocol !== 'https:' || !ALLOWED_HOSTS.some(host => next.hostname === host || next.hostname.endsWith(`.${host}`))) return '';
      current = next.toString();
      continue;
    }
    if (!response.ok || !String(response.headers.get('content-type') || '').includes('html')) return '';
    return extractPublisherText(await response.text());
  }
  return '';
}

async function handlePodcastSummary(request) {
  if (request.method !== 'POST') return json(405, { error: 'Use POST.' });
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Invalid request.' }); }
  const videoId = String(body.videoId || '');
  const title = String(body.title || '').slice(0, 400);
  const mode = ['detailed', 'qa'].includes(body.mode) ? body.mode : '';
  const isPublisher = Boolean(body.sourceId);
  const publisher = isPublisher ? publisherSourceUrl(body.url, String(body.sourceId)) : null;
  if ((!isPublisher && !/^[\w-]{11}$/.test(videoId)) || (isPublisher && !publisher) || !mode) {
    return json(400, { error: 'Choose a valid podcast source and summary type.' });
  }
  const userKey = String(body.geminiApiKey || '').trim();
  const key = userKey || process.env.GEMINI_API_KEY;
  if (!key) return json(503, { error: 'Gemini is not configured. Add a key in Settings or configure GEMINI_API_KEY on the server.' });

  const directions = {
    detailed: 'Write a detailed, structured summary with a short overview, the main topics in order, key explanations or evidence, conclusions, and practical takeaways. Use headings and enough detail to preserve the discussion accurately.',
    qa: 'Review the entire video from beginning to end. Create a complete, exhaustive Q&A record of every distinct question spoken by the host, guest, interviewer, or audience, including follow-ups and questions embedded in the discussion. Preserve their original order; do not choose highlights, summarize groups of questions, or stop after a sample. For EVERY question, output exactly two lines: "Question: [the full question]" followed by "Answer: [the guest’s actual response, with all explanation and details they gave]". Write each answer directly as the content of the response. Do not narrate or attribute it with phrases such as "Akshay says," "the guest explains," "she answers," or "he states." Do not omit parts of an answer just to make it shorter. Preserve the speaker’s wording as closely as the video transcript allows while removing only verbal filler that carries no meaning. Never output a question without its Answer line. If the discussion does not answer a question, write "Answer: Not answered in the video." Merge only exact repeated questions. Use only the video and do not invent content. If any part of the video could not be reviewed, say which limitation applies.'
  };
  const description = String(body.description || '').replace(/\s+/g, ' ').slice(0, 1800);
  // Gemini 3.8 Flash is documented for video input through the Interactions API.
  // Keep the model override for deployments that have verified another supported model.
  const models = [...new Set([process.env.GEMINI_PODCAST_MODEL || 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])];
  try {
    const upstreamTimeoutMs = process.env.NETLIFY ? 55000 : 285000;
    const sourceText = isPublisher
      ? await fetchPublisherText(publisher.url.toString(), AbortSignal.any([request.signal, AbortSignal.timeout(12000)]))
      : '';
    const articleMaterial = [sourceText, description].filter(Boolean).join('\n\n').slice(0, 18000);
    if (isPublisher && articleMaterial.replace(/\s+/g, ' ').trim().length < 40) {
      return json(422, { error: 'The publisher page did not provide enough readable article or transcript text to summarize.' });
    }
    const prompt = isPublisher
      ? `Summarize this publisher podcast or interview item from ${publisher.source.name}, titled "${title}". ${directions[mode]} Use only the source text below. Do not invent anything. If the source text is an article or excerpt rather than a full transcript, be clear about that limitation and do not imply you have reviewed the complete recording.\n\nSource text:\n${articleMaterial}`
      : `Analyze this public YouTube podcast video titled "${title}". ${directions[mode]} Be factual, do not invent details, and state when audio is unclear. Output only the requested result.`;
    const input = isPublisher
      ? [{ type: 'text', text: prompt }]
      : [
          { type: 'text', text: prompt },
          { type: 'video', uri: `https://www.youtube.com/watch?v=${videoId}` }
        ];
    let lastFailure;
    for (let index = 0; index < models.length; index++) {
      const model = models[index];
      const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key, 'Api-Revision': '2026-05-20' },
        body: JSON.stringify({
          model,
          input,
          generation_config: {
            temperature: 0.25,
            max_output_tokens: mode === 'detailed' ? 2400 : 65536,
            ...(mode === 'qa' ? { thinking_level: 'low' } : {})
          }
        }),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(upstreamTimeoutMs)])
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok) {
        const text = String(result.output_text || (result.steps || []).flatMap(step => step.content || []).map(part => part.text || '').join('\n')).trim();
        if (!text) return json(502, { error: 'Gemini returned no summary. Try again or open the video on YouTube.' });
        if (mode === 'qa' && String(result.status || '').toLowerCase() === 'incomplete') {
          return json(502, { error: 'Gemini stopped before finishing the complete Q&A list. Please retry; the partial list was not shown as complete.' });
        }
        return json(200, { summary: text });
      }

      const detail = String(result?.error?.message || result?.message || '').replace(/\s+/g, ' ').slice(0, 260);
      lastFailure = { status: response.status, detail };
      const isTemporary = [429, 500, 502, 503, 504].includes(response.status);
      if (isTemporary && index < models.length - 1) {
        console.warn(`Podcast model ${model} returned HTTP ${response.status}; trying the fallback model.`);
        continue;
      }
      break;
    }
    const { status, detail } = lastFailure || { status: 502, detail: '' };
    console.error('Podcast Gemini request failed:', status, detail);
    const reason = status === 429 ? 'Gemini is busy or the API quota is exhausted. Try again shortly.'
      : [401, 403].includes(status) ? (userKey ? 'The Gemini API key in Settings was rejected or does not have access to this model.' : 'Gemini rejected the server API key or it does not have access to this model. Check GEMINI_API_KEY.')
        : `Gemini could not analyze this video (HTTP ${status})${detail ? `: ${detail}` : '.'}`;
    return json(status === 429 ? 429 : 502, { error: reason });
  } catch {
    return json(502, { error: 'Could not reach Gemini. Please try again.' });
  }
}

export default { fetch: withCors(handlePodcastSummary) };
