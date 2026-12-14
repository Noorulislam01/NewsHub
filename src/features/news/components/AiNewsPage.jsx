import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import NewsGrid from './NewsGrid.jsx';
import RefreshButton from '../../../components/RefreshButton.jsx';
import { MultiSelect } from '../../preferences/FilterPanel.jsx';
import { useNewsFeed } from '../useNewsFeed.js';
import { AI_SOURCES, AI_SOURCE_IDS } from '../newsSources.js';

const AI_DATE_RANGES = [
  { id: 'latest', label: 'Latest News' },
  { id: '24', label: 'Last 24 Hours' },
  { id: '48', label: 'Last 48 Hours' },
  { id: '168', label: 'Last 7 Days' }
];
const ALL_AI_SOURCE_IDS = AI_SOURCE_IDS.slice();
const AI_VIEW_KEY = 'onh_ai_view_v3';

function readAiView() {
  try {
    const value = JSON.parse(window.localStorage.getItem(AI_VIEW_KEY) || '{}');
    const sources = Array.isArray(value?.sources)
      ? value.sources.filter(id => ALL_AI_SOURCE_IDS.includes(id))
      : [];
    return {
      sources: sources.length ? sources : ALL_AI_SOURCE_IDS.slice(),
      range: AI_DATE_RANGES.some(item => item.id === value?.range) ? value.range : 'latest'
    };
  } catch {
    return { sources: ALL_AI_SOURCE_IDS.slice(), range: 'latest' };
  }
}

/** Standalone AI news section: it reuses the news feed pipeline over the dedicated AI sources. */
export default function AiNewsPage({ hidden = false, savedArticles = [], readKeys = new Set(), canSave = false, onSave, onToggleRead, onRequireLogin }) {
  const initialView = useRef(null);
  if (initialView.current === null) initialView.current = readAiView();
  const [enabledSources, setEnabledSources] = useState(initialView.current.sources);
  const [dateRange, setDateRange] = useState(initialView.current.range);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draftSources, setDraftSources] = useState(enabledSources);
  const [draftRange, setDraftRange] = useState(dateRange);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchDraft, setSearchDraft] = useState('');
  const [query, setQuery] = useState('');
  const searchInputRef = useRef(null);

  const aiPreferences = useMemo(() => ({ papers: enabledSources, cats: ['All News'], range: dateRange }), [enabledSources, dateRange]);
  // The second argument disables writing the shared category session key so this
  // feed never overwrites the main News category selection.
  const feed = useNewsFeed(aiPreferences, query, savedArticles, false, false);

  useEffect(() => {
    try {
      window.localStorage.setItem(AI_VIEW_KEY, JSON.stringify({ sources: enabledSources, range: dateRange }));
    } catch {
      // Keep the AI view usable when browser storage is unavailable.
    }
  }, [enabledSources, dateRange]);

  // Load the first time this section is opened, and again only when the source set or date
  // range changes. Re-opening the section reuses what is already loaded instead of fetching
  // again, so the feed refreshes on demand, on the first visit, and on a full page reload.
  const loadedPreferences = useRef(null);
  useEffect(() => {
    if (hidden || loadedPreferences.current === aiPreferences) return;
    loadedPreferences.current = aiPreferences;
    feed.reload(true, aiPreferences);
  }, [hidden, aiPreferences, feed.reload]);

  useEffect(() => {
    if (!filtersOpen) return undefined;
    const closeOnEscape = event => {
      if (event.key === 'Escape') setFiltersOpen(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [filtersOpen]);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  function openFilters() {
    setDraftSources(enabledSources);
    setDraftRange(dateRange);
    setFiltersOpen(true);
  }

  function applyFilters() {
    if (!draftSources.length) return;
    setEnabledSources(draftSources);
    setDateRange(draftRange);
    setFiltersOpen(false);
  }

  return (
    <section className="research-page ai-news-page ui" hidden={hidden} aria-labelledby="aiNewsTitle">
      <header className="research-page-header">
        <div>
          <h1 id="aiNewsTitle">AI News</h1>
          <p>Artificial intelligence coverage from {AI_SOURCES.length} dedicated AI sources.</p>
        </div>
        <div className="ai-news-toolbar">
          <button
            className={`research-subject research-filter-pill${filtersOpen ? ' is-active' : ''}`}
            type="button"
            aria-label={filtersOpen ? 'Close AI news filters' : 'Open AI news filters'}
            title="AI filters"
            aria-expanded={filtersOpen}
            onClick={() => filtersOpen ? setFiltersOpen(false) : openFilters()}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10m-7 6h4" /></svg>
          </button>
        </div>
      </header>

      <form className={`research-search${searchOpen ? ' is-open' : ''}`} role="search" onSubmit={event => {
        event.preventDefault();
        if (!searchOpen) return;
        setQuery(searchDraft.trim());
      }}>
        <input
          ref={searchInputRef}
          type="text"
          inputMode="search"
          value={searchDraft}
          onChange={event => setSearchDraft(event.target.value)}
          placeholder="Search AI news..."
          aria-label="Search AI news"
        />
        {searchOpen && <button className="research-close" type="button" aria-label="Close AI news search" title="Close search" onClick={() => setSearchOpen(false)}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>}
        {searchOpen && <RefreshButton inline refreshing={feed.loading} itemLabel="AI news" onRefresh={() => feed.reload(true)} />}
        <button className="btn primary research-submit" type={searchOpen ? 'submit' : 'button'} aria-label={searchOpen ? 'Search AI news' : 'Open AI news search'} aria-expanded={searchOpen} title="Search AI news" disabled={searchOpen && feed.loading} onClick={() => { if (!searchOpen) setSearchOpen(true); }}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.4 15.4 4.1 4.1" /></svg>
        </button>
      </form>

      {feed.loading && feed.loadingMessage && <p className="note info research-refresh-progress" role="status" aria-live="polite">{feed.loadingMessage}</p>}

      <div className="grid" id="aiNewsGrid">
        <NewsGrid
          groups={feed.groups}
          resetKey={`${enabledSources.join(',')}|${dateRange}|${query}`}
          totalArticles={feed.totalArticles}
          loading={feed.loading}
          savedArticles={savedArticles}
          readArticleKeys={readKeys}
          canSave={canSave}
          onSave={onSave}
          onRequireLogin={onRequireLogin}
          onToggleRead={onToggleRead}
          onRefresh={() => feed.reload(true)}
          scrollElementId="aiNewsGrid"
          emptyTitle="No AI news found"
          emptyMessage="Try widening the date range or choosing more AI sources in the filter."
        />
      </div>

      {filtersOpen && createPortal(
        <div className="filter-dialog-layer">
          <button className="filter-dialog-backdrop" type="button" aria-label="Cancel and close filters" onClick={() => setFiltersOpen(false)} />
          <section className="filter-dialog ui" role="dialog" aria-modal="true" aria-labelledby="aiFilterTitle">
            <header className="filter-dialog-header">
              <div><h2 id="aiFilterTitle">AI news filters</h2><p>Choose the AI sources and date range.</p></div>
              <button className="filter-dialog-close" type="button" aria-label="Close filters" onClick={() => setFiltersOpen(false)}>×</button>
            </header>
            <div className="filter-dialog-fields">
              <MultiSelect
                id="ddAiSources"
                label="Select AI Sources"
                items={AI_SOURCES}
                selected={draftSources}
                allText="Select All"
                allSelection={ALL_AI_SOURCE_IDS}
                onChange={setDraftSources}
              />
              <select value={draftRange} aria-label="Date range" onChange={event => setDraftRange(event.target.value)}>
                {AI_DATE_RANGES.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </div>
            <div className="filter-dialog-actions">
              <button className="btn filter-clear" type="button" onClick={() => { setDraftSources(ALL_AI_SOURCE_IDS.slice()); setDraftRange('latest'); }}>Clear filters</button>
              <button className="btn primary" type="button" disabled={!draftSources.length} onClick={applyFilters}>Show AI news</button>
            </div>
          </section>
        </div>,
        document.body
      )}
    </section>
  );
}
