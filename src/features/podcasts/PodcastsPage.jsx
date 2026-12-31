import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiUrl } from '../../shared/apiBase.js';
import { getUserGeminiKey } from '../../shared/aiKey.js';
import MarkdownText from '../../shared/MarkdownText.jsx';
import RefreshButton from '../../components/RefreshButton.jsx';
import { MultiSelect } from '../preferences/FilterPanel.jsx';
import {
  PODCAST_CATEGORIES,
  PODCAST_CATEGORY_IDS,
  PODCAST_DATE_RANGES,
  PODCAST_INDUSTRIES,
  PODCAST_INDUSTRY_IDS,
  classifyPodcastDimensions,
  isPodcastOrInterview,
  podcastCategoryLabel
} from './podcastTaxonomy.js';
import { DICTIONARY_GROUPS, DICTIONARY_SOURCES, DEFAULT_DICTIONARY_SOURCE, READER_PREFS_STORAGE_KEY, READER_DICTIONARY_SOURCES_EVENT } from '../books/BooksPage.jsx';

const FILTERS_KEY = 'onh_podcast_filters_v2';
const CATALOGUE_CACHE_KEY = 'onh_podcast_catalogue_v1';
const ANALYSIS_CACHE_KEY = 'onh_podcast_analysis_v1';
// The catalogue is served from a 3h CDN cache, so a client copy stays useful for
// hours. Reads inside this window reuse it instead of re-asking the edge.
const CATALOGUE_FRESH_MS = 3 * 60 * 60 * 1000;
const ANALYSIS_CACHE_LIMIT = 8;
const PAGE_SIZE = 20;
const PAGE_SIZE_OPTIONS = [20, 30, 40, 50];
const PAGE_BUTTON_COUNT = 5;
const QA_PAGE_SIZE = 10;
// Latest is the trending view; date windows use real YouTube publication time.
const VIEWS = [{ id: 'latest', label: 'Latest' }, ...PODCAST_DATE_RANGES];
const VIEW_IDS = VIEWS.map(view => view.id);
const PODCAST_DIMENSIONS = [
  { id: 'industry', name: 'Industry' },
  { id: 'people', name: 'People' },
  { id: 'topics', name: 'Topics' }
];
const PODCAST_PERSON_GROUPS = [
  { id: 'ai-technology', label: 'AI & Technology' },
  { id: 'healthcare', label: 'Healthcare & Medicine' },
  { id: 'science', label: 'Science & Research' },
  { id: 'engineering', label: 'Engineering' },
  { id: 'business', label: 'Business & Leadership' },
  { id: 'finance', label: 'Finance & Investing' },
  { id: 'education', label: 'Education' },
  { id: 'agriculture', label: 'Agriculture' },
  { id: 'other', label: 'Other expertise' }
];
const RANGE_WINDOW_MS = { '24h': 86400000, '7d': 604800000, '30d': 2592000000 };
const ANALYSIS_MODES = [
  { id: 'qa', label: 'Questions & answers' }
];

function publishedWithinView(publishedAt, view, now = Date.now()) {
  const windowMs = RANGE_WINDOW_MS[view];
  if (!windowMs) return true;
  if (!publishedAt) return false;
  const published = Date.parse(publishedAt);
  return Number.isFinite(published) && published <= now && published >= now - windowMs;
}

function podcastPersonGroupIds(item) {
  const text = `${item.title || ''} ${item.description || ''} ${item.channel || ''}`.toLowerCase();
  const industries = new Set(item.industryIds || []);
  const topics = new Set(item.topicIds || item.categories || []);
  const groups = new Set();
  if (industries.has('technology') || ['ai-generative-ai', 'machine-learning', 'llms', 'ai-agents', 'robotics', 'software-development', 'computer-science'].some(id => topics.has(id)) || /\b(ai|artificial intelligence|machine learning|software|technology|robotics|computer science|llm)\b/.test(text)) groups.add('ai-technology');
  if (industries.has('healthcare') || /\b(health|healthcare|medical|medicine|doctor|nurse|hospital|clinical|cancer|biotech)\b/.test(text)) groups.add('healthcare');
  if (industries.has('science') || /\b(scientist|researcher|research|science|physics|quantum|biology|chemistry|astronomy)\b/.test(text)) groups.add('science');
  if (topics.has('software-development') || topics.has('robotics') || /\b(engineer|engineering|developer|programmer|semiconductor|chip design)\b/.test(text)) groups.add('engineering');
  if (industries.has('business-industry') || /\b(ceo|founder|co-founder|entrepreneur|executive|leadership|company|startup)\b/.test(text)) groups.add('business');
  if (industries.has('finance') || /\b(investor|investing|finance|financial|venture capital|economist|economics|analyst)\b/.test(text)) groups.add('finance');
  if (industries.has('education') || /\b(teacher|professor|educator|education|university|academic|student)\b/.test(text)) groups.add('education');
  if (industries.has('agriculture') || /\b(agriculture|farmer|farming|agri|crop|livestock)\b/.test(text)) groups.add('agriculture');
  if (!groups.size) groups.add('other');
  return groups;
}

function readCache(key, fallback) {
  try { return JSON.parse(window.localStorage.getItem(key) || 'null') || fallback; } catch { return fallback; }
}

// The previous Podcasts page cached publisher RSS items per filter combination.
// Those keys are no longer read and can hold several megabytes, so they are
// cleared once, on first render.
function removeLegacyPodcastCaches() {
  try {
    const stale = [];
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (key?.startsWith('onh_podcast_feed_')) stale.push(key);
    }
    stale.forEach(key => window.localStorage.removeItem(key));
  } catch {
    // Cache cleanup is best effort; loading the page must not depend on browser storage.
  }
}

function readPodcastFilters() {
  removeLegacyPodcastCaches();
  const saved = readCache(FILTERS_KEY, {});
  return {
    view: VIEW_IDS.includes(saved.view) ? saved.view : 'latest',
    dimension: ['industry', 'people', 'topics'].includes(saved.dimension) ? saved.dimension : 'industry',
    industries: Array.isArray(saved.industries) ? saved.industries.filter(id => PODCAST_INDUSTRY_IDS.includes(id)) : null,
    people: Array.isArray(saved.people) ? saved.people.filter(name => typeof name === 'string') : null,
    topics: Array.isArray(saved.topics) ? saved.topics.filter(id => PODCAST_CATEGORY_IDS.includes(id)) : null,
    industryId: saved.industryId === 'all' || PODCAST_INDUSTRY_IDS.includes(saved.industryId) ? saved.industryId : 'all',
    personName: typeof saved.personName === 'string' ? saved.personName : 'all',
    topicId: saved.topicId === 'all' || PODCAST_CATEGORY_IDS.includes(saved.topicId) ? saved.topicId : 'all',
    sort: saved.view === 'latest' || saved.sort === 'relevance' ? 'relevance' : 'newest'
  };
}

function withPodcastDimensions(item) {
  const inferred = classifyPodcastDimensions(item);
  return {
    ...item,
    industryIds: [...new Set([...(item.industryIds || []), ...inferred.industryIds])],
    topicIds: [...new Set([...(item.topicIds || []), ...(item.categories || []), ...inferred.topicIds])],
    people: [...new Set([...(item.people || []), ...inferred.people])]
  };
}

function savePodcastFilters(filters) {
  try { window.localStorage.setItem(FILTERS_KEY, JSON.stringify(filters)); } catch { /* Filters stay in effect for this session. */ }
}

// The catalogue is a few hundred small records; trimming the description keeps a
// copy inside the localStorage budget while leaving enough text to filter on.
function saveCatalogueCache(catalogue) {
  const payload = {
    savedAt: Date.now(),
    channels: catalogue.channels,
    categories: catalogue.categories,
    industries: catalogue.industries || [],
    topics: catalogue.topics || [],
    items: catalogue.items.map(item => ({ ...item, description: String(item.description || '').slice(0, 500) }))
  };
  try {
    window.localStorage.setItem(CATALOGUE_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Discovery results are disposable cache data; the network copy is still live.
  }
}

function readAnalysisCache() {
  const cache = readCache(ANALYSIS_CACHE_KEY, {});
  return cache && typeof cache === 'object' ? cache : {};
}

function writeAnalysisCache(cache) {
  try { window.localStorage.setItem(ANALYSIS_CACHE_KEY, JSON.stringify(cache)); return true; } catch { return false; }
}

// AI analysis costs real tokens, so a completed analysis is stored locally and
// reused when the same video is opened again. Only the most recent entries are
// kept, and a quota error spills the older ones.
function persistAnalysis(key, data) {
  const cache = readAnalysisCache();
  cache[key] = { data, savedAt: Date.now() };
  const keys = Object.keys(cache);
  if (keys.length > ANALYSIS_CACHE_LIMIT) {
    keys.sort((a, b) => (cache[a]?.savedAt || 0) - (cache[b]?.savedAt || 0));
    keys.slice(0, keys.length - ANALYSIS_CACHE_LIMIT).forEach(old => { delete cache[old]; });
  }
  if (writeAnalysisCache(cache)) return;
  const trimmed = {};
  Object.keys(cache).sort((a, b) => (cache[b]?.savedAt || 0) - (cache[a]?.savedAt || 0)).slice(0, 3)
    .forEach(recent => { trimmed[recent] = cache[recent]; });
  writeAnalysisCache(trimmed);
}

function formatPublishedAt(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return 'Publication time unavailable';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function podcastParticipant(item, kind) {
  const text = `${item?.title || ''}\n${item?.description || ''}`;
  const patterns = kind === 'host'
    ? [/\bhosted by\s+([^|.!?\n;]{2,70})/i, /\bhost\s*[:\-–]\s*([^|.!?\n;]{2,70})/i, /\binterviewer\s*[:\-–]\s*([^|.!?\n;]{2,70})/i]
    : [/\bguest(?: speaker)?\s*[:\-–]\s*([^|.!?\n;]{2,70})/i, /\b(?:interview|conversation) with\s+([^|.!?\n;]{2,70})/i, /\bfeaturing\s+([^|.!?\n;]{2,70})/i];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1].replace(/\s+(?:hosted|joins|on the show)\b.*$/i, '').trim();
  }
  return 'Not identified in video details';
}

function formatCount(value) {
  const number = Number(value) || 0;
  if (number < 1000) return String(number);
  if (number < 1_000_000) return `${(number / 1000).toFixed(number < 10_000 ? 1 : 0)}K`;
  return `${(number / 1_000_000).toFixed(1)}M`;
}

// Mirrors the server's relevance blend so the "relevance" sort behaves the same
// client side: freshness dominates, audience interest breaks ties.
function relevanceScore(item, now = Date.now()) {
  const ageHours = item.publishedAt ? Math.max(0, (now - Date.parse(item.publishedAt)) / 3_600_000) : 24 * 365;
  const freshness = 1 / (1 + ageHours / 48);
  const views = Math.log10((item.stats?.views || 0) + 10) / 6;
  const likes = Math.log10((item.stats?.likes || 0) + 10) / 6;
  return freshness * 0.6 + Math.min(1, views) * 0.3 + Math.min(1, likes) * 0.1;
}

function renderInline(text) {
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

function Paragraphs({ text }) {
  const normalized = String(text || '').replace(/\r/g, '');
  const firstBreak = normalized.indexOf('\n');
  const firstLine = (firstBreak < 0 ? normalized : normalized.slice(0, firstBreak)).trim().toLowerCase();
  const isPreamble = (firstLine.startsWith('here is ') || firstLine.startsWith("here's ")) && firstLine.includes('summary');
  const cleaned = isPreamble && firstBreak >= 0 ? normalized.slice(firstBreak + 1) : normalized;
  const lines = cleaned.split('\n');
  const blocks = [];
  let paragraph = [];
  let listItems = [];
  let listType = '';
  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ type: 'paragraph', text: paragraph.join(' ').trim() });
    paragraph = [];
  };
  const flushList = () => {
    if (listItems.length) blocks.push({ type: listType, items: listItems });
    listItems = [];
    listType = '';
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] });
      continue;
    }
    if (/^(?:-{3,}|_{3,}|\*{3,})$/.test(line)) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'rule' });
      continue;
    }
    const unordered = line.match(/^[-*+]\s+(.+)$/);
    const ordered = line.match(/^\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const nextType = unordered ? 'unordered-list' : 'ordered-list';
      if (listType && listType !== nextType) flushList();
      listType = nextType;
      listItems.push((unordered || ordered)[1]);
      continue;
    }
    flushList();
    paragraph.push(line.replace(/^>\s?/, ''));
  }
  flushParagraph();
  flushList();

  return <>{blocks.map((block, index) => {
    if (block.type === 'rule') return <hr key={index} />;
    if (block.type === 'heading') {
      const Heading = block.level <= 2 ? 'h3' : 'h4';
      return <Heading key={index}>{renderInline(block.text)}</Heading>;
    }
    if (block.type === 'unordered-list' || block.type === 'ordered-list') {
      const List = block.type === 'ordered-list' ? 'ol' : 'ul';
      return <List key={index}>{block.items.map((item, itemIndex) => <li key={itemIndex}>{renderInline(item)}</li>)}</List>;
    }
    return <p key={index}>{renderInline(block.text)}</p>;
  })}</>;
}

// Renders the structured analysis contract returned by /api/podcast-summary.
// Sections are optional: a response the model could not structure still shows
// its summary text rather than an empty panel.
function PodcastAnalysisResult({ data, mode }) {
  const sections = data?.sections || {};
  const topics = sections.topics || [];
  const qa = sections.qa || [];
  const insights = sections.insights || [];
  const concepts = sections.concepts || [];
  const takeaways = sections.takeaways || [];
  const timestamps = sections.timestamps || [];
  const [qaPage, setQaPage] = useState(1);
  useEffect(() => setQaPage(1), [data]);
  const qaPageCount = Math.ceil(qa.length / QA_PAGE_SIZE);
  const visibleQa = qaPageCount > 1 ? qa.slice((qaPage - 1) * QA_PAGE_SIZE, qaPage * QA_PAGE_SIZE) : qa;

  const hasContent = Boolean(sections.summary) || topics.length || qa.length || insights.length || concepts.length || takeaways.length || timestamps.length;
  if (!hasContent) {
    return <div className="podcast-summary-state">The analysis came back empty. Try generating it again.</div>;
  }
  const transcriptMissing = data?.transcriptAvailable !== 'provided-or-readable';

  return <div className="podcast-analysis">
    <p className={`podcast-analysis-badge${transcriptMissing ? ' is-limited' : ''}`}>
      {transcriptMissing
        ? 'No reliable transcript was available — this analysis is based on the video itself and its published metadata.'
        : 'Based on the spoken content of the video.'}
    </p>
    {data?.limitations && <p className="podcast-analysis-limitations" role="note">{data.limitations}</p>}
    {sections.summary && <section className="podcast-analysis-section">
      {/* A "qa" response that could not be split into pairs falls back to one text
          block, so its heading follows the requested mode rather than the shape. */}
      <h3>{mode === 'qa' ? 'Questions & answers' : mode === 'summary' ? 'Summary' : 'Comprehensive summary'}</h3>
      <div className="podcast-summary-copy"><Paragraphs text={sections.summary} /></div>
    </section>}
    {timestamps.length > 0 && <section className="podcast-analysis-section">
      <h3>Timestamps</h3>
      <ul className="podcast-analysis-timestamps">{timestamps.map((entry, index) => (
        <li key={index}><span className="podcast-analysis-time">{entry.time}</span><span>{renderInline(entry.label)}</span></li>
      ))}</ul>
    </section>}
    {topics.length > 0 && <section className="podcast-analysis-section">
      <h3>Topic-by-topic breakdown</h3>
      <ol className="podcast-analysis-topics">{topics.map((topic, index) => (
        <li key={index}><strong>{renderInline(topic.title)}</strong>{topic.detail && <p>{renderInline(topic.detail)}</p>}</li>
      ))}</ol>
    </section>}
    {qa.length > 0 && <section className="podcast-analysis-section">
      <h3>Questions &amp; answers <span className="podcast-analysis-count">{qa.length}</span></h3>
      <div className="podcast-summary-copy">{visibleQa.map((pair, index) => (
        <section className="podcast-summary-qa-item" key={index}>
          <p className="podcast-qa-line"><span className="podcast-qa-label" aria-label="Question">Q</span><span>{renderInline(pair.question)}</span></p>
          <p className="podcast-qa-line"><span className="podcast-qa-label" aria-label="Answer">A</span><span>{renderInline(pair.answer)}</span></p>
        </section>
      ))}</div>
      {qaPageCount > 1 && <nav className="podcast-qa-pagination" aria-label="Questions and answers pages">
        <button className="btn pagination-button" type="button" disabled={qaPage <= 1} onClick={() => setQaPage(page => Math.max(1, page - 1))}>Previous</button>
        <span aria-live="polite">Page {qaPage} of {qaPageCount} · Questions {(qaPage - 1) * QA_PAGE_SIZE + 1}–{Math.min(qaPage * QA_PAGE_SIZE, qa.length)} of {qa.length}</span>
        <button className="btn pagination-button" type="button" disabled={qaPage >= qaPageCount} onClick={() => setQaPage(page => Math.min(qaPageCount, page + 1))}>Next</button>
      </nav>}
    </section>}
    {insights.length > 0 && <section className="podcast-analysis-section">
      <h3>Important insights</h3>
      <ul className="podcast-summary-copy">{insights.map((insight, index) => <li key={index}>{renderInline(insight)}</li>)}</ul>
    </section>}
    {concepts.length > 0 && <section className="podcast-analysis-section">
      <h3>Technical concepts</h3>
      <dl className="podcast-analysis-concepts">{concepts.map((concept, index) => (
        <div key={index}><dt>{concept.term}</dt><dd>{renderInline(concept.explanation)}</dd></div>
      ))}</dl>
    </section>}
    {takeaways.length > 0 && <section className="podcast-analysis-section">
      <h3>Key takeaways</h3>
      <ul className="podcast-summary-copy">{takeaways.map((takeaway, index) => <li key={index}>{renderInline(takeaway)}</li>)}</ul>
    </section>}
  </div>;
}

function PodcastAskGemini({ item }) {
  const [open, setOpen] = useState(false);
  const storageKey = `onh_podcast_ask_${item.id}`;
  const contextKey = `onh_podcast_context_${item.id}`;
  const cachedContext = readCache(contextKey, null);
  const [messages, setMessages] = useState(() => {
    const saved = readCache(storageKey, []);
    return Array.isArray(saved) ? saved.filter(message => ['user', 'assistant'].includes(message?.role) && typeof message?.text === 'string').slice(-40) : [];
  });
  const [videoContext, setVideoContext] = useState(() => cachedContext?.text ? cachedContext : null);
  const [contextStatus, setContextStatus] = useState(() => cachedContext?.text ? 'ready' : 'loading');
  const [contextError, setContextError] = useState('');
  const [contextAttempt, setContextAttempt] = useState(0);
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingKind, setLoadingKind] = useState('');
  const [error, setError] = useState('');
  const controllerRef = useRef(null);
  const contextControllerRef = useRef(null);

  useEffect(() => {
    try { window.localStorage.setItem(storageKey, JSON.stringify(messages.slice(-40))); } catch { /* Chat stays available for this session. */ }
  }, [messages, storageKey]);
  useEffect(() => () => controllerRef.current?.abort(), []);
  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = event => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open]);

  useEffect(() => {
    if (videoContext?.text) {
      setContextStatus('ready');
      return undefined;
    }
    const controller = new AbortController();
    contextControllerRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 120000);
    setContextStatus('loading');
    setContextError('');
    (async () => {
      try {
        const response = await fetch(apiUrl('/api/podcast-summary'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            videoId: item.id,
            title: item.title,
            description: item.description,
            channel: item.channel,
            mode: 'context',
            geminiApiKey: getUserGeminiKey()
          }),
          signal: controller.signal
        });
        const data = await response.json().catch(() => ({}));
        const prepared = data.sections?.summary?.trim();
        if (!response.ok || !prepared) throw new Error(data.error || 'Gemini could not prepare the video context.');
        const nextContext = { text: prepared, transcriptAvailable: data.transcriptAvailable, limitations: data.limitations };
        try { window.localStorage.setItem(contextKey, JSON.stringify(nextContext)); } catch { /* Keep context in memory for this visit. */ }
        setVideoContext(nextContext);
        setContextStatus('ready');
      } catch (prepareError) {
        if (controller.signal.aborted) {
          setContextError('Gemini took too long to prepare this video. Try again.');
        } else setContextError(prepareError.message || 'Gemini could not prepare the video context.');
        setContextStatus('error');
      } finally {
        window.clearTimeout(timeout);
        if (contextControllerRef.current === controller) contextControllerRef.current = null;
      }
    })();
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [item.id, contextAttempt, videoContext?.text]);

  async function ask(event) {
    event.preventDefault();
    const currentQuestion = question.trim();
    if (!currentQuestion || loading || contextStatus !== 'ready' || !videoContext?.text) return;
    setOpen(true);
    setQuestion('');
    setError('');
    setMessages(current => [...current, { role: 'user', text: currentQuestion }].slice(-40));
    setLoading(true);
    setLoadingKind('question');
    const controller = new AbortController();
    controllerRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 90000);
    try {
      const response = await fetch(apiUrl('/api/podcast-summary'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoId: item.id,
          title: item.title,
          description: item.description,
          channel: item.channel,
          mode: 'ask',
          question: currentQuestion,
          videoContext: videoContext.text,
          history: messages.slice(-12).map(message => ({ role: message.role, text: message.text })),
          geminiApiKey: getUserGeminiKey()
        }),
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.sections?.summary) throw new Error(data.error || 'Gemini did not return an answer.');
      setMessages(current => [...current, {
        role: 'assistant',
        text: data.sections.summary,
        transcriptAvailable: data.transcriptAvailable,
        limitations: data.limitations,
        citations: data.citations || []
      }].slice(-40));
    } catch (askError) {
      setError(controller.signal.aborted ? 'Gemini took too long to respond. Please try again.' : askError.message || 'Could not get an answer.');
    } finally {
      window.clearTimeout(timeout);
      if (controllerRef.current === controller) controllerRef.current = null;
      setLoading(false);
      setLoadingKind('');
    }
  }

  async function summarize() {
    if (loading) return;
    setOpen(true);
    setError('');
    setLoading(true);
    setLoadingKind('summary');
    const controller = new AbortController();
    controllerRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 295000);
    try {
      const response = await fetch(apiUrl('/api/podcast-summary'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoId: item.id,
          title: item.title,
          description: item.description,
          channel: item.channel,
          mode: 'summary',
          geminiApiKey: getUserGeminiKey()
        }),
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.sections?.summary) throw new Error(data.error || 'Gemini did not return a summary.');
      setMessages(current => [...current, { role: 'assistant', kind: 'summary', text: data.sections.summary }].slice(-40));
    } catch (summaryError) {
      setError(controller.signal.aborted ? 'Gemini took too long to prepare the summary. Please retry.' : summaryError.message || 'Could not generate a summary.');
    } finally {
      window.clearTimeout(timeout);
      if (controllerRef.current === controller) controllerRef.current = null;
      setLoading(false);
      setLoadingKind('');
    }
  }

  return <>
    <div className="reader-action-dock podcast-ask-dock" onClick={() => setOpen(true)}>
      <div className="reader-action-dock-inner">
        <form className="reader-question-form podcast-ask-entry" onSubmit={ask}>
          <button className="reader-summary-inline podcast-ask-summary" type="button" onClick={summarize} disabled={loading} aria-label="Summarize this podcast">{loadingKind === 'summary' ? 'Preparing…' : 'Summarize'}</button>
          <input value={question} onChange={event => setQuestion(event.target.value)} onFocus={() => setOpen(true)} maxLength={2000} placeholder="Ask about this podcast…" aria-label="Ask Gemini about this podcast" disabled={loading || contextStatus !== 'ready'} />
          <button className={`btn primary reader-question-submit${loading && loadingKind === 'question' ? ' is-loading' : ''}`} type="submit" aria-label={loading && loadingKind === 'question' ? 'Gemini is thinking' : 'Ask Gemini'} aria-busy={loading && loadingKind === 'question'} disabled={loading || contextStatus !== 'ready' || !question.trim()}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4.5 4.5"/></svg></button>
        </form>
      </div>
    </div>
    {open && createPortal(<div className="reader-sheet-backdrop podcast-ask-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setOpen(false); }}>
      <section className="reader-assistant-sheet podcast-ask-sheet" role="dialog" aria-modal="false" aria-labelledby="podcastAskTitle">
        <header><div className="reader-sheet-grabber" aria-hidden="true"/><h2 id="podcastAskTitle">Ask Gemini</h2><button className="reader-sheet-close" type="button" aria-label="Close Ask Gemini" onClick={() => setOpen(false)}>×</button></header>
        {contextStatus === 'loading' && <p className="podcast-ask-context-status" role="status"><span className="podcast-spinner" aria-hidden="true" />Gemini is preparing the video context. Please wait…</p>}
        {contextStatus === 'error' && <p className="reader-error podcast-ask-context-error" role="alert">{contextError} <button className="reader-notice-action" type="button" onClick={() => setContextAttempt(value => value + 1)}>Retry context preparation</button></p>}
        <div className="reader-sheet-content podcast-ask-sheet-content" aria-live="polite">
          {!messages.length && <p className="podcast-ask-empty">Ask about a point, person, or idea discussed in the video.</p>}
          {messages.map((message, index) => <article className={`reader-chat-message is-${message.role}`} key={`${message.role}-${index}`}>
            <header><strong>{message.role === 'user' ? 'You' : message.kind === 'summary' ? 'Podcast summary' : 'Gemini'}</strong><span>{item.channel || 'Podcast'}</span></header>
            {message.role === 'assistant' ? <MarkdownText text={message.text} /> : <p>{message.text}</p>}
            {message.role === 'assistant' && message.citations?.length > 0 && <div className="reader-chat-sources"><strong>Web sources</strong>{message.citations.map(citation => <a key={citation.url} href={citation.url} target="_blank" rel="noopener noreferrer">{citation.title}</a>)}</div>}
          </article>)}
          {loading && <p className="reader-sheet-loading" role="status">{loadingKind === 'summary' ? 'Gemini is preparing the podcast summary…' : 'Gemini is preparing an answer…'}</p>}
          {error && <p className="reader-error" role="alert">{error}</p>}
        </div>
      </section>
    </div>, document.body)}
  </>;
}

export default function PodcastsPage({ hidden = false, authUser = null, section = 'podcasts' }) {
  const [filters, setFilters] = useState(readPodcastFilters);
  const [draftView, setDraftView] = useState(filters.view);
  const [draftSort, setDraftSort] = useState(filters.sort);
  const [draftDimension, setDraftDimension] = useState(filters.dimension);
  const [draftIndustries, setDraftIndustries] = useState(filters.industries);
  const [draftPeople, setDraftPeople] = useState(filters.people);
  const [draftTopics, setDraftTopics] = useState(filters.topics);
  const [draftIndustryId, setDraftIndustryId] = useState(filters.industryId);
  const [draftPersonName, setDraftPersonName] = useState(filters.personName);
  const [draftTopicId, setDraftTopicId] = useState(filters.topicId);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchDraft, setSearchDraft] = useState('');
  const [personSearchDraft, setPersonSearchDraft] = useState('');
  const [query, setQuery] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [catalogue, setCatalogue] = useState(() => {
    const cached = readCache(CATALOGUE_CACHE_KEY, null);
    return cached?.items ? { items: cached.items.map(withPodcastDimensions), channels: cached.channels || [], categories: cached.categories || [], industries: cached.industries || [], topics: cached.topics || [] } : { items: [], channels: [], categories: [], industries: [], topics: [] };
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Keyword searches against YouTube are billed separately, so their results are
  // kept apart from the catalogue and folded in only for the active query.
  const [remote, setRemote] = useState({ query: '', items: [], loading: false, error: '' });
  const [selectedId, setSelectedId] = useState('');
  const [activeMode, setActiveMode] = useState('');
  const [analyses, setAnalyses] = useState(() => {
    const cache = readAnalysisCache();
    const seed = {};
    for (const [key, entry] of Object.entries(cache)) if (entry?.data) seed[key] = { data: entry.data };
    return seed;
  });
  const [dictionaryLookup, setDictionaryLookup] = useState(null);
  const [dictionarySources, setDictionarySources] = useState([DEFAULT_DICTIONARY_SOURCE]);
  const [dictionaryMenuOpen, setDictionaryMenuOpen] = useState(false);
  const [dictionaryMenuClosing, setDictionaryMenuClosing] = useState(false);
  const [dictionaryMenuPosition, setDictionaryMenuPosition] = useState(null);
  const [dictionaryPrefsLoadedForUser, setDictionaryPrefsLoadedForUser] = useState('');
  const catalogueRequest = useRef(0);
  const analysisRequest = useRef(0);
  const activeAnalysisRequest = useRef(null);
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

  useEffect(() => () => {
    window.clearTimeout(dictionaryTimer.current);
    window.clearTimeout(dictionaryMenuCloseTimer.current);
    dictionaryRequest.current += 1;
  }, []);

  const loadCatalogue = useCallback(async (refresh = false) => {
    const requestId = ++catalogueRequest.current;
    const cached = readCache(CATALOGUE_CACHE_KEY, null);
    const hasCache = Array.isArray(cached?.items) && cached.items.length > 0;
    if (hasCache) {
      setCatalogue({ items: cached.items.map(withPodcastDimensions).filter(isPodcastOrInterview), channels: cached.channels || [], categories: cached.categories || [], industries: cached.industries || [], topics: cached.topics || [] });
      if (!refresh && Date.now() - (cached.savedAt || 0) < CATALOGUE_FRESH_MS) {
        setError('');
        setLoading(false);
        return;
      }
    }
    setLoading(true);
    setError('');
    try {
      // One stable URL for the whole catalogue: the reader's date, category,
      // channel and keyword filters are applied locally, so changing a filter
      // never spends another YouTube search.
      const response = await fetch(apiUrl(`/api/podcasts${refresh ? `?refresh=${Date.now()}` : ''}`), {
        cache: refresh ? 'no-store' : 'default'
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Could not load the YouTube podcast catalogue.');
      if (requestId !== catalogueRequest.current) return;
      const items = (data.items || []).map(withPodcastDimensions).filter(isPodcastOrInterview);
      const next = {
        items,
        channels: (data.channels || []).map(channel => ({
          ...channel,
          count: items.filter(item => item.channelId === channel.id).length
        })).filter(channel => channel.count > 0),
        categories: data.categories || [],
        industries: data.industries || [],
        topics: data.topics || []
      };
      setCatalogue(next);
      saveCatalogueCache(next);
    } catch (loadError) {
      if (requestId !== catalogueRequest.current) return;
      setError(loadError.message || 'Could not load the YouTube podcast catalogue.');
    } finally {
      if (requestId === catalogueRequest.current) setLoading(false);
    }
  }, []);

  async function searchYouTube(term) {
    const value = term.trim();
    if (!value) return;
    setRemote({ query: value, items: [], loading: true, error: '' });
    try {
      const response = await fetch(apiUrl(`/api/podcasts?q=${encodeURIComponent(value)}`));
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'YouTube search failed.');
      setRemote({ query: value, items: (data.items || []).map(withPodcastDimensions), loading: false, error: '' });
    } catch (searchError) {
      setRemote({ query: value, items: [], loading: false, error: searchError.message || 'YouTube search failed.' });
    }
  }

  useEffect(() => { savePodcastFilters(filters); }, [filters]);

  useEffect(() => {
    if (!hidden && !selectedId) loadCatalogue();
  }, [hidden, selectedId, loadCatalogue]);

  useEffect(() => { setCurrentPage(1); }, [filters.view, filters.dimension, filters.industries, filters.people, filters.topics, filters.industryId, filters.personName, filters.topicId, filters.sort, query, pageSize]);

  useEffect(() => {
    if (!filtersOpen) return undefined;
    const closeOnEscape = event => { if (event.key === 'Escape') setFiltersOpen(false); };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [filtersOpen]);

  useEffect(() => {
    if (searchOpen && !selectedId) searchInputRef.current?.focus();
  }, [searchOpen, selectedId]);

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
    if (target) return lookupWord(target.word, target.rect);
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

  function requestAnalysis(item, mode) {
    const key = `${item.id}:${mode}`;
    if (analyses[key]?.data || analyses[key]?.loading) return;
    if (activeAnalysisRequest.current?.key === key) return;
    const previous = activeAnalysisRequest.current;
    if (previous && previous.key !== key) previous.controller.abort();
    const controller = new AbortController();
    const requestId = ++analysisRequest.current;
    activeAnalysisRequest.current = { key, controller, requestId };
    const timeout = window.setTimeout(() => controller.abort(), 295000);
    setAnalyses(current => ({ ...current, [key]: { loading: true } }));
    (async () => {
      try {
        const response = await fetch(apiUrl('/api/podcast-summary'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            videoId: item.id,
            title: item.title,
            description: item.description,
            channel: item.channel,
            mode,
            geminiApiKey: getUserGeminiKey()
          }),
          signal: controller.signal
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.sections) throw new Error(data.error || 'Could not generate the analysis.');
        if (activeAnalysisRequest.current?.requestId !== requestId) return;
        activeAnalysisRequest.current = null;
        setAnalyses(current => ({ ...current, [key]: { data } }));
        persistAnalysis(key, data);
      } catch (analysisError) {
        if (activeAnalysisRequest.current?.requestId !== requestId) return;
        activeAnalysisRequest.current = null;
        const message = controller.signal.aborted || analysisError.name === 'TimeoutError'
          ? 'Gemini is taking too long to analyze this video. Please retry.'
          : analysisError.message || 'Could not generate the analysis.';
        setAnalyses(current => ({ ...current, [key]: { error: message } }));
      } finally {
        window.clearTimeout(timeout);
      }
    })();
  }

  function selectAnalysisMode(item, mode) {
    setActiveMode(mode);
    requestAnalysis(item, mode);
  }

  function openPodcast(item) {
    closePodcastDictionary();
    const previousState = window.history.state && typeof window.history.state === 'object' ? window.history.state : {};
    window.history.pushState({ ...previousState, onhPodcastDetail: `onh-podcast-${item.id}-${Date.now()}` }, '', window.location.href);
    setSelectedId(item.id);
    setActiveMode('');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function backToPodcasts() {
    closePodcastDictionary();
    setSelectedId('');
    setActiveMode('');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  useEffect(() => {
    if (!selectedId) return undefined;
    const historyKey = window.history.state?.onhPodcastDetail;
    if (!historyKey) return undefined;
    let returnedByPop = false;
    const handlePopState = event => {
      if (event.state?.onhPodcastDetail === historyKey) return;
      if (event.state?.onhAppTab && event.state.onhAppTab !== 'podcasts') return;
      returnedByPop = true;
      closePodcastDictionary();
      setSelectedId('');
      setActiveMode('');
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (!returnedByPop && window.history.state?.onhPodcastDetail === historyKey) window.history.back();
    };
  }, [selectedId]);

  function openFilters() {
    setDraftView(filters.view);
    setDraftSort(filters.sort);
    setDraftDimension(filters.dimension);
    setDraftIndustries(filters.industries);
    setDraftPeople(filters.people);
    setDraftTopics(filters.topics);
    setDraftIndustryId(filters.industryId);
    setDraftPersonName(filters.personName);
    setDraftTopicId(filters.topicId);
    setFiltersOpen(true);
  }

  function applyFilters() {
    const visibleIndustries = draftIndustries === null ? null : draftIndustries;
    const visibleTopics = draftTopics === null ? null : draftTopics;
    const visiblePeople = draftPeople === null ? null : draftPeople;
    setFilters({
      ...filters,
      view: draftView,
      dimension: section === 'people' ? 'people' : draftDimension,
      industries: visibleIndustries,
      people: visiblePeople,
      topics: visibleTopics,
      industryId: visibleIndustries && draftIndustryId !== 'all' && !visibleIndustries.includes(draftIndustryId) ? 'all' : draftIndustryId,
      personName: visiblePeople && draftPersonName !== 'all' && !visiblePeople.includes(draftPersonName) ? 'all' : draftPersonName,
      topicId: visibleTopics && draftTopicId !== 'all' && !visibleTopics.includes(draftTopicId) ? 'all' : draftTopicId,
      sort: draftSort
    });
    setFiltersOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  const needle = query.trim().toLowerCase();
  const allDiscoveryItems = useMemo(() => {
    const merged = [...catalogue.items];
    if (remote.items.length && remote.query === query.trim()) {
      const known = new Set(merged.map(item => item.id));
      remote.items.filter(item => isPodcastOrInterview(item) && !known.has(item.id)).forEach(item => merged.push(item));
    }
    return merged;
  }, [catalogue.items, remote, query]);
  const dateRangeCounts = Object.fromEntries(VIEWS.map(view => [
    view.id,
    allDiscoveryItems.filter(item => publishedWithinView(item.publishedAt, view.id)).length
  ]));
  const dateScopedItems = useMemo(() => {
    const now = Date.now();
    return allDiscoveryItems.filter(item => publishedWithinView(item.publishedAt, filters.view, now));
  }, [allDiscoveryItems, filters.view]);
  const peopleOptions = useMemo(() => {
    const counts = new Map();
    for (const item of allDiscoveryItems) for (const person of new Set(item.people || [])) {
      const key = String(person).trim();
      if (key && !counts.has(key)) counts.set(key, 0);
    }
    for (const item of dateScopedItems) for (const person of new Set(item.people || [])) {
      const key = String(person).trim();
      if (key) counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts].map(([name, count]) => ({ id: name, label: name, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [allDiscoveryItems, dateScopedItems]);
  const personGroupsByName = useMemo(() => {
    const groupsByName = new Map();
    for (const item of allDiscoveryItems) {
      const groups = podcastPersonGroupIds(item);
      for (const rawName of new Set(item.people || [])) {
        const name = String(rawName).trim();
        if (!name) continue;
        if (!groupsByName.has(name)) groupsByName.set(name, new Set());
        for (const groupId of groups) groupsByName.get(name).add(groupId);
      }
    }
    return groupsByName;
  }, [allDiscoveryItems]);
  const industryOptions = useMemo(() => PODCAST_INDUSTRIES.map(industry => ({
    ...industry,
    count: dateScopedItems.filter(item => (item.industryIds || []).includes(industry.id)).length
  })), [dateScopedItems]);
  const topicOptions = useMemo(() => PODCAST_CATEGORIES.map(topic => ({
    ...topic,
    count: dateScopedItems.filter(item => (item.topicIds || []).includes(topic.id)).length
  })), [dateScopedItems]);
  const allPersonIds = peopleOptions.map(person => person.id);
  const allIndustryIds = industryOptions.map(industry => industry.id);
  const allTopicIds = topicOptions.map(topic => topic.id);
  const visiblePeopleOptions = filters.people === null
    ? peopleOptions
    : peopleOptions.filter(person => filters.people.includes(person.id));
  const groupedPeopleItems = peopleOptions.flatMap(person => {
    const groups = personGroupsByName.get(person.id);
    const groupIds = groups?.size ? [...groups] : ['other'];
    return groupIds.map(groupId => ({
      ...person,
      group: PODCAST_PERSON_GROUPS.find(group => group.id === groupId)?.label || 'Other expertise'
    }));
  });
  const visibleIndustryOptions = filters.industries === null
    ? industryOptions
    : industryOptions.filter(industry => filters.industries.includes(industry.id));
  const visibleTopicOptions = filters.topics === null
    ? topicOptions
    : topicOptions.filter(topic => filters.topics.includes(topic.id));
  const filteredItems = useMemo(() => {
    const now = Date.now();
    const inWindow = item => publishedWithinView(item.publishedAt, filters.view, now);
    const matches = item => {
      if (!inWindow(item)) return false;
      const activeDimension = section === 'people' ? 'people' : filters.dimension;
      if (activeDimension === 'industry' && filters.industryId !== 'all' && !(item.industryIds || []).includes(filters.industryId)) return false;
      if (activeDimension === 'people') {
        if (filters.personName !== 'all' && !(item.people || []).includes(filters.personName)) return false;
      }
      if (activeDimension === 'topics' && filters.topicId !== 'all' && !(item.topicIds || []).includes(filters.topicId)) return false;
      if (needle && !`${item.title} ${item.channel} ${item.description} ${(item.people || []).join(' ')} ${(item.industryIds || []).map(id => PODCAST_INDUSTRIES.find(industry => industry.id === id)?.label || '').join(' ')} ${(item.topicIds || []).map(podcastCategoryLabel).join(' ')}`.toLowerCase().includes(needle)) return false;
      return true;
    };
    const list = allDiscoveryItems.filter(matches);
    if (filters.sort === 'relevance') {
      return list.sort((a, b) => relevanceScore(b, now) - relevanceScore(a, now));
    }
    return list.sort((a, b) => (Date.parse(b.publishedAt || '') || 0) - (Date.parse(a.publishedAt || '') || 0));
  }, [allDiscoveryItems, filters, needle, personGroupsByName, section]);

  const pageCount = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  useEffect(() => {
    if (currentPage > pageCount) setCurrentPage(pageCount);
  }, [currentPage, pageCount]);
  const safePage = Math.min(currentPage, pageCount);
  const visibleItems = filteredItems.slice((safePage - 1) * pageSize, safePage * pageSize);
  const pageButtonStart = Math.max(1, Math.min(safePage - Math.floor(PAGE_BUTTON_COUNT / 2), pageCount - PAGE_BUTTON_COUNT + 1));
  const pageButtonEnd = Math.min(pageCount, pageButtonStart + PAGE_BUTTON_COUNT - 1);
  const changePage = nextPage => {
    setCurrentPage(Math.max(1, Math.min(pageCount, nextPage)));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const selectedPodcast = catalogue.items.find(item => item.id === selectedId) || remote.items.find(item => item.id === selectedId);
  const showPeopleDirectoryOnly = section === 'people' && filters.personName === 'all';
  const activePeopleOptions = visiblePeopleOptions;
  const peopleFacetConfig = { all: 'All people', options: activePeopleOptions, selected: filters.personName };
  const discoveryTabs = filters.dimension === 'industry'
    ? visibleIndustryOptions.map(item => ({ id: item.id, label: item.label, count: item.count }))
    : filters.dimension === 'people'
      ? activePeopleOptions.map(item => ({ id: item.id, label: item.label, count: item.count }))
      : visibleTopicOptions.map(item => ({ id: item.id, label: item.label, count: item.count }));
  const activeFacetId = filters.dimension === 'industry' ? filters.industryId : filters.dimension === 'people' ? filters.personName : filters.topicId;
  const allFacetsSelected = activeFacetId === 'all';

  return <section className="podcasts-page ui" hidden={hidden} aria-labelledby={selectedPodcast ? 'podcastDetailTitle' : 'podcastsTitle'}>
    {!selectedPodcast && <header className="podcasts-header">
      <div><h1 id="podcastsTitle">{section === 'people' ? 'People & Experts' : 'Podcast Intelligence'}</h1><p>{section === 'people' ? 'Explore podcast conversations by the people shaping technology, science, business, healthcare and more.' : 'Long-form YouTube podcasts and interviews, discovered by industry, the people speaking, and the topics they discuss.'}</p></div>
    </header>}
    {!selectedPodcast && section !== 'people' && <nav className="research-subjects podcast-facet-tabs" aria-label="Podcast discovery tabs">
      <button type="button" className={`research-subject podcast-role-tab${allFacetsSelected ? ' is-active' : ''}`} aria-pressed={allFacetsSelected} onClick={() => setFilters(current => ({ ...current, industryId: 'all', personName: 'all', topicId: 'all' }))}>All podcasts</button>
      {discoveryTabs.map(tab => <button key={tab.id} type="button" className={`research-subject podcast-role-tab${activeFacetId === tab.id ? ' is-active' : ''}`} aria-pressed={activeFacetId === tab.id} onClick={() => setFilters(current => ({ ...current, industryId: current.dimension === 'industry' ? tab.id : current.industryId, personName: current.dimension === 'people' ? tab.id : current.personName, topicId: current.dimension === 'topics' ? tab.id : current.topicId }))}>{tab.label}{tab.count ? <small> {tab.count}</small> : null}</button>)}
      <button className={`research-subject research-filter-pill${filtersOpen ? ' is-active' : ''}`} type="button" onClick={() => filtersOpen ? setFiltersOpen(false) : openFilters()} aria-label={filtersOpen ? 'Close podcast filters' : 'Open podcast filters'} aria-expanded={filtersOpen} title="Podcast filters">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10m-7 6h4" /></svg>
      </button>
    </nav>}
    {!selectedPodcast && section === 'people' && <nav className="research-subjects podcast-facet-tabs" aria-label="Filter podcasts by people">
      <button type="button" className={`research-subject podcast-role-tab${peopleFacetConfig.selected === 'all' ? ' is-active' : ''}`} aria-pressed={peopleFacetConfig.selected === 'all'} onClick={() => setFilters(current => ({ ...current, personName: 'all' }))}>{peopleFacetConfig.all}</button>
      {peopleFacetConfig.options.map(option => <button key={option.id} type="button" className={`research-subject podcast-role-tab${peopleFacetConfig.selected === option.id ? ' is-active' : ''}`} aria-pressed={peopleFacetConfig.selected === option.id} onClick={() => setFilters(current => ({ ...current, personName: option.id }))}>{option.label}{option.count ? <small> {option.count}</small> : null}</button>)}
    </nav>}
    {!selectedPodcast && section === 'people' && <nav className="podcast-people-filter-row" aria-label="People and expert filters">
      <button className={`research-subject research-filter-pill${filtersOpen ? ' is-active' : ''}`} type="button" onClick={() => filtersOpen ? setFiltersOpen(false) : openFilters()} aria-label={filtersOpen ? 'Close people filters' : 'Open people filters'} aria-expanded={filtersOpen} title="People filters">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10m-7 6h4" /></svg>
      </button>
      {remote.loading && <span role="status">Searching YouTube for people and experts…</span>}
    </nav>}
    {!selectedPodcast && section === 'people' && <section className="podcast-people-directory" aria-label="People and experts">
      <div className="podcast-people-heading"><h2>{filters.personName === 'all' ? 'People in the catalogue' : `Podcasts featuring ${filters.personName}`}</h2>{filters.personName !== 'all' && <button type="button" onClick={() => setFilters(current => ({ ...current, personName: 'all' }))}>View all people</button>}</div>
      <form className="podcast-people-search" role="search" onSubmit={event => { event.preventDefault(); const name = personSearchDraft.trim(); if (!name) return; setQuery(name); setFilters(current => ({ ...current, dimension: 'people', industryId: 'all', topicId: 'all', personName: 'all' })); searchYouTube(name); }}>
        <input value={personSearchDraft} onChange={event => setPersonSearchDraft(event.target.value)} placeholder="Find a person, such as Sam Altman or Demis Hassabis" aria-label="Search YouTube podcasts by person" />
        <button className="btn primary" type="submit" disabled={!personSearchDraft.trim() || remote.loading}>{remote.loading ? 'Searching…' : 'Search YouTube'}</button>
      </form>
      {filters.personName === 'all' ? <div className="podcast-people-grid">
        {visiblePeopleOptions.map(person => <button className="podcast-person-card" type="button" key={person.id} onClick={() => { setFilters(current => ({ ...current, dimension: 'people', industryId: 'all', topicId: 'all', personName: person.id })); setCurrentPage(1); }}>
          <span className="podcast-person-avatar" aria-hidden="true">{person.label.split(/\s+/).map(part => part[0]).slice(0, 2).join('')}</span><span className="podcast-person-copy"><strong>{person.label}</strong><small>{person.count} {person.count === 1 ? 'podcast' : 'podcasts'}</small></span><span className="podcast-person-arrow" aria-hidden="true">›</span>
        </button>)}
        {!visiblePeopleOptions.length && !loading && <p className="podcasts-state">No people are selected. Open filters and choose the people you want to see.</p>}
      </div> : <p className="podcast-people-selection-note">Showing every matching conversation found in the YouTube catalogue.</p>}
    </section>}
    {selectedPodcast && <div className="podcast-detail-page" onTouchStart={handlePodcastTouchStart} onTouchMove={handlePodcastTouchMove} onTouchEnd={handlePodcastTouchEnd} onTouchCancel={clearDictionaryLongPress} onMouseUp={handlePodcastMouseUp} onContextMenu={handlePodcastContextMenu}>
      <div className="podcast-detail-topline">
        <button className="podcast-back-button" type="button" onClick={backToPodcasts} aria-label="Back to podcast list">← Back</button>
      </div>
      <h1 id="podcastDetailTitle" className="sr-only">Podcast details</h1>
      <section className="podcast-summary-panel" aria-labelledby="podcastAnalysisTitle">
        <div className="podcast-summary-panel-heading">
          <div>
            <h2 id="podcastAnalysisTitle">AI podcast analysis</h2>
            <p>Structured summary, questions and answers, topics, insights and technical concepts from the discussion.</p>
          </div>
        </div>
        <div className="podcast-summary-tabs" role="tablist" aria-label="Analysis type">
          {ANALYSIS_MODES.map(type => <button
            className={`podcast-summary-tab${activeMode === type.id ? ' is-active' : ''}`}
            key={type.id}
            id={`podcast-tab-${type.id}`}
            type="button"
            role="tab"
            aria-selected={activeMode === type.id}
            aria-controls="podcastAnalysisPanel"
            onClick={() => selectAnalysisMode(selectedPodcast, type.id)}
          ><span>{type.label}</span></button>)}
        </div>
        <div className={`podcast-summary-tabpanel${!activeMode || (analyses[`${selectedPodcast.id}:${activeMode}`]?.loading || analyses[`${selectedPodcast.id}:${activeMode}`]?.error) ? ' is-centered' : ''}`} id="podcastAnalysisPanel" role="tabpanel" aria-labelledby={activeMode ? `podcast-tab-${activeMode}` : undefined}>
          {!activeMode && <div className="podcast-summary-state podcast-summary-prompt">
            <span>Choose Questions &amp; answers here, or use the bottom dock to get a one-tap summary and ask Gemini follow-up questions.</span>
          </div>}
          {activeMode && analyses[`${selectedPodcast.id}:${activeMode}`]?.loading && <div className="podcast-summary-state" role="status"><span className="podcast-spinner podcast-spinner-large" aria-hidden="true" /><span>Gemini is watching the video and writing the analysis. Long episodes can take up to a minute.</span></div>}
          {activeMode && analyses[`${selectedPodcast.id}:${activeMode}`]?.error && <div className="podcast-summary-state podcasts-error" role="alert"><span>{analyses[`${selectedPodcast.id}:${activeMode}`].error}</span><button type="button" onClick={() => selectAnalysisMode(selectedPodcast, activeMode)}>Retry</button></div>}
          {activeMode && analyses[`${selectedPodcast.id}:${activeMode}`]?.data && <PodcastAnalysisResult data={analyses[`${selectedPodcast.id}:${activeMode}`].data} mode={activeMode} />}
        </div>
      </section>
      <PodcastAskGemini key={`ask-${selectedPodcast.id}`} item={selectedPodcast} />
      <dl className="podcast-detail-metadata" aria-label="Podcast details">
        <div><dt>Host</dt><dd>{podcastParticipant(selectedPodcast, 'host')}</dd></div>
        <div><dt>Guest / People</dt><dd>{selectedPodcast.people?.length ? selectedPodcast.people.join(', ') : podcastParticipant(selectedPodcast, 'guest')}</dd></div>
        <div><dt>Topics</dt><dd>{[...new Set([...(selectedPodcast.topicIds || []), ...(selectedPodcast.categories || [])])].map(podcastCategoryLabel).join(', ') || 'Not identified in video details'}</dd></div>
        <div><dt>Published</dt><dd>{formatPublishedAt(selectedPodcast.publishedAt)}</dd></div>
        <div><dt>Channel</dt><dd>{selectedPodcast.channel || 'Not listed'}</dd></div>
        <div className="podcast-detail-watch"><dt>Watch this video</dt><dd><a className="podcast-youtube-link" href={selectedPodcast.url} target="_blank" rel="noopener noreferrer" aria-label="Watch this video on YouTube" title="Watch this video on YouTube">
          <svg className="podcast-youtube-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8Z"/><path fill="#fff" d="m9.6 15.6 6.3-3.6-6.3-3.6v7.2Z"/></svg>
        </a></dd></div>
      </dl>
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
    {loading && <p className="note info research-refresh-progress" role="status" aria-live="polite">Discovering the latest YouTube podcasts and interviews…</p>}
    {error && <div className="podcasts-state podcasts-error" role="alert">{error}</div>}
    {!selectedPodcast && !showPeopleDirectoryOnly && !error && !loading && !catalogue.items.length && <div className="podcasts-state">No videos are in the local catalogue yet. Use refresh to run a discovery pass.</div>}
    {!selectedPodcast && !showPeopleDirectoryOnly && !loading && filteredItems.length === 0 && (catalogue.items.length > 0 || remote.items.length > 0) && <div className="podcasts-state">
      {needle ? <>No videos in the local catalogue match “{query}”. <button className="podcast-inline-action" type="button" disabled={remote.loading} onClick={() => searchYouTube(query)}>{remote.loading ? 'Searching YouTube…' : 'Search YouTube directly'}</button></> : filters.view === 'latest' ? 'No videos in the local catalogue match these filters.' : `No videos in the local catalogue were published in ${VIEWS.find(view => view.id === filters.view)?.label.toLowerCase() || 'this window'}.`}
    </div>}
    {!selectedPodcast && remote.error && <div className="podcasts-state podcasts-error" role="alert">{remote.error}</div>}
    {!selectedPodcast && !showPeopleDirectoryOnly && <div className="podcast-grid">
      {visibleItems.map(item => {
        const analysis = analyses[`${item.id}:analysis`] || analyses[`${item.id}:summary`] || analyses[`${item.id}:qa`];
        return <article className="podcast-card" key={item.id}>
          <button className="podcast-card-open" type="button" onClick={() => openPodcast(item)} aria-label={`Open podcast: ${item.title}`}>
            {item.thumbnail && <img className="podcast-thumbnail" src={item.thumbnail} alt="" loading="lazy" />}
            <span className="podcast-card-body">
              <span className="podcast-card-meta">
                <span className="podcast-category">{podcastCategoryLabel(item.category)}</span>
                <span className="podcast-published">{formatPublishedAt(item.publishedAt)}</span>
              </span>
              <strong>{item.title}</strong>
              <span className="podcast-channel">{item.channel}{item.durationText ? ` · ${item.durationText}` : ''}</span>
              {item.description && <span className="podcast-description">{item.description}</span>}
              <span className="podcast-card-footer">
                {item.stats?.views > 0 && <span className="podcast-chip">{formatCount(item.stats.views)} views</span>}
                {(item.industryIds || []).slice(0, 1).map(id => <span className="podcast-chip" key={`industry-${id}`}>{PODCAST_INDUSTRIES.find(industry => industry.id === id)?.label}</span>)}
                {(item.topicIds || item.categories || []).slice(0, 2).map(id => <span className="podcast-chip" key={`topic-${id}`}>{podcastCategoryLabel(id)}</span>)}
                {(item.people || []).slice(0, 1).map(name => <span className="podcast-chip" key={`person-${name}`}>{name}</span>)}
                <span className={`podcast-chip${analysis?.data ? ' is-ready' : ''}`}>{analysis?.data ? 'AI analysis ready' : 'AI analysis available'}</span>
              </span>
            </span>
          </button>
        </article>;
      })}
    </div>}
    {!selectedPodcast && !showPeopleDirectoryOnly && pageCount > 1 && <nav className="pagination podcast-pagination" aria-label="Podcast video pages">
      <label className="pagination-size">
        <span>Videos per page</span>
        <span className="pagination-select-wrap">
          <select value={pageSize} onChange={event => setPageSize(Number(event.target.value))} aria-label="Videos per page">
            {PAGE_SIZE_OPTIONS.map(size => <option key={size} value={size}>{size}</option>)}
          </select>
          <svg className="pagination-select-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
        </span>
      </label>
      <div className="pagination-controls">
        <button className="btn pagination-button pagination-prev" type="button" disabled={safePage <= 1} onClick={() => changePage(safePage - 1)} aria-label="Previous page">
          <span className="pagination-arrow" aria-hidden="true">‹</span><span className="pagination-button-label pagination-desktop-label">Previous</span><span className="pagination-button-label pagination-mobile-label">Prev</span>
        </button>
        {Array.from({ length: pageButtonEnd - pageButtonStart + 1 }, (_, index) => pageButtonStart + index).map(pageNumber => <button
          className={`btn pagination-button${pageNumber === safePage ? ' active' : ''}`}
          type="button"
          key={pageNumber}
          aria-current={pageNumber === safePage ? 'page' : undefined}
          aria-label={`Page ${pageNumber}`}
          onClick={() => changePage(pageNumber)}
        >{pageNumber}</button>)}
        <button className="btn pagination-button pagination-next" type="button" disabled={safePage >= pageCount} onClick={() => changePage(safePage + 1)} aria-label="Next page">
          <span className="pagination-button-label">Next</span><span className="pagination-arrow" aria-hidden="true">›</span>
        </button>
      </div>
      <span className="pagination-status" aria-live="polite">Page {safePage} of {pageCount}</span>
    </nav>}
    {!selectedPodcast && section !== 'people' && <form className={`research-search podcast-search${searchOpen ? ' is-open' : ''}`} role="search" onSubmit={event => {
      event.preventDefault();
      if (searchOpen) setQuery(searchDraft.trim());
    }}>
      <input
        ref={searchInputRef}
        type="search"
        inputMode="search"
        value={searchDraft}
        onChange={event => { setSearchDraft(event.target.value); if (!event.target.value) setQuery(''); }}
        placeholder="Search titles, channels and topics..."
        aria-label="Search podcasts"
      />
      {searchOpen && <button className="research-close" type="button" aria-label="Close podcast search" title="Close search" onClick={() => { setSearchOpen(false); setSearchDraft(''); setQuery(''); }}>
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </button>}
      {searchOpen && <RefreshButton inline refreshing={loading} itemLabel="podcasts" onRefresh={() => loadCatalogue(true)} />}
      <button className="btn primary research-submit" type={searchOpen ? 'submit' : 'button'} aria-label={searchOpen ? 'Search podcasts' : 'Open podcast search'} aria-expanded={searchOpen} title="Search podcasts" onClick={() => { if (!searchOpen) setSearchOpen(true); }}>
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.4 15.4 4.1 4.1" /></svg>
      </button>
    </form>}
    {filtersOpen && createPortal(
      <div className="filter-dialog-layer">
        <button className="filter-dialog-backdrop" type="button" aria-label="Cancel and close filters" onClick={() => setFiltersOpen(false)} />
        <section className="filter-dialog ui" role="dialog" aria-modal="true" aria-labelledby="podcastFilterTitle">
          <header className="filter-dialog-header">
            <div><h2 id="podcastFilterTitle">Podcast filters</h2><p>Choose a discovery dimension and narrow podcasts by industry, speaker, topic, date, or popularity.</p></div>
            <button className="filter-dialog-close" type="button" aria-label="Close filters" onClick={() => setFiltersOpen(false)}>×</button>
          </header>
          <div className="filter-dialog-fields">
            <label className="podcast-filter-field"><span>Published</span><select value={draftView} aria-label="Date range" onChange={event => {
              const nextView = event.target.value;
              const nextSort = nextView === 'latest' ? 'relevance' : 'newest';
              setDraftView(nextView);
              setDraftSort(nextSort);
              setFilters(current => ({ ...current, view: nextView, sort: nextSort }));
            }}>
              {VIEWS.map(view => <option key={view.id} value={view.id}>{view.id === 'latest' ? 'Latest (Trending)' : view.label} · {dateRangeCounts[view.id]}</option>)}
            </select></label>
            <label className="podcast-filter-field"><span>Order by</span><select value={draftSort} aria-label="Sort videos" onChange={event => setDraftSort(event.target.value)}>
              <option value="newest">Newest</option>
              <option value="relevance">Popular</option>
            </select></label>
            {section !== 'people' && <label className="podcast-filter-field"><span>Discover by</span><select value={draftDimension} aria-label="Discovery dimension" onChange={event => setDraftDimension(event.target.value)}>
              {PODCAST_DIMENSIONS.map(dimension => <option key={dimension.id} value={dimension.id}>{dimension.name}</option>)}
            </select></label>}
            {section !== 'people' && draftDimension === 'industry' && <MultiSelect id="podcastIndustries" label="Industries to show as tabs" items={industryOptions.map(industry => ({ id: industry.id, name: `${industry.label} (${industry.count})` }))} selected={draftIndustries === null ? allIndustryIds : draftIndustries} allText="Select all industries" allSelection={allIndustryIds} onChange={selected => setDraftIndustries(selected.length === allIndustryIds.length ? null : selected)} />}
            {(section === 'people' || draftDimension === 'people') && <MultiSelect id="podcastPeople" label="People to show as tabs" items={groupedPeopleItems.map(person => ({ id: person.id, name: `${person.label} (${person.count})`, group: person.group }))} selected={draftPeople === null ? allPersonIds : draftPeople} allText="Select all people" allSelection={allPersonIds} onChange={selected => setDraftPeople(selected.length === allPersonIds.length ? null : selected)} />}
            {section !== 'people' && draftDimension === 'topics' && <MultiSelect id="podcastTopics" label="Topics to show as tabs" items={topicOptions.map(topic => ({ id: topic.id, name: `${topic.label} (${topic.count})` }))} selected={draftTopics === null ? allTopicIds : draftTopics} allText="Select all topics" allSelection={allTopicIds} onChange={selected => setDraftTopics(selected.length === allTopicIds.length ? null : selected)} />}
          </div>
          <div className="filter-dialog-actions">
            <button className="btn filter-clear" type="button" onClick={() => { setDraftDimension(section === 'people' ? 'people' : 'industry'); setDraftIndustries(null); setDraftPeople(null); setDraftTopics(null); setDraftIndustryId('all'); setDraftPersonName('all'); setDraftTopicId('all'); setDraftView('latest'); setDraftSort('relevance'); }}>Clear filters</button>
            <button className="btn primary" type="button" onClick={applyFilters}>Show videos</button>
          </div>
        </section>
      </div>,
      document.body
    )}
  </section>;
}
