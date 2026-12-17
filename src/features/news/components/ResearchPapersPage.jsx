import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ArticleSummary from './ArticleSummary.jsx';
import { ArticleMenu, SaveArticleButton } from './NewsCard.jsx';
import RefreshButton from '../../../components/RefreshButton.jsx';
import { MultiSelect } from '../../preferences/FilterPanel.jsx';
import { createSharedArticleUrl } from '../../../shared/sharedArticle.js';
import { articleKey } from '../../../shared/storage.js';
import { apiUrl } from '../../../shared/apiBase.js';

const SUBJECTS = [
  { id: 'all', label: 'All research' },
  { id: 'health', label: 'Health' },
  { id: 'physics', label: 'Physics' },
  { id: 'biology', label: 'Biology' },
  { id: 'psychology', label: 'Psychology' },
  { id: 'philosophy', label: 'Philosophy' },
  { id: 'behavior', label: 'Human behavior' }
];
const PAGE_SIZE_OPTIONS = [10, 20, 30, 40, 50];
const DEFAULT_PAGE_SIZE = 20;
const PAGE_BUTTON_COUNT = 5;
const RESEARCH_CACHE_KEY = 'onh_research_results_v1';
const RESEARCH_VIEW_KEY = 'onh_research_view_v1';
// Session-scoped, like the News category: survives a refresh, resets on a fresh start.
const RESEARCH_SUBJECT_KEY = 'onh_research_subject';
// Mirrors the toggleable upstream repositories in api/research.mjs.
const RESEARCH_SOURCES = [
  { id: 'openalex', name: 'OpenAlex' },
  { id: 'arxiv', name: 'arXiv' },
  { id: 'europepmc', name: 'Europe PMC' },
  { id: 'biorxiv', name: 'bioRxiv' },
  { id: 'medrxiv', name: 'medRxiv' }
];
const ALL_RESEARCH_SOURCE_IDS = RESEARCH_SOURCES.map(source => source.id);
const RESEARCH_DATE_RANGES = [
  { id: 'latest', label: 'Latest' },
  { id: '24', label: 'Last 24 Hours' },
  { id: '168', label: 'Last 7 Days' },
  { id: '720', label: '1 Month' }
];
const RESEARCH_SUBJECT_ITEMS = SUBJECTS.map(item => ({ id: item.id, name: item.label }));
const ALL_RESEARCH_SUBJECT_IDS = SUBJECTS.map(item => item.id);

function readResearchCache() {
  try {
    const value = JSON.parse(window.localStorage.getItem(RESEARCH_CACHE_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeResearchCache(requestKey, result) {
  try {
    const cache = readResearchCache();
    cache[requestKey] = { ...result, savedAt: Date.now() };
    const recentEntries = Object.entries(cache)
      .sort((left, right) => (right[1]?.savedAt || 0) - (left[1]?.savedAt || 0))
      .slice(0, 12);
    window.localStorage.setItem(RESEARCH_CACHE_KEY, JSON.stringify(Object.fromEntries(recentEntries)));
  } catch {
    // Keep the in-memory research feed usable when browser storage is unavailable or full.
  }
}

function readSessionSubject() {
  try {
    const saved = window.sessionStorage.getItem(RESEARCH_SUBJECT_KEY);
    return SUBJECTS.some(item => item.id === saved) ? saved : 'all';
  } catch {
    return 'all';
  }
}

function writeSessionSubject(subject) {
  try {
    window.sessionStorage.setItem(RESEARCH_SUBJECT_KEY, subject);
  } catch {
    // Keep the research subject usable when browser storage is unavailable.
  }
}

function readResearchView() {
  try {
    const value = JSON.parse(window.localStorage.getItem(RESEARCH_VIEW_KEY) || '{}');
    const sources = Array.isArray(value?.sources)
      ? value.sources.filter(id => RESEARCH_SOURCES.some(source => source.id === id))
      : [];
    const visibleSubjects = Array.isArray(value?.visibleSubjects)
      ? value.visibleSubjects.filter(id => SUBJECTS.some(item => item.id === id))
      : [];
    return {
      subject: readSessionSubject(),
      query: typeof value?.query === 'string' ? value.query.slice(0, 180) : '',
      sources: sources.length ? sources : ALL_RESEARCH_SOURCE_IDS.slice(),
      visibleSubjects: visibleSubjects.length ? visibleSubjects : ALL_RESEARCH_SUBJECT_IDS.slice(),
      range: RESEARCH_DATE_RANGES.some(item => item.id === value?.range) ? value.range : 'latest'
    };
  } catch {
    return { subject: readSessionSubject(), query: '', sources: ALL_RESEARCH_SOURCE_IDS.slice(), visibleSubjects: ALL_RESEARCH_SUBJECT_IDS.slice(), range: 'latest' };
  }
}

function writeResearchView(query, sources, visibleSubjects, range) {
  try {
    window.localStorage.setItem(RESEARCH_VIEW_KEY, JSON.stringify({ query, sources, visibleSubjects, range }));
  } catch {
    // Keep the research view usable when browser storage is unavailable.
  }
}

function researchRequestKey(category, query, sourcesKey = '', range = '') {
  return `${category}\u0000${query}\u0000${sourcesKey}\u0000${range}`;
}

async function fetchResearchPapers(category, query, signal, forceRefresh = false, filters = {}) {
  const params = new URLSearchParams({ category, limit: '30' });
  if (query) params.set('q', query);
  // Only a real subset is sent; "all sources" stays the API default.
  if (Array.isArray(filters.sources) && filters.sources.length && filters.sources.length < RESEARCH_SOURCES.length) {
    params.set('sources', filters.sources.join(','));
  }
  if (filters.range && filters.range !== 'latest') params.set('range', filters.range);
  if (forceRefresh) params.set('refresh', '1');
  const response = await fetch(apiUrl(`/api/research?${params}`), { signal });
  let payload = {};
  try { payload = await response.json(); } catch {}
  if (!response.ok) throw new Error(payload.error || 'Could not load research papers.');
  return payload;
}

function formatDate(value) {
  if (!value) return 'Date unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }).format(date);
}

function articleForPaper(paper) {
  return {
    kind: 'research',
    link: paper.url,
    title: paper.title,
    pub: paper.source,
    cats: paper.categories || [],
    date: paper.date ? Date.parse(paper.date) || undefined : undefined,
    summary: paper.abstract || '',
    img: '',
    researchPaper: paper
  };
}

function savedArticleToPaper(article) {
  // Handle new cats structure (primary + tags) or old array format
  const allCats = article.cats && typeof article.cats === 'object' && article.cats.primary
    ? [article.cats.primary, ...(article.cats.tags || [])]
    : (Array.isArray(article.cats) ? article.cats : []);
  return article.researchPaper || {
    id: article.link,
    title: article.title,
    authors: article.authors || [],
    date: article.date ? new Date(article.date).toISOString().slice(0, 10) : '',
    abstract: article.summary || '',
    source: article.pub || 'Research repository',
    recordType: article.recordType || 'Research article',
    categories: allCats,
    doi: article.doi || '',
    url: article.link,
    pdfUrl: article.pdfUrl || '',
    openAccess: Boolean(article.openAccess)
  };
}

function PaperCard({ paper, savedArticles, readKeys, canSave, onSave, onToggleRead, onRequireLogin }) {
  const article = paper.article || articleForPaper(paper);
  const saved = savedArticles.some(item => articleKey(item) === articleKey(article));
  const read = readKeys.has(articleKey(article));
  const authors = paper.authors?.slice(0, 4).join(', ');
  const moreAuthors = (paper.authors?.length || 0) > 4 ? ' et al.' : '';
  const [notice, setNotice] = useState('');
  const [noticePosition, setNoticePosition] = useState('top');
  const [confirmUnsave, setConfirmUnsave] = useState(false);

  function showNotice(message, position = 'top') {
    setNoticePosition(position);
    setNotice(message);
    window.setTimeout(() => setNotice(''), 1800);
  }

  function toggleSaved() {
    if (!canSave) {
      onRequireLogin?.('Sign in to save this research paper.');
      return;
    }
    if (saved) {
      setConfirmUnsave(true);
      return;
    }
    savePaper();
  }

  function savePaper() {
    onSave?.(article);
    showNotice(saved ? 'Removed from your Library' : 'Saved to your Library', 'bottom');
  }

  async function sharePaper() {
    try {
      const url = createSharedArticleUrl(article);
      if (navigator.share) {
        try {
          await navigator.share({ title: article.title, text: `${article.title} - One News Hub`, url });
          return;
        } catch (error) {
          if (error?.name === 'AbortError') return;
        }
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const copyField = document.createElement('textarea');
        copyField.value = url;
        copyField.setAttribute('readonly', '');
        copyField.style.position = 'fixed';
        copyField.style.opacity = '0';
        document.body.append(copyField);
        copyField.select();
        const copied = document.execCommand('copy');
        copyField.remove();
        if (!copied) throw new Error('Clipboard access is unavailable.');
      }
      showNotice('One News Hub link copied');
    } catch {
      showNotice('Could not share this research paper');
    }
  }

  function toggleRead() {
    if (!canSave) {
      onRequireLogin?.('Sign in to mark research papers as read.');
      return;
    }
    onToggleRead?.(article);
    showNotice(read ? 'Marked as unread' : 'Marked as read');
  }

  function openPaper(event) {
    if (event.target.closest('.article-menu-wrap,.research-card-actions,.research-paper-links,a,button')) return;
    window.open(paper.url, '_blank', 'noopener,noreferrer');
  }

  return (
    <article
      className={`research-paper-card${read ? ' is-read' : ''}`}
      data-link={paper.url}
      tabIndex="0"
      onClick={openPaper}
      onKeyDown={event => {
        if ((event.key === 'Enter' || event.key === ' ') && event.target === event.currentTarget) {
          event.preventDefault();
          window.open(paper.url, '_blank', 'noopener,noreferrer');
        }
      }}
    >
      <ArticleMenu read={canSave && read} onToggleRead={toggleRead} onShare={sharePaper} />
      <div className="research-paper-meta">
        <span>{paper.source}</span>
        <span className={paper.recordType === 'Preprint' ? 'research-preprint-badge' : 'research-record-badge'}>{paper.recordType}</span>
        <time dateTime={paper.date || undefined}>{formatDate(paper.date)}</time>
      </div>
      <h2><a href={paper.url} target="_blank" rel="noopener noreferrer">{paper.title}</a></h2>
      {authors && <p className="research-paper-authors">{authors}{moreAuthors}</p>}
      {paper.abstract && <p className="research-paper-abstract">{paper.abstract}</p>}
      {paper.categories?.length > 0 && <div className="research-paper-categories">{paper.categories.slice(0, 3).map(category => <span key={category}>{category}</span>)}</div>}
      <div className="research-paper-links">
        {paper.doi && <a className="research-doi" href={`https://doi.org/${paper.doi}`} target="_blank" rel="noopener noreferrer">DOI</a>}
      </div>
      <div className="research-card-actions ui">
        <SaveArticleButton saved={canSave && saved} onClick={toggleSaved} />
        <ArticleSummary article={article} canSummarize={canSave} onRequireLogin={onRequireLogin} />
      </div>
      {notice && <div className={`card-feedback${noticePosition === 'bottom' ? ' card-feedback-bottom' : ''}`} role="status" aria-live="polite">{notice}</div>}
      {confirmUnsave && createPortal(
        <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget) setConfirmUnsave(false); }}>
          <section className="auth-dialog account-confirm-dialog library-unsave-confirm" role="alertdialog" aria-modal="true" aria-labelledby="researchUnsaveTitle" aria-describedby="researchUnsaveDescription">
            <button className="auth-close" type="button" aria-label="Cancel removing paper" onClick={() => setConfirmUnsave(false)}>×</button>
            <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true">R</div><h2 id="researchUnsaveTitle">Remove from Library?</h2></div>
            <p className="auth-intro" id="researchUnsaveDescription">Are you sure you want to remove this paper from your Library?</p>
            <div className="account-confirm-actions">
              <button className="btn" type="button" onClick={() => setConfirmUnsave(false)}>Cancel</button>
              <button className="btn primary" type="button" onClick={() => { setConfirmUnsave(false); savePaper(); }}>Remove</button>
            </div>
          </section>
        </div>,
        document.body
      )}
    </article>
  );
}

export default function ResearchPapersPage({ hidden = false, enabled = true, refreshOnMount = false, mode = 'browse', savedArticles = [], readKeys = new Set(), canSave = false, onSave, onToggleRead, onRequireLogin }) {
  const libraryMode = mode === 'library';
  const titleId = libraryMode ? 'librarySectionTitle' : 'researchTitle';
  const persistentCache = useRef(null);
  if (persistentCache.current === null) persistentCache.current = readResearchCache();
  const cachedEntries = persistentCache.current;
  const initialView = useRef(null);
  if (initialView.current === null) initialView.current = readResearchView();
  const [subject, setSubject] = useState(initialView.current.subject);
  const [draftQuery, setDraftQuery] = useState(initialView.current.query);
  const [query, setQuery] = useState(initialView.current.query);
  const [enabledSources, setEnabledSources] = useState(() => initialView.current.sources);
  const [visibleSubjects, setVisibleSubjects] = useState(() => initialView.current.visibleSubjects);
  const [dateRange, setDateRange] = useState(() => initialView.current.range);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draftSources, setDraftSources] = useState(enabledSources);
  const [draftVisibleSubjects, setDraftVisibleSubjects] = useState(visibleSubjects);
  const [draftRange, setDraftRange] = useState(dateRange);
  const [papersBySubject, setPapersBySubject] = useState(() => Object.fromEntries(Object.entries(cachedEntries).map(([key, value]) => [key, value?.papers || []])));
  const [unavailableBySubject, setUnavailableBySubject] = useState(() => Object.fromEntries(Object.entries(cachedEntries).map(([key, value]) => [key, value?.unavailable || []])));
  const [errorsBySubject, setErrorsBySubject] = useState({});
  const [subjectLoading, setSubjectLoading] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshProgress, setRefreshProgress] = useState({ completed: 0, total: SUBJECTS.length });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [searchOpen, setSearchOpen] = useState(false);
  const initialRefreshPending = useRef(refreshOnMount);
  const initialRefreshStarted = useRef(false);
  const fetchedKeys = useRef(new Set(Object.keys(cachedEntries)));
  const inFlightKeys = useRef(new Set());
  const requestControllers = useRef(new Map());
  const refreshGeneration = useRef(0);
  const sourceKey = enabledSources.slice().sort().join(',');
  const researchFilters = { sources: enabledSources, range: dateRange };
  const currentRequestKey = researchRequestKey(subject, query, sourceKey, dateRange);
  const currentRequestKeyRef = useRef(currentRequestKey);
  currentRequestKeyRef.current = currentRequestKey;
  const loading = subjectLoading || refreshingAll;
  const papers = papersBySubject[currentRequestKey] || [];
  const error = errorsBySubject[currentRequestKey] || '';

  useEffect(() => () => requestControllers.current.forEach(controller => controller.abort()), []);

  useEffect(() => {
    if (searchOpen) document.querySelector('.research-search input')?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (!libraryMode) {
      writeResearchView(query, enabledSources, visibleSubjects, dateRange);
      writeSessionSubject(subject);
    }
  }, [subject, query, enabledSources, visibleSubjects, dateRange, libraryMode]);

  // The active subject must always be one of the visible tabs — if the filter
  // hides it, fall back to the first visible subject.
  useEffect(() => {
    if (!visibleSubjects.includes(subject)) setSubject(visibleSubjects[0] || 'all');
  }, [visibleSubjects, subject]);

  useEffect(() => {
    if (!enabled || libraryMode || initialRefreshPending.current) {
      return undefined;
    }
    const requestKey = researchRequestKey(subject, query, sourceKey, dateRange);
    if (fetchedKeys.current.has(requestKey)) {
      setSubjectLoading(false);
      return undefined;
    }
    if (inFlightKeys.current.has(requestKey)) {
      const activeController = requestControllers.current.get(requestKey);
      if (activeController && !activeController.signal.aborted) {
        setSubjectLoading(true);
        return undefined;
      }
      // React Strict Mode can abort an in-flight request during its development
      // effect replay. Clear that stale entry so the replay can start a fresh one.
      inFlightKeys.current.delete(requestKey);
      requestControllers.current.delete(requestKey);
    }
    const controller = new AbortController();
    requestControllers.current.set(requestKey, controller);
    inFlightKeys.current.add(requestKey);
    setSubjectLoading(true);
    setErrorsBySubject(current => ({ ...current, [requestKey]: '' }));
    setPage(1);

    fetchResearchPapers(subject, query, controller.signal, false, researchFilters)
      .then(payload => {
        const result = { papers: payload.papers || [], unavailable: payload.unavailable || [] };
        setPapersBySubject(current => ({ ...current, [requestKey]: result.papers }));
        setUnavailableBySubject(current => ({ ...current, [requestKey]: result.unavailable }));
        writeResearchCache(requestKey, result);
      })
      .catch(requestError => {
        if (requestError.name !== 'AbortError') {
          setErrorsBySubject(current => ({ ...current, [requestKey]: requestError.message || 'Could not load research papers.' }));
        }
      })
      .finally(() => {
        if (requestControllers.current.get(requestKey) === controller) {
          requestControllers.current.delete(requestKey);
          inFlightKeys.current.delete(requestKey);
          if (!controller.signal.aborted) fetchedKeys.current.add(requestKey);
          if (currentRequestKey === requestKey) setSubjectLoading(false);
        }
      });
  }, [subject, query, sourceKey, dateRange, enabled, libraryMode]);

  async function refreshAllResearch() {
    if (libraryMode) return;
    const generation = ++refreshGeneration.current;
    const refreshQuery = query;
    const requestKeys = SUBJECTS.map(item => researchRequestKey(item.id, refreshQuery, sourceKey, dateRange));
    requestControllers.current.forEach(controller => controller.abort());
    requestControllers.current.clear();
    inFlightKeys.current.clear();
    setSubjectLoading(false);
    setRefreshingAll(true);
    setRefreshProgress({ completed: 0, total: SUBJECTS.length });
    setPage(1);
    setErrorsBySubject(current => {
      const next = { ...current };
      requestKeys.forEach(key => { next[key] = ''; });
      return next;
    });

    const results = await Promise.allSettled(SUBJECTS.map(async item => {
      const requestKey = researchRequestKey(item.id, refreshQuery, sourceKey, dateRange);
      const controller = new AbortController();
      requestControllers.current.set(requestKey, controller);
      inFlightKeys.current.add(requestKey);
      try {
        const payload = await fetchResearchPapers(item.id, refreshQuery, controller.signal, true, researchFilters);
        if (generation === refreshGeneration.current) {
          const result = { papers: payload.papers || [], unavailable: payload.unavailable || [] };
          setPapersBySubject(current => ({ ...current, [requestKey]: result.papers }));
          setUnavailableBySubject(current => ({ ...current, [requestKey]: result.unavailable }));
          setErrorsBySubject(current => ({ ...current, [requestKey]: '' }));
          writeResearchCache(requestKey, result);
          fetchedKeys.current.add(requestKey);
        }
        return { key: requestKey, ok: true };
      } catch (requestError) {
        if (requestError.name !== 'AbortError' && generation === refreshGeneration.current) {
          fetchedKeys.current.add(requestKey);
          setErrorsBySubject(current => ({ ...current, [requestKey]: requestError.message || 'Could not load research papers.' }));
        }
        return { key: requestKey, ok: false };
      } finally {
        if (requestControllers.current.get(requestKey) === controller) {
          requestControllers.current.delete(requestKey);
          inFlightKeys.current.delete(requestKey);
        }
        if (generation === refreshGeneration.current) {
          setRefreshProgress(current => ({ ...current, completed: current.completed + 1 }));
        }
      }
    }));

    if (generation === refreshGeneration.current) {
      const successCount = results.filter(result => result.status === 'fulfilled' && result.value.ok).length;
      if (!successCount) {
        const requestKey = researchRequestKey(subject, refreshQuery, sourceKey, dateRange);
        setErrorsBySubject(current => ({
          ...current,
          [requestKey]: 'Research sources are temporarily unavailable. Please try again.'
        }));
      }
      setSubjectLoading(inFlightKeys.current.has(currentRequestKeyRef.current));
      setRefreshingAll(false);
      setRefreshProgress(null);
    }
  }

  useEffect(() => {
    if (!refreshOnMount || libraryMode || initialRefreshStarted.current) return undefined;
    // Defer until after mount so StrictMode's development cleanup can cancel
    // the first scheduled refresh before it starts.
    const timer = window.setTimeout(() => {
      initialRefreshStarted.current = true;
      initialRefreshPending.current = false;
      void refreshAllResearch();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [enabled, libraryMode, refreshOnMount]);

  const displayedPapers = libraryMode
    ? savedArticles.filter(article => article.kind === 'research').map(article => ({ ...savedArticleToPaper(article), article }))
    : papers;
  const pageCount = Math.ceil(displayedPapers.length / pageSize);
  const currentPage = Math.min(page, Math.max(1, pageCount));
  const visiblePapers = displayedPapers.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const firstPage = Math.max(1, Math.min(currentPage - Math.floor(PAGE_BUTTON_COUNT / 2), pageCount - PAGE_BUTTON_COUNT + 1));
  const lastPage = Math.min(pageCount, firstPage + PAGE_BUTTON_COUNT - 1);

  function changePage(nextPage) {
    setPage(nextPage);
    document.getElementById(titleId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function openResearchFilters() {
    setDraftSources(enabledSources);
    setDraftVisibleSubjects(visibleSubjects);
    setDraftRange(dateRange);
    setFiltersOpen(true);
  }

  function applyResearchFilters() {
    if (!draftSources.length || !draftVisibleSubjects.length) return;
    setEnabledSources(draftSources);
    setVisibleSubjects(draftVisibleSubjects);
    if (!draftVisibleSubjects.includes(subject)) setSubject(draftVisibleSubjects[0]);
    setDateRange(draftRange);
    setFiltersOpen(false);
  }

  useEffect(() => {
    if (!filtersOpen) return undefined;
    const closeOnEscape = event => {
      if (event.key === 'Escape') setFiltersOpen(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [filtersOpen]);

  return (
    <section className="research-page ui" hidden={hidden} aria-labelledby={titleId}>
      {!libraryMode && <header className="research-page-header">
        <div>
          <h1 id={titleId}>Research Papers</h1>
          <p>Explore open research and follow links to the paper source.</p>
        </div>
      </header>}

      {!libraryMode && <form className={`research-search${searchOpen ? ' is-open' : ''}`} role="search" onSubmit={event => {
        event.preventDefault();
        if (!searchOpen) return;
        const nextQuery = draftQuery.trim();
        if (nextQuery !== query) setQuery(nextQuery);
      }}>
        <input type="text" inputMode="search" value={draftQuery} onChange={event => setDraftQuery(event.target.value)} placeholder="Search research papers…" aria-label="Search research papers" />
        {searchOpen && <button className="research-close" type="button" aria-label="Close research search" title="Close search" onClick={() => setSearchOpen(false)}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>}
        {searchOpen && <RefreshButton inline refreshing={loading} itemLabel="research papers" onRefresh={refreshAllResearch} />}
        <button className="btn primary research-submit" type={searchOpen ? 'submit' : 'button'} aria-label={searchOpen ? 'Search research papers' : 'Open research search'} aria-expanded={searchOpen} title="Search research papers" disabled={searchOpen && loading} onClick={() => { if (!searchOpen) setSearchOpen(true); }}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.4 15.4 4.1 4.1" /></svg>
        </button>
      </form>}

      {!libraryMode && <nav className="research-subjects" aria-label="Research subjects">
        {SUBJECTS.filter(item => visibleSubjects.includes(item.id)).map(item => <button
          className={`research-subject${subject === item.id ? ' is-active' : ''}`}
          key={item.id}
          type="button"
          aria-pressed={subject === item.id}
          onClick={() => setSubject(item.id)}
        >{item.label}</button>)}
        <button
          className={`research-subject research-filter-pill${filtersOpen ? ' is-active' : ''}`}
          type="button"
          aria-label={filtersOpen ? 'Close research filters' : 'Open research filters'}
          title="Filters"
          aria-expanded={filtersOpen}
          onClick={() => filtersOpen ? setFiltersOpen(false) : openResearchFilters()}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10m-7 6h4" /></svg>
        </button>
      </nav>}

      {!libraryMode && refreshingAll && refreshProgress && <p className="note info research-refresh-progress" role="status" aria-live="polite">Updating research… {refreshProgress.completed}/{refreshProgress.total} categories checked</p>}
      {!libraryMode && loading && !refreshingAll && papers.length === 0 && <div className="research-state" role="status">Loading research papers…</div>}
      {!libraryMode && error && papers.length > 0 && <p className="research-source-note" role="status">Showing available papers. Some sources could not be refreshed.</p>}
      {!libraryMode && !loading && papers.length === 0 && <div className="research-state">
        <h2>{error ? 'Research is temporarily unavailable' : 'No papers found'}</h2>
        <p>{error ? 'Please try refreshing in a moment.' : 'Try another search or subject.'}</p>
        {error && <button className="btn" type="button" onClick={refreshAllResearch}>Refresh papers</button>}
      </div>}
      {libraryMode && displayedPapers.length === 0 && <div className="research-state"><h2>No saved research yet</h2><p>Use the save button on any research paper to add it to this section of your Library.</p></div>}
      {displayedPapers.length > 0 && <div className="research-paper-grid">
        {visiblePapers.map(paper => <PaperCard
          paper={paper}
          key={paper.id || paper.url}
          savedArticles={savedArticles}
          readKeys={readKeys}
          canSave={canSave}
          onSave={onSave}
          onToggleRead={onToggleRead}
          onRequireLogin={onRequireLogin}
        />)}
      </div>}
      {pageCount > 1 && <nav className="pagination research-pagination" aria-label="Research paper pages">
        <label className="pagination-size">
          <span>Papers per page</span>
          <span className="pagination-select-wrap">
            <select value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}>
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
      {!libraryMode && loading && papers.length > 0 && <p className="research-source-note" role="status">Updating papers…</p>}
      {!libraryMode && <p className="research-disclaimer">Research records link to their original repositories or publishers. Preprints are not necessarily peer reviewed.</p>}
      {filtersOpen && createPortal(
        <div className="filter-dialog-layer">
          <button className="filter-dialog-backdrop" type="button" aria-label="Cancel and close filters" onClick={() => setFiltersOpen(false)} />
          <section className="filter-dialog ui" role="dialog" aria-modal="true" aria-labelledby="researchFilterTitle">
            <header className="filter-dialog-header">
              <div><h2 id="researchFilterTitle">Research filters</h2><p>Choose the sources, subjects and date range.</p></div>
              <button className="filter-dialog-close" type="button" aria-label="Close filters" onClick={() => setFiltersOpen(false)}>×</button>
            </header>
            <div className="filter-dialog-fields">
              <MultiSelect
                id="ddResearchSources"
                label="Select Sources"
                items={RESEARCH_SOURCES}
                selected={draftSources}
                allText="Select All"
                allSelection={ALL_RESEARCH_SOURCE_IDS}
                onChange={setDraftSources}
              />
              <MultiSelect
                id="ddResearchSubjects"
                label="Select Categories"
                items={RESEARCH_SUBJECT_ITEMS}
                selected={draftVisibleSubjects}
                allText="Select All"
                allSelection={ALL_RESEARCH_SUBJECT_IDS}
                onChange={setDraftVisibleSubjects}
              />
              <select value={draftRange} aria-label="Date range" onChange={event => setDraftRange(event.target.value)}>
                {RESEARCH_DATE_RANGES.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </div>
            <div className="filter-dialog-actions">
              <button className="btn filter-clear" type="button" onClick={() => { setDraftSources(ALL_RESEARCH_SOURCE_IDS.slice()); setDraftVisibleSubjects(ALL_RESEARCH_SUBJECT_IDS.slice()); setDraftRange('latest'); }}>Clear filters</button>
              <button className="btn primary" type="button" disabled={!draftSources.length || !draftVisibleSubjects.length} onClick={applyResearchFilters}>Show papers</button>
            </div>
          </section>
        </div>,
        document.body
      )}
    </section>
  );
}
