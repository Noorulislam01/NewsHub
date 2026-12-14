import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { classifyArticle } from './classification.js';
import { createNewsService } from './newsService.js';
import { AI_SOURCE_IDS, CATEGORIES, SOURCES } from './newsSources.js';
import { storage } from '../../shared/storage.js';

const STOP_WORDS = new Set('the a an of to in on for and or at by with is are was be as from after over says said new how why what who will its it this that into amid'.split(' '));
const ACTIVE_CATEGORY_KEY = 'inh_active_category';
// Sentinel value for the dedicated AI pill; it is not a real category.
const AI_PILL = '__ai__';
const MAX_CONCURRENT_SOURCES = 4;
const cache = storage;

function getSessionCategory() {
  try {
    return window.sessionStorage.getItem(ACTIVE_CATEGORY_KEY);
  } catch {
    return null;
  }
}

function setSessionCategory(category) {
  try {
    if (category) window.sessionStorage.setItem(ACTIVE_CATEGORY_KEY, category);
    else window.sessionStorage.removeItem(ACTIVE_CATEGORY_KEY);
  } catch {
    // Keep category selection usable when browser storage is unavailable.
  }
}

function tokens(title) {
  return new Set(String(title || '').toLowerCase().replace(/[^a-z0-9\u0900-\u097f ]/g, ' ').split(/\s+/).filter(word => word.length > 2 && !STOP_WORDS.has(word)));
}

function similarity(left, right) {
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection++;
  const union = left.size + right.size - intersection;
  return union ? intersection / union : 0;
}

function groupStories(articles) {
  const groups = [];
  const groupsByToken = new Map();
  for (const article of articles) {
    const articleTokens = tokens(article.title);
    const candidates = new Set();
    if (articleTokens.size >= 4) {
      for (const token of articleTokens) {
        for (const group of groupsByToken.get(token) || []) candidates.add(group);
      }
    }
    let match = null;
    for (const group of [...candidates].sort((left, right) => left.order - right.order)) {
      if (group.main.pub === article.pub || group.others.some(other => other.pub === article.pub)) continue;
      if (similarity(group.tokens, articleTokens) >= 0.6) {
        match = group;
        break;
      }
    }
    if (match) match.others.push(article);
    else {
      const group = { main: article, others: [], tokens: articleTokens, order: groups.length };
      groups.push(group);
      for (const token of articleTokens) {
        if (!groupsByToken.has(token)) groupsByToken.set(token, new Set());
        groupsByToken.get(token).add(group);
      }
    }
  }
  return groups.map(({ main, others }) => ({ main, others }));
}

function categoryButtons(articles, preferences, activeCategory, showingSaved, aiMode) {
  if (showingSaved) return [];
  const selected = preferences.cats.filter(category => category !== 'All News');
  let categories = selected;
  if (!selected.length) {
    const hours = preferences.range === 'latest' ? 0 : Number(preferences.range);
    const now = Date.now();
    const available = new Set();
    articles
      .filter(article => (aiMode ? AI_SOURCE_IDS.includes(article.pid) : preferences.papers.includes(article.pid)) && (!hours || (article.date && now - article.date <= hours * 36e5)))
      .forEach(article => {
        // Get all categories (primary + tags) for category availability
        const allCats = article.cats && typeof article.cats === 'object' && article.cats.primary
          ? [article.cats.primary, ...(article.cats.tags || [])]
          : (Array.isArray(article.cats) ? article.cats : []);
        allCats.forEach(category => {
          if (CATEGORIES.includes(category) && category !== 'All News') available.add(category);
        });
      });
    categories = CATEGORIES.filter(category => available.has(category));
  }
  const showReset = !selected.length || selected.length > 1;
  return [
    { label: 'AI', value: AI_PILL, ai: true, active: aiMode },
    ...(showReset ? [{ label: selected.length ? 'All selected' : 'All News', value: '', active: !aiMode && activeCategory === null }] : []),
    ...categories.map(category => ({
      label: category,
      value: category,
      active: !aiMode && (activeCategory === category || (!activeCategory && selected.length === 1))
    }))
  ];
}

export function useNewsFeed(preferences, search, savedArticles, initiallyShowingSaved = false) {
  const preferencesRef = useRef(preferences);
  const requestId = useRef(0);
  const initialLoadStarted = useRef(false);
  const activeRef = useRef(false);
  const newsService = useRef(null);
  const updatedRef = useRef('never');
  const [articles, setArticles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadingMessage, setLoadingMessage] = useState('');
  const [notes, setNotes] = useState([]);
  const [feedStatus, setFeedStatus] = useState({ loaded: '0', updated: 'never' });
  const [activeCategory, setActiveCategory] = useState(() => {
    const saved = typeof window !== 'undefined' ? getSessionCategory() : null;
    const selectedCategories = preferences.cats.filter(category => category !== 'All News');
    return CATEGORIES.includes(saved) && (!selectedCategories.length || selectedCategories.includes(saved))
      ? saved
      : null;
  });
  const [showingSaved, setShowingSaved] = useState(initiallyShowingSaved);
  const [aiMode, setAiModeState] = useState(false);
  const aiModeRef = useRef(false);

  preferencesRef.current = preferences;
  newsService.current ||= createNewsService({ cache, getRange: () => preferencesRef.current.range });

  useEffect(() => {
    setSessionCategory(activeCategory);
  }, [activeCategory]);

  const reload = useCallback(async (force = false, nextPreferences) => {
    const id = ++requestId.current;
    const currentPreferences = nextPreferences || preferencesRef.current;
    preferencesRef.current = currentPreferences;
    const sources = aiModeRef.current
      ? SOURCES.filter(source => AI_SOURCE_IDS.includes(source.id))
      : SOURCES.filter(source => currentPreferences.papers.includes(source.id));
    const bySource = {};
    let articleUpdateFrame = 0;
    let updated = updatedRef.current;
    setNotes([]);
    setLoading(true);
    setLoadingMessage('');

    const appendNote = (message, info = false) => setNotes(current => [...current, { id: `${Date.now()}-${Math.random()}`, message, info }]);
    const commitArticles = () => {
      articleUpdateFrame = 0;
      if (id !== requestId.current || !activeRef.current) return;
      setArticles(sources.flatMap(source => bySource[source.id] || []));
    };
    const updateArticles = () => {
      if (!articleUpdateFrame) articleUpdateFrame = window.requestAnimationFrame(commitArticles);
    };
    const tagArticles = (source, items) => items.map(article => ({
      ...article,
      pid: source.id,
      pub: source.name,
      cats: classifyArticle(article)
    }));
    // Helper to get all categories for an article (primary + tags)
    const getAllCategories = (article) => {
      if (!article.cats) return [];
      if (typeof article.cats === 'object' && article.cats.primary) {
        return [article.cats.primary, ...(article.cats.tags || [])];
      }
      // Fallback for old format (array)
      return Array.isArray(article.cats) ? article.cats : [];
    };

    if (!sources.length) {
      setArticles([]);
      setFeedStatus({ loaded: '0', updated });
      appendNote('Select at least one newspaper, then press Show News.', true);
      setLoading(false);
      return;
    }

    if (!navigator.onLine) appendNote('You appear to be offline. Showing cached news where available.', true);

    // Show the last fetched set immediately, then replace/update it as each feed finishes.
    for (const source of sources) {
      const previous = cache.get(`inh_c_${source.id}`, null);
      if (Array.isArray(previous?.items)) bySource[source.id] = tagArticles(source, previous.items);
    }
    updateArticles();

    let succeeded = 0;
    let finished = 0;
    setFeedStatus({ loaded: `0/${sources.length}`, updated });
    setLoadingMessage(`Updating news… 0/${sources.length} sources checked`);

    const loadSource = async source => {
      try {
        const result = await newsService.current.loadSource(source, force);
        if (id !== requestId.current || !activeRef.current) return;
        bySource[source.id] = tagArticles(source, result.items);
        succeeded++;
        if (result.stale) console.warn(`${source.name} feed refresh failed; showing cached stories.`, result.err);
        else {
          updated = new Date().toLocaleTimeString('en-IN');
          updatedRef.current = updated;
        }
      } catch (error) {
        if (id !== requestId.current || !activeRef.current) return;
        console.warn(`${source.name} feed could not be loaded:`, error?.message || 'network error');
      }
      if (id !== requestId.current || !activeRef.current) return;
      finished++;
      updateArticles();
      setFeedStatus({ loaded: `${succeeded}/${sources.length}`, updated });
      setLoadingMessage(`Updating news… ${finished}/${sources.length} sources checked`);
    };

    let nextSource = 0;
    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_SOURCES, sources.length) },
      async () => {
        while (nextSource < sources.length) {
          if (id !== requestId.current || !activeRef.current) return;
          const source = sources[nextSource++];
          await loadSource(source);
        }
      }
    );
    await Promise.all(workers);

    if (id !== requestId.current || !activeRef.current) return;
    if (articleUpdateFrame) {
      window.cancelAnimationFrame(articleUpdateFrame);
      articleUpdateFrame = 0;
      setArticles(sources.flatMap(source => bySource[source.id] || []));
    }
    if (!succeeded) console.warn('All selected news feeds failed to refresh; cached stories remain visible where available.');
    setLoadingMessage('');
    setLoading(false);
  }, []);

  // Enter or leave the dedicated AI view. Leaving only filters the already
  // loaded articles, so a full re-fetch is not needed until the next refresh.
  const setAiMode = useCallback(value => {
    aiModeRef.current = value;
    setAiModeState(value);
  }, []);

  // The AI pill loads every AI-dedicated feed, regardless of the reader's
  // source selection, then shows them latest-first.
  const showAiNews = useCallback(() => {
    aiModeRef.current = true;
    setAiModeState(true);
    setActiveCategory(null);
    reload(false);
  }, [reload]);

  useEffect(() => {
    activeRef.current = true;
    if (!initialLoadStarted.current) {
      initialLoadStarted.current = true;
      const sources = SOURCES.filter(source => preferencesRef.current.papers.includes(source.id));
      let cachedSources = 0;
      let mostRecentCache = 0;
      const cachedArticles = sources.flatMap(source => {
        const previous = cache.get(`inh_c_${source.id}`, null);
        if (!Array.isArray(previous?.items)) return [];
        cachedSources++;
        mostRecentCache = Math.max(mostRecentCache, Number(previous.t) || 0);
        return previous.items.map(article => ({
          ...article,
          pid: source.id,
          pub: source.name,
          cats: classifyArticle(article)
        }));
      });
      setArticles(cachedArticles);
      setFeedStatus({
        loaded: `${cachedSources}/${sources.length}`,
        updated: mostRecentCache ? new Date(mostRecentCache).toLocaleTimeString('en-IN') : 'never'
      });
      setLoading(false);
    }
    return () => { activeRef.current = false; };
  }, [reload]);

  useEffect(() => {
    const onOffline = () => setNotes(current => [...current, { id: `offline-${Date.now()}`, message: 'You are offline. Showing last loaded results.', info: true }]);
    window.addEventListener('offline', onOffline);
    return () => window.removeEventListener('offline', onOffline);
  }, []);

  const selectedArticles = useMemo(() => {
    if (showingSaved) return savedArticles;
    const hours = preferences.range === 'latest' ? 0 : Number(preferences.range);
    const now = Date.now();
    if (aiMode) {
      return articles
        .filter(article => AI_SOURCE_IDS.includes(article.pid))
        .filter(article => !hours || (article.date && now - article.date <= hours * 36e5))
        .sort((left, right) => (right.date || 0) - (left.date || 0));
    }
    const categories = preferences.cats.filter(category => category !== 'All News');
    return articles
      .filter(article => preferences.papers.includes(article.pid))
      .filter(article => {
        if (!categories.length) return true;
        // Check if article matches any selected category (primary or tags)
        const allCats = article.cats && typeof article.cats === 'object' && article.cats.primary
          ? [article.cats.primary, ...(article.cats.tags || [])]
          : (Array.isArray(article.cats) ? article.cats : []);
        return allCats.some(category => categories.includes(category));
      })
      .filter(article => !hours || (article.date && now - article.date <= hours * 36e5))
      .sort((left, right) => (right.date || 0) - (left.date || 0));
  }, [articles, preferences, showingSaved, savedArticles, aiMode]);

  const visibleArticles = useMemo(() => {
    if (showingSaved) return selectedArticles;
    const query = search.trim().toLowerCase();
    return selectedArticles
      .filter(article => {
        if (aiMode || !activeCategory) return true;
        // Check if article matches active category (primary or tags)
        const allCats = article.cats && typeof article.cats === 'object' && article.cats.primary
          ? [article.cats.primary, ...(article.cats.tags || [])]
          : (Array.isArray(article.cats) ? article.cats : []);
        return allCats.includes(activeCategory);
      })
      .filter(article => !query || `${article.title} ${article.summary}`.toLowerCase().includes(query));
  }, [selectedArticles, search, activeCategory, showingSaved, aiMode]);

  const groups = useMemo(() => groupStories(visibleArticles), [visibleArticles]);
  const allSelectedGroups = useMemo(() => groupStories(selectedArticles), [selectedArticles]);
  const categoryNav = useMemo(() => categoryButtons(articles, preferences, activeCategory, showingSaved, aiMode), [articles, preferences, activeCategory, showingSaved, aiMode]);

  return {
    articles,
    groups,
    allSelectedGroups,
    totalArticles: articles.length,
    loading,
    loadingMessage,
    notes,
    feedStatus,
    categoryNav,
    activeCategory,
    setActiveCategory,
    showingSaved,
    setShowingSaved,
    aiMode,
    setAiMode,
    showAiNews,
    reload
  };
}
