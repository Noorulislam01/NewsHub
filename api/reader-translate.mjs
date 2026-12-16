// Vercel/Netlify handler: translates one cleaned book page into Urdu or Hindi for
// Reading mode. The page's layout prefixes (# heading, ## subheading, > page number)
// are preserved so the translated page renders with the same block styling as the
// original.

const MAX_TEXT_CHARS = 14000;
// A word lookup answers with one English headword, so its reply is capped far shorter than
// a page's.
const WORD_MAX_CHARS = 64;
const LANGUAGES = {
  ur: 'Urdu',
  hi: 'Hindi'
};

// Whatever the reader is told when a translation cannot be produced is written in the
// language they asked for, so a failure never drops back into English mid-page. "en" is the
// fallback for the few failures that happen before a language is known.
const MESSAGES = {
  en: {
    invalidRequest: 'Invalid request.',
    methodNotAllowed: 'Method not allowed.',
    signIn: 'Sign in to translate a page.',
    sessionExpired: 'Your session expired. Sign in again.',
    verifyFailed: 'Could not verify your sign-in. Please try again.',
    verification: 'Sign-in verification is not configured.',
    chooseLanguage: 'Choose a language to translate into.',
    notConfigured: 'Gemini is not configured for page translation.',
    keyRejected: 'Gemini rejected its API key. Check GEMINI_API_KEY in the deployment environment.',
    keyRejectedUser: 'The Gemini API key in Account settings was rejected. Update or remove it there.',
    modelMissing: 'Neither configured Gemini model was found. Check GEMINI_MODEL and GEMINI_FALLBACK_MODEL in the deployment environment.',
    busy: 'Gemini is busy or the API quota is exhausted. Try again shortly.',
    timedOut: 'Gemini took too long to translate the page. Please try again.',
    badStatus: status => `Gemini returned HTTP ${status}. Please try again.`,
    unreachable: 'Could not reach Gemini. Check the deployment network and try again.'
  },
  ur: {
    invalidRequest: 'غلط درخواست۔',
    methodNotAllowed: 'یہ طریقہ کار اجازت یافتہ نہیں۔',
    signIn: 'صفحے کا ترجمہ کرنے کے لیے سائن اِن کریں۔',
    sessionExpired: 'آپ کا سیشن ختم ہو گیا ہے۔ دوبارہ سائن اِن کریں۔',
    verifyFailed: 'آپ کا سائن اِن تصدیق نہیں ہو سکا۔ براہِ کرم دوبارہ کوشش کریں۔',
    verification: 'سائن اِن کی تصدیق ترتیب نہیں دی گئی۔',
    chooseLanguage: 'ترجمے کے لیے زبان منتخب کریں۔',
    notConfigured: 'صفحے کے ترجمے کے لیے Gemini ترتیب نہیں دیا گیا۔',
    keyRejected: 'Gemini نے اپنی API کلید مسترد کر دی۔ ڈیپلائمنٹ کے ماحول میں GEMINI_API_KEY دیکھیں۔',
    keyRejectedUser: 'اکاؤنٹ سیٹنگز میں Gemini API کلید مسترد کر دی گئی۔ وہاں اپڈیٹ کریں یا ہٹا دیں۔',
    modelMissing: 'ترتیب دیا گیا کوئی Gemini ماڈل نہیں ملا۔ ڈیپلائمنٹ کے ماحول میں GEMINI_MODEL اور GEMINI_FALLBACK_MODEL دیکھیں۔',
    busy: 'Gemini مصروف ہے یا API کا کوٹہ ختم ہو گیا ہے۔ تھوڑی دیر بعد دوبارہ کوشش کریں۔',
    timedOut: 'صفحے کا ترجمہ کرنے میں Gemini کو بہت وقت لگا۔ براہِ کرم دوبارہ کوشش کریں۔',
    badStatus: status => `Gemini نے HTTP ${status} واپس کیا۔ براہِ کرم دوبارہ کوشش کریں۔`,
    unreachable: 'Gemini تک رسائی نہیں ہو سکی۔ ڈیپلائمنٹ کا نیٹ ورک دیکھیں اور دوبارہ کوشش کریں۔'
  },
  hi: {
    invalidRequest: 'अमान्य अनुरोध।',
    methodNotAllowed: 'यह तरीका मान्य नहीं है।',
    signIn: 'पृष्ठ का अनुवाद करने के लिए साइन इन करें।',
    sessionExpired: 'आपका सत्र समाप्त हो गया है। दोबारा साइन इन करें।',
    verifyFailed: 'आपका साइन-इन सत्यापित नहीं हो सका। कृपया दोबारा कोशिश करें।',
    verification: 'साइन-इन सत्यापन कॉन्फ़िगर नहीं है।',
    chooseLanguage: 'अनुवाद के लिए भाषा चुनें।',
    notConfigured: 'पृष्ठ अनुवाद के लिए Gemini कॉन्फ़िगर नहीं है।',
    keyRejected: 'Gemini ने अपनी API कुंजी अस्वीकार कर दी। डिप्लॉयमेंट एनवायरनमेंट में GEMINI_API_KEY देखें।',
    keyRejectedUser: 'अकाउंट सेटिंग्स में Gemini API कुंजी अस्वीकार कर दी गई। वहां अपडेट करें या हटा दें।',
    modelMissing: 'कॉन्फ़िगर किया गया कोई Gemini मॉडल नहीं मिला। डिप्लॉयमेंट एनवायरनमेंट में GEMINI_MODEL और GEMINI_FALLBACK_MODEL देखें।',
    busy: 'Gemini व्यस्त है या API कोटा ख़त्म हो गया है। थोड़ी देर बाद दोबारा कोशिश करें।',
    timedOut: 'पृष्ठ का अनुवाद करने में Gemini को बहुत समय लगा। कृपया दोबारा कोशिश करें।',
    badStatus: status => `Gemini ने HTTP ${status} लौटाया। कृपया दोबारा कोशिश करें।`,
    unreachable: 'Gemini तक नहीं पहुँचा जा सका। डिप्लॉयमेंट नेटवर्क देखें और दोबारा कोशिश करें।'
  }
};

function message(code, key, ...args) {
  const entry = MESSAGES[code]?.[key] ?? MESSAGES.en[key];
  return typeof entry === 'function' ? entry(...args) : entry;
}

import { withCors } from '../cors.mjs';

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});

async function verifySession(request, code = 'en') {
  const url = String(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const authorization = request.headers.get('authorization') || '';
  if (!url || !key) return { error: json(503, { error: message(code, 'verification') }) };
  if (!/^Bearer\s+\S+$/i.test(authorization)) return { error: json(401, { error: message(code, 'signIn') }) };
  try {
    const response = await fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: authorization } });
    if (!response.ok) return { error: json(401, { error: message(code, 'sessionExpired') }) };
    return { user: await response.json() };
  } catch { return { error: json(503, { error: message(code, 'verifyFailed') }) }; }
}

function buildSystemPrompt(language) {
  return [
    `You are a professional literary translator. Translate the user's book-page text into ${language}.`,
    'The input is one page of a book that has already been cleaned up. It may use these line prefixes: "# " for a main heading, chapter or section title, "## " for a subheading, "> " for a running header, footer or page number. Keep the same prefix on the matching translated line, and keep the same paragraph and block structure separated by blank lines.',
    `Write a faithful, natural, fluent translation in ${language} that reads like a native book. Keep names, numbers, dates and proper nouns accurate.`,
    'Do not add notes, commentary, romanization, titles or explanations, and do not summarize, omit, translate word-by-word, or reorder content.',
    // The reader joins the lines of a paragraph with a single space, so a line broken inside a
    // word comes back with a space in the middle of it. The same is true of a word the model
    // hyphenates at the end of a line purely to fit the width.
    'Break lines only between words: never split a word across two lines and never hyphenate a word to fit the line width, so joining the lines of a paragraph back together always reproduces whole words.',
    'Return only the translated page text.'
  ].join(' ');
}

// Every dictionary the reader has is headed by an English word, so a word tapped on a
// translated page has to be identified in English before those sources can be asked. The
// sentence the word was tapped in is sent along because a single translated word is often
// ambiguous on its own.
function buildWordPrompt(language) {
  return [
    `The reader is reading a ${language} translation of an English book and has tapped one ${language} word to look it up.`,
    'The sentence the word appears in is given for context. Identify the English word it translates, as it would appear in a dictionary.',
    'Reply with the English dictionary headword only: base form, singular for nouns, infinitive for verbs, lower case, English letters.',
    'If the word has no English equivalent, or you are not sure, reply with exactly NONE.',
    'Do not add punctuation, notes, alternative words, romanization or any explanation.'
  ].join(' ');
}

// The dictionaries need a single plain English headword, so the model's reply is only used
// when it looks like one: a short English word or two-word term. NONE, a sentence, or an
// answer still in the source script all mean no headword could be named, which the reader
// sees as "no definition found" rather than a bad dictionary query.
function englishHeadword(text) {
  const answer = String(text || '').trim().replace(/^["'.]+|["'.]+$/g, '');
  if (!answer || /^none$/i.test(answer) || answer.split(/\s+/).length > 2) return '';
  return /^[A-Za-z][A-Za-z' -]*$/.test(answer) ? answer.toLowerCase() : '';
}

async function handle(request) {
  if (request.method !== 'POST') return json(405, { error: message('en', 'methodNotAllowed') });
  let body;
  try { body = await request.json(); } catch { return json(400, { error: message('en', 'invalidRequest') }); }
  // Two shapes share this endpoint: a whole page (the default) and, once Reading mode is
  // translated, a single tapped word that has to be identified in English before the
  // English-headed dictionaries can be queried.
  const wordMode = body.mode === 'word';
  // The requested language is read before the session check so that a sign-in problem is
  // reported in the same script as the page the reader asked for.
  const code = String(body.language || '').toLowerCase();
  const language = LANGUAGES[code] || '';
  const session = await verifySession(request, language ? code : 'en');
  if (session.error) return session.error;
  const source = String((wordMode ? body.word : body.text) || '').replace(/\r\n?/g, '\n').trim().slice(0, wordMode ? WORD_MAX_CHARS : MAX_TEXT_CHARS);
  // The sentence a word was tapped in, so an ambiguous word is resolved in context.
  const sentence = String(body.context || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!language) return json(400, { error: message('en', 'chooseLanguage') });
  if (!source) return json(200, wordMode ? { word: '' } : { text: '' });
  // A key saved in the app's Account settings leads; the deployment key is only
  // tried when the saved key is out of quota or unavailable — a rejected key is
  // reported as such instead of silently spending the shared quota.
  const userApiKey = String(body.geminiApiKey || '').trim();
  const apiKeys = [...new Set([userApiKey, process.env.GEMINI_API_KEY].filter(Boolean))];
  if (!apiKeys.length) return json(503, { error: message(code, 'notConfigured') });

  const userText = wordMode
    ? `Word: ${source}\nSentence: ${sentence || '(not available)'}`
    : source;

  // gemini-3.8-flash answers 429 "quota exceeded" on this key, so leading with it made every
  // page pay a failed attempt before the fallback did the work. The lite model leads instead;
  // the larger one stays as the fallback for when its quota is available again.
  const models = [...new Set([
    process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.8-flash'
  ])];
  const attempts = apiKeys.flatMap((key, keyIndex) => models.map(model => ({ key, model, keyIndex, isUserKey: Boolean(userApiKey) && key === userApiKey })));
  let lastStatus = 0;
  let lastReason = '';
  let lastKeyWasUser = false;
  // A word lookup that comes back with nothing readable is a "no such word" for the reader,
  // not a failure, so it is remembered and answered as an empty headword.
  let emptyAnswer = false;
  for (let index = 0; index < attempts.length; index++) {
    const attempt = attempts[index];
    const apiKey = attempt.key;
    const model = attempt.model;
    lastKeyWasUser = attempt.isUserKey;
    // A 503 or a 500 comes back straight away and means "not now" rather than "no", so the same
    // model gets one more go before the next one is tried — otherwise a single transient blip
    // on the last model was enough to fail the reader's page. A timeout is deliberately not
    // retried: that attempt has already spent its whole budget, so another turn of waiting
    // would cost the reader more than moving on.
    let retried = false;
    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 18000);
      let worthRetrying = false;
      emptyAnswer = false;
      try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: wordMode ? buildWordPrompt(language) : buildSystemPrompt(language) }] },
            contents: [{ role: 'user', parts: [{ text: userText }] }],
            generationConfig: { maxOutputTokens: wordMode ? 256 : 3000, temperature: wordMode ? 0 : 0.1, thinkingConfig: { thinkingLevel: 'LOW' } }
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
          if (wordMode) return json(200, { word: englishHeadword(text) });
          if (text) return json(200, { text: text.slice(0, MAX_TEXT_CHARS) });
          // An empty candidate is a refusal or a length stop; the same request would come back
          // the same way, so this one is not retried.
          lastStatus = 502;
          lastReason = candidate?.finishReason || result?.promptFeedback?.blockReason || 'no text returned';
          emptyAnswer = wordMode;
        } else {
          lastStatus = response.status;
          worthRetrying = [500, 502, 503, 504].includes(lastStatus);
          try {
            const payload = await response.json();
            lastReason = String(payload?.error?.message || '').slice(0, 240);
          } catch { lastReason = ''; }
        }
      } catch (error) {
        lastStatus = 0;
        const timedOut = error?.name === 'AbortError';
        lastReason = timedOut ? 'request timed out' : 'network request failed';
        worthRetrying = !timedOut;
      } finally {
        clearTimeout(timer);
      }
      if (worthRetrying && !retried) {
        retried = true;
        console.warn(`Gemini model ${model} failed (${lastStatus || lastReason}); retrying once`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        continue;
      }
      break;
    }
    const next = attempts[index + 1];
    const sameKey = next && next.keyIndex === attempt.keyIndex;
    // Within one key every configured model is worth a turn; moving to the next
    // key is only justified by quota or availability failures, never by a bad request.
    const canFallback = next && (sameKey
      ? (lastStatus === 0 || [400, 404, 429, 500, 502, 503, 504].includes(lastStatus))
      : (lastStatus === 0 || [429, 500, 502, 503, 504].includes(lastStatus)));
    if (canFallback) {
      console.warn(`Gemini ${attempt.isUserKey ? 'saved key' : 'server key'} model ${model} failed (${lastStatus || lastReason}); trying the next option`);
      continue;
    }
    break;
  }
  if (emptyAnswer) return json(200, { word: '' });
  console.error(`${wordMode ? 'Word lookup' : 'Page translation'} Gemini request failed:`, lastStatus || 'network', lastReason);
  if ([401, 403].includes(lastStatus)) return json(502, { error: message(code, lastKeyWasUser ? 'keyRejectedUser' : 'keyRejected') });
  if (lastStatus === 404) return json(502, { error: message(code, 'modelMissing') });
  if (lastStatus === 429) return json(429, { error: message(code, 'busy') });
  if (lastReason === 'request timed out') return json(504, { error: message(code, 'timedOut') });
  if (lastStatus === 400 && lastKeyWasUser && /api key/i.test(lastReason)) return json(502, { error: message(code, 'keyRejectedUser') });
  if (lastStatus) return json(502, { error: message(code, 'badStatus', lastStatus) });
  return json(502, { error: message(code, 'unreachable') });
}

export default { fetch: withCors(handle) };
