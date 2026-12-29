import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import NewsGrid from './features/news/components/NewsGrid.jsx';
import BriefingAsk from './features/news/components/BriefingAsk.jsx';
import FilterPanel from './features/preferences/FilterPanel.jsx';
import AppHeader from './components/AppHeader.jsx';
import BottomNavigation from './components/BottomNavigation.jsx';
import RefreshButton from './components/RefreshButton.jsx';
import ToolsPage from './components/ToolsPage.jsx';
import AskNewsPage from './features/news/components/AskNewsPage.jsx';
import ResearchPapersPage from './features/news/components/ResearchPapersPage.jsx';
import AiNewsPage from './features/news/components/AiNewsPage.jsx';
import BooksPage from './features/books/BooksPage.jsx';
import PodcastsPage from './features/podcasts/PodcastsPage.jsx';
import { loadPreferences, savePreferences } from './features/preferences/preferences.js';
import { CATEGORIES, DEFAULT_PAPERS, GENERAL_SOURCES } from './features/news/newsSources.js';
import { useSavedArticles } from './features/library/useSavedArticles.js';
import { useReadArticles } from './features/library/useReadArticles.js';
import { useSavedChats } from './features/library/useSavedChats.js';
import { useNewsFeed } from './features/news/useNewsFeed.js';
import AuthDialog from './features/auth/components/AuthDialog.jsx';
import { useAuth } from './features/auth/AuthProvider.jsx';
import { readSharedArticle } from './shared/sharedArticle.js';
import { isNativeApp, readPendingIncomingDocument, subscribeToIncomingPdf } from './shared/incomingPdf.js';
import { applySystemBarBackground } from './shared/systemBars.js';
import { App as CapacitorApp } from '@capacitor/app';

const CATEGORY_NAV_SCROLL_KEY = 'inh_category_nav_scroll';
const ACTIVE_TAB_STORAGE_KEY = 'onh_active_tab';
const NEWS_VIEW_STORAGE_KEY = 'onh_news_view';
const VALID_APP_TABS = new Set(['home', 'research', 'books', 'podcasts', 'ask', 'library']);

function readActiveTab() {
  if (readSharedArticle()) return 'home';
  try {
    const storedTab = window.sessionStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
    return VALID_APP_TABS.has(storedTab) ? storedTab : 'home';
  } catch {
    return 'home';
  }
}

// The News tab shows either the main feed ('news') or the AI feed ('ai'). This is kept
// separate from the active tab so the choice survives switching to another section, and
// it lives in session storage so a fresh app start always begins on News.
function readNewsView() {
  try {
    return window.sessionStorage.getItem(NEWS_VIEW_STORAGE_KEY) === 'ai' ? 'ai' : 'news';
  } catch {
    return 'news';
  }
}

function isResearchArticle(article) {
  return article?.kind === 'research';
}

// Tracks how many saved items each Library section had when it was last opened,
// so a tab can show a dot only while it holds items the reader hasn't seen.
const LIBRARY_SEEN_COUNTS_KEY = 'onh_library_seen_counts_v1';

function readLibrarySeenCounts() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(LIBRARY_SEEN_COUNTS_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** React owns the application UI and news feed lifecycle. */
function NewsHubApp({ startupDocument = null }) {
  const [preferences, setPreferences] = useState(loadPreferences);
  const [draftPreferences, setDraftPreferences] = useState(preferences);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // A native PDF/EPUB handoff opens straight in the Books tab, never News first.
  const [activeTab, setActiveTab] = useState(() => startupDocument ? 'books' : readActiveTab());
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [bookReaderOpen, setBookReaderOpen] = useState(Boolean(startupDocument));
  const [incomingPdf, setIncomingPdf] = useState(() => startupDocument
    ? { id: `handoff-${Date.now()}`, ...startupDocument }
    : null);
  const startupRefreshPolicy = useRef(null);
  if (startupRefreshPolicy.current === null) {
    const navigationType = window.performance?.getEntriesByType?.('navigation')?.[0]?.type;
    const browserReload = navigationType === 'reload';
    startupRefreshPolicy.current = {
      news: !browserReload || activeTab === 'home',
      research: !browserReload || activeTab === 'research'
    };
  }

  useEffect(() => {
    if (!accountMenuOpen) return undefined;
    const closeOnEscape = event => {
      if (event.key === 'Escape') setAccountMenuOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [accountMenuOpen]);
  const [newsSearchOpen, setNewsSearchOpen] = useState(false);
  const [newsSearchDraft, setNewsSearchDraft] = useState('');
  const [newsSearch, setNewsSearch] = useState('');
  const [librarySection, setLibrarySection] = useState('news');
  const [libraryBookCount, setLibraryBookCount] = useState(0);
  // The in-app reader hides the app chrome whether the book was opened from the Books tab
  // or from the Books section inside the Library.
  const readerIsVisible = bookReaderOpen && (activeTab === 'books' || (activeTab === 'library' && librarySection === 'books'));
  const [sourceNavigation, setSourceNavigation] = useState(null);
  const [installAvailable, setInstallAvailable] = useState(false);
  const [authDialogOpen, setAuthDialogOpen] = useState(false);
  const [authDialogMode, setAuthDialogMode] = useState('signin');
  const [authDialogPrompt, setAuthDialogPrompt] = useState('');
  const [activeChat, setActiveChat] = useState(null);
  const [askStoryGroup, setAskStoryGroup] = useState(null);
  const [sharedArticle, setSharedArticle] = useState(readSharedArticle);
  const [newsView, setNewsView] = useState(() => (sharedArticle ? 'news' : readNewsView()));
  const [chatSession, setChatSession] = useState(0);
  const installPrompt = useRef(null);
  const initialNewsRefreshStarted = useRef(false);
  const categoryNavRef = useRef(null);
  const newsSearchInputRef = useRef(null);
  const categoryNavRestored = useRef(false);
  // Distinguishes a single tap on the News tab (open News) from a double tap (toggle AI).
  const newsTabTapTimer = useRef(null);
  const homeScrollPosition = useRef(0);
  const restoreHomeScroll = useRef(false);
  const researchScrollPosition = useRef(0);
  const restoreResearchScroll = useRef(false);
  const booksScrollPosition = useRef(0);
  const restoreBooksScroll = useRef(false);
  const auth = useAuth();
  const library = useSavedArticles(auth);
  const chats = useSavedChats(auth);
  const readLibrary = useReadArticles();
  const { savedArticles } = library;
  const savedNewsArticles = savedArticles.filter(article => !isResearchArticle(article) && article?.kind !== 'book');
  const savedResearchArticles = savedArticles.filter(isResearchArticle);
  const savedNewsGroups = savedNewsArticles.map(main => ({ main, others: [] }));
  const feed = useNewsFeed(preferences, newsSearch, savedArticles, activeTab === 'library');
  const [librarySeenCounts, setLibrarySeenCounts] = useState(readLibrarySeenCounts);
  const libraryCounts = { news: savedNewsArticles.length, research: savedResearchArticles.length, books: libraryBookCount };
  const libraryNewCounts = {
    news: Math.max(0, libraryCounts.news - (Number(librarySeenCounts.news) || 0)),
    research: Math.max(0, libraryCounts.research - (Number(librarySeenCounts.research) || 0)),
    books: Math.max(0, libraryCounts.books - (Number(librarySeenCounts.books) || 0))
  };
  // Opening a Library section marks everything currently in it as seen; the badge
  // disappears and only returns when the count grows past this point again.
  useEffect(() => {
    if (activeTab !== 'library') return;
    setLibrarySeenCounts(current => {
      if ((Number(current[librarySection]) || 0) === libraryCounts[librarySection]) return current;
      const next = { ...current, [librarySection]: libraryCounts[librarySection] };
      try { window.localStorage.setItem(LIBRARY_SEEN_COUNTS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
      return next;
    });
  }, [activeTab, librarySection, libraryCounts.news, libraryCounts.research, libraryCounts.books]);
  useEffect(() => {
    if (!startupRefreshPolicy.current.news || initialNewsRefreshStarted.current) return;
    initialNewsRefreshStarted.current = true;
    feed.reload(true);
  }, [feed.reload]);
  useEffect(() => {
    if (newsSearchOpen) newsSearchInputRef.current?.focus();
  }, [newsSearchOpen]);
  useLayoutEffect(() => {
    const nav = categoryNavRef.current;
    if (!nav || !feed.categoryNav.length || categoryNavRestored.current) return;
    try {
      const savedScroll = Number(window.sessionStorage.getItem(CATEGORY_NAV_SCROLL_KEY));
      if (Number.isFinite(savedScroll)) nav.scrollLeft = savedScroll;
    } catch {
      // Session storage can be unavailable in restricted browser contexts.
    }
    categoryNavRestored.current = true;
  }, [feed.categoryNav.length]);

  useLayoutEffect(() => {
    if (activeTab !== 'home' || !restoreHomeScroll.current) return;
    const previousPosition = homeScrollPosition.current;
    window.scrollTo({ top: previousPosition, behavior: 'auto' });
    restoreHomeScroll.current = false;
  }, [activeTab]);

  useLayoutEffect(() => {
    if (activeTab !== 'books' || !restoreBooksScroll.current) return;
    window.scrollTo({ top: booksScrollPosition.current, behavior: 'auto' });
    restoreBooksScroll.current = false;
  }, [activeTab]);

  useLayoutEffect(() => {
    if (activeTab !== 'research' || !restoreResearchScroll.current) return;
    const previousPosition = researchScrollPosition.current;
    window.scrollTo({ top: previousPosition, behavior: 'auto' });
    restoreResearchScroll.current = false;
  }, [activeTab]);

  useLayoutEffect(() => {
    if (activeTab !== 'home' || sharedArticle) return undefined;
    let previousRestoration = 'auto';
    try {
      previousRestoration = window.history.scrollRestoration;
      window.history.scrollRestoration = 'manual';
    } catch {
      // Fall back to explicitly scrolling to the top if unsupported.
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
    const frame = window.requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: 'auto' }));
    return () => {
      window.cancelAnimationFrame(frame);
      try {
        window.history.scrollRestoration = previousRestoration;
      } catch {
        // Ignore unsupported history restoration controls.
      }
    };
  }, []);

  useEffect(() => {
    const nav = categoryNavRef.current;
    if (!nav) return undefined;
    const saveScroll = () => {
      try {
        window.sessionStorage.setItem(CATEGORY_NAV_SCROLL_KEY, String(nav.scrollLeft));
      } catch {
        // Session storage can be unavailable in restricted browser contexts.
      }
    };
    nav.addEventListener('scroll', saveScroll, { passive: true });
    window.addEventListener('pagehide', saveScroll);
    return () => {
      saveScroll();
      nav.removeEventListener('scroll', saveScroll);
      window.removeEventListener('pagehide', saveScroll);
    };
  }, []);

  const closeAuthDialog = useCallback(() => {
    setAuthDialogOpen(false);
    setAuthDialogPrompt('');
    auth.clearPasswordRecovery();
  }, [auth.clearPasswordRecovery]);

  useEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
    document.documentElement.dataset.font = preferences.font;
    document.documentElement.dataset.size = preferences.size;
    savePreferences(preferences);
    applySystemBarBackground(preferences.theme);
  }, [preferences]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(ACTIVE_TAB_STORAGE_KEY, activeTab);
    } catch {
      // Keep navigation usable when browser storage is unavailable.
    }
  }, [activeTab]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(NEWS_VIEW_STORAGE_KEY, newsView);
    } catch {
      // Keep the view usable when browser storage is unavailable.
    }
  }, [newsView]);

  useEffect(() => () => {
    if (newsTabTapTimer.current) window.clearTimeout(newsTabTapTimer.current);
  }, []);

  // A PDF/EPUB opened from the phone's file manager while the app is running arrives as
  // a native event; switch to the Books tab so the reader in BooksPage opens it.
  useEffect(() => subscribeToIncomingPdf(pdf => {
    setIncomingPdf({ id: `${Date.now()}-${pdf.name}`, ...pdf });
    setActiveTab('books');
  }), []);

  // Android's hardware/gesture back button is never delivered to the WebView, so route it
  // to the app's own history navigation. Opening a book or a book folder pushes a history
  // entry that closes on popstate, so going back closes those views. When the current entry
  // is not one of them there is nothing to return to, so the app exits instead.
  useEffect(() => {
    if (!isNativeApp()) return undefined;
    let cancelled = false;
    let listener;
    CapacitorApp.addListener('backButton', () => {
      const state = window.history.state;
      const hasAppView = Boolean(state && (state.onhBookReader || state.onhBookFolder));
      if (hasAppView) window.history.back();
      else CapacitorApp.exitApp();
    }).then(handle => {
      if (cancelled) handle.remove();
      else listener = handle;
    });
    return () => {
      cancelled = true;
      listener?.remove?.();
    };
  }, []);

  useEffect(() => {
    document.body.classList.toggle('filters-open', filtersOpen);
    return () => document.body.classList.remove('filters-open');
  }, [filtersOpen]);

  useEffect(() => {
    if (!auth.passwordRecovery) return;
    setAuthDialogMode('recovery');
    setAuthDialogOpen(true);
    auth.clearPasswordRecovery();
  }, [auth.passwordRecovery, auth.clearPasswordRecovery]);

  useEffect(() => {
    const onBeforeInstall = event => {
      event.preventDefault();
      installPrompt.current = event;
      setInstallAvailable(true);
    };
    const onInstalled = () => {
      installPrompt.current = null;
      setInstallAvailable(false);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    if (import.meta.env.PROD && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  function changePreferences(next) {
    setDraftPreferences(next);
  }

  function clearFilters() {
    const defaults = { ...draftPreferences, papers: [...DEFAULT_PAPERS], cats: ['All News'], range: 'latest' };
    changePreferences(defaults);
  }

  function openFilters() {
    setDraftPreferences(preferences);
    setFiltersOpen(true);
  }

  function cancelFilters() {
    setDraftPreferences(preferences);
    setFiltersOpen(false);
  }

  function applyFilters() {
    setActiveTab('home');
    setSourceNavigation(null);
    setFiltersOpen(false);
    feed.setShowingSaved(false);
    feed.setActiveCategory(null);
    setPreferences(draftPreferences);
    feed.reload(true, draftPreferences);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function requireLogin(message = '') {
    setAuthDialogMode('signin');
    setAuthDialogPrompt(message);
    setAuthDialogOpen(true);
  }

  function openPasswordChange() {
    setAuthDialogMode('recovery');
    setAuthDialogPrompt('');
    setAuthDialogOpen(true);
  }

  function rememberHomeScroll() {
    if (activeTab === 'home' && !filtersOpen) homeScrollPosition.current = window.scrollY;
  }

  function rememberCurrentSectionScroll() {
    if (activeTab === 'home') rememberHomeScroll();
    if (activeTab === 'research') researchScrollPosition.current = window.scrollY;
    if (activeTab === 'books') booksScrollPosition.current = window.scrollY;
  }

  function navigate(action) {
    rememberCurrentSectionScroll();
    setSourceNavigation(null);
    if (action === 'home') {
      const alreadyOnHome = activeTab === 'home';
      restoreHomeScroll.current = !alreadyOnHome;
      if (alreadyOnHome) {
        homeScrollPosition.current = 0;
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
      setActiveTab('home');
      setFiltersOpen(false);
      feed.setShowingSaved(false);
    } else if (action === 'filters') {
      setActiveTab('home');
      openFilters();
    } else if (action === 'saved' && auth.user) {
      setActiveTab('library');
      setFiltersOpen(false);
      feed.setShowingSaved(true);
    } else if (action === 'saved') {
      setActiveTab('home');
      requireLogin('Sign in to view your library.');
    } else if (action === 'account') {
      requireLogin();
    }
    if (action !== 'home') window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // The News tab keeps the News feed as its default view. A single tap opens News,
  // while a quick double tap flips to the AI feed (and a double tap again flips back).
  // The first tap is held briefly so it can be cancelled once a second tap arrives.
  function handleNewsTab() {
    if (newsTabTapTimer.current) {
      window.clearTimeout(newsTabTapTimer.current);
      newsTabTapTimer.current = null;
      toggleNewsView();
      return;
    }
    newsTabTapTimer.current = window.setTimeout(() => {
      newsTabTapTimer.current = null;
      navigate('home');
    }, 260);
  }

  function handleAskMe() {
    if (activeTab === 'ask') return;
    rememberCurrentSectionScroll();
    setActiveTab('ask');
    setFiltersOpen(false);
    feed.setShowingSaved(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function toggleNewsView() {
    setSourceNavigation(null);
    setFiltersOpen(false);
    feed.setShowingSaved(false);
    setActiveTab('home');
    setNewsView(current => (current === 'ai' ? 'news' : 'ai'));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function changeTheme(nextTheme) {
    document.documentElement.dataset.theme = nextTheme;
    setPreferences(current => ({ ...current, theme: nextTheme }));
    setDraftPreferences(current => ({ ...current, theme: nextTheme }));
  }

  function changeTextFont(nextFont) {
    document.documentElement.dataset.font = nextFont;
    setPreferences(current => ({ ...current, font: nextFont }));
    setDraftPreferences(current => ({ ...current, font: nextFont }));
  }

  function changeTextSize(nextSize) {
    document.documentElement.dataset.size = nextSize;
    setPreferences(current => ({ ...current, size: nextSize }));
    setDraftPreferences(current => ({ ...current, size: nextSize }));
  }

  function refreshNews() {
    if (feed.loading) return;
    setSourceNavigation(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    feed.reload(true);
  }

  function returnToNews() {
    const url = new URL(window.location.href);
    url.searchParams.delete('shared');
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    setSharedArticle(null);
  }

  function openChat(chat) {
    setActiveTab('ask');
    setActiveChat(chat);
    setAskStoryGroup(null);
    setFiltersOpen(false);
    feed.setShowingSaved(false);
    window.setTimeout(() => document.getElementById('briefingAskTitle')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  }

  function startNewChat(focusInput = true) {
    rememberHomeScroll();
    setActiveTab('ask');
    setActiveChat(null);
    setAskStoryGroup(null);
    setChatSession(current => current + 1);
    setFiltersOpen(false);
    feed.setShowingSaved(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    if (focusInput) window.setTimeout(() => document.getElementById('briefingQuestion')?.focus(), 0);
  }

  function exploreStory(group) {
    rememberHomeScroll();
    setActiveTab('ask');
    setActiveChat(null);
    setAskStoryGroup(group);
    setChatSession(current => current + 1);
    setFiltersOpen(false);
    feed.setShowingSaved(false);
    window.setTimeout(() => document.getElementById('briefingQuestion')?.focus(), 0);
  }

  function clearAskStoryGroup() {
    setAskStoryGroup(null);
    setChatSession(current => current + 1);
  }

  function openChatSource(url) {
    const findGroup = groups => groups.find(({ main, others }) => main.link === url || others.some(article => article.link === url));
    const currentGroup = findGroup(feed.groups);
    const matchingGroup = currentGroup || findGroup(feed.allSelectedGroups);
    if (!matchingGroup) return false;
    if (!currentGroup) {
      feed.setActiveCategory(null);
      setNewsSearch('');
      setNewsSearchDraft('');
    }
    const cardUrl = matchingGroup.main.link;
    setActiveTab('home');
    setNewsView('news');
    setFiltersOpen(false);
    feed.setShowingSaved(false);
    setSourceNavigation({ id: `${Date.now()}-${url}`, url: cardUrl });
    window.setTimeout(() => document.getElementById('grid')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
    return true;
  }

  async function installApp() {
    const prompt = installPrompt.current;
    if (!prompt) return;
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } finally {
      installPrompt.current = null;
      setInstallAvailable(false);
    }
  }

  async function signOut() {
    try {
      await auth.signOut();
      setActiveTab('home');
      setActiveChat(null);
      feed.setShowingSaved(false);
    } catch (error) {
      console.error('Could not sign out:', error?.message || error);
    }
  }

  return (
    <>
      {!readerIsVisible && <AppHeader
        theme={preferences.theme}
        onThemeChange={changeTheme}
        accountOpen={accountMenuOpen}
        onAccountToggle={() => setAccountMenuOpen(open => !open)}
        autoHide={(activeTab === 'home' || activeTab === 'research') && !(activeTab === 'home' && newsView === 'ai') && !filtersOpen && !readerIsVisible && !accountMenuOpen}
      />}
      <div className={`account-drawer-layer${accountMenuOpen ? ' is-open' : ''}`} aria-hidden={!accountMenuOpen}>
        <button className="account-drawer-backdrop" type="button" aria-label="Close account menu" tabIndex={accountMenuOpen ? 0 : -1} onClick={() => setAccountMenuOpen(false)} />
        <aside className="account-drawer" id="accountDrawer" aria-label="Account menu" inert={!accountMenuOpen}>
          <ToolsPage authUser={auth.user} theme={preferences.theme} onThemeChange={changeTheme} textFont={preferences.font} textSize={preferences.size} onTextFontChange={changeTextFont} onTextSizeChange={changeTextSize} installAvailable={installAvailable} onInstall={installApp} onSignOut={signOut} onRequireLogin={requireLogin} onChangePassword={openPasswordChange} />
        </aside>
      </div>
      <FilterPanel
        open={filtersOpen}
        preferences={draftPreferences}
        newspapers={GENERAL_SOURCES}
        categories={CATEGORIES}
        onChange={changePreferences}
        onShow={applyFilters}
        onClear={clearFilters}
        onCancel={cancelFilters}
      />
      <main id="contentMain" className={`${activeTab === 'ask' ? 'ask-tab-mode' : ''}${readerIsVisible ? ' book-reader-open' : ''}`}>
        {activeTab === 'home' && newsView === 'news' && <div className="stats ui">
          <span>Articles: <b>{feed.groups.length}</b></span>
          <span>Newspapers selected: <b>{preferences.papers.length}</b></span>
          <span>Feeds loaded: <b>{feed.feedStatus.loaded}</b></span>
          <span>Last updated: <b>{feed.feedStatus.updated}</b></span>
        </div>}
        {activeTab === 'library' && !readerIsVisible && <>
          <div className="library-heading-group ui">
            <h1 id="librarySectionTitle" className="library-heading">{librarySection === 'books' ? 'Saved Books' : librarySection === 'research' ? 'Saved Research' : 'Saved News'}</h1>
            <p>{librarySection === 'books' ? 'PDFs saved to your Library.' : librarySection === 'research' ? 'Research papers saved to your Library.' : 'News articles saved to your Library.'}</p>
          </div>
          <nav className="library-section-tabs ui" aria-label="Library sections">
          <button className={librarySection === 'news' ? 'is-active' : ''} type="button" aria-pressed={librarySection === 'news'} onClick={() => setLibrarySection('news')}>
            {libraryNewCounts.news > 0 && <i className="library-tab-new" aria-hidden="true">+{libraryNewCounts.news}</i>}
            <span>News</span><small>{savedNewsArticles.length}</small>
          </button>
          <button className={librarySection === 'research' ? 'is-active' : ''} type="button" aria-pressed={librarySection === 'research'} onClick={() => setLibrarySection('research')}>
            {libraryNewCounts.research > 0 && <i className="library-tab-new" aria-hidden="true">+{libraryNewCounts.research}</i>}
            <span>Research</span><small>{savedResearchArticles.length}</small>
          </button>
          <button className={librarySection === 'books' ? 'is-active' : ''} type="button" aria-pressed={librarySection === 'books'} onClick={() => setLibrarySection('books')}>
            {libraryNewCounts.books > 0 && <i className="library-tab-new" aria-hidden="true">+{libraryNewCounts.books}</i>}
            <span>Books</span><small>{libraryBookCount}</small>
          </button>
          </nav>
        </>}
        <div className="category-bar ui" hidden={activeTab !== 'home' || newsView === 'ai' || feed.showingSaved || Boolean(sharedArticle)}>
          <nav className="category-nav" aria-label="News views and categories" ref={categoryNavRef}>
            {feed.categoryNav.map(button => (
              <button
                className="category-pill"
                key={button.value || 'all'}
                type="button"
                aria-pressed={button.active}
                onClick={() => {
                  setSourceNavigation(null);
                  feed.setActiveCategory(button.value || null);
                  document.getElementById('grid')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
              >
                {button.label}
              </button>
            ))}
            <button
              className={`category-pill category-filter-pill${filtersOpen ? ' is-active' : ''}`}
              type="button"
              aria-label={filtersOpen ? 'Close news filters' : 'Open news filters'}
              title="Filters"
              aria-expanded={filtersOpen}
              onClick={() => filtersOpen ? cancelFilters() : openFilters()}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10m-7 6h4" /></svg>
            </button>
          </nav>
        </div>
        {((activeTab === 'home' && newsView === 'news') || (activeTab === 'library' && !readerIsVisible)) && <div className="notes ui" id="notes" aria-live="polite">
          {library.error && <div className="note" role="alert">{library.error}</div>}
          {activeTab === 'home' && chats.error && <div className="note" role="alert">{chats.error}</div>}
          {activeTab === 'home' && feed.loadingMessage && <div className="note info">{feed.loadingMessage}</div>}
          {activeTab === 'home' && feed.notes.map(note => <div className={`note${note.info ? ' info' : ''}`} key={note.id}>{note.message}</div>)}
        </div>}
        <div className={`grid${sharedArticle ? ' shared-article-grid' : ''}`} id="grid" hidden={(activeTab !== 'home' && (activeTab !== 'library' || librarySection !== 'news')) || (activeTab === 'home' && newsView === 'ai' && !sharedArticle)}>
          <NewsGrid
            groups={sharedArticle ? [{ main: sharedArticle, others: [] }] : (activeTab === 'library' ? (library.loading ? [] : savedNewsGroups) : feed.groups)}
            showingSaved={activeTab === 'library'}
            resetKey={`${sharedArticle?.link || ''}|${feed.activeCategory || ''}|${preferences.range}|${preferences.papers.join(',')}|${preferences.cats.join(',')}|${sourceNavigation?.id || ''}|${librarySection}|${newsSearch}`}
            totalArticles={sharedArticle ? 1 : activeTab === 'library' ? savedNewsArticles.length : feed.totalArticles}
            loading={activeTab === 'library' ? library.loading : feed.loading}
            savedArticles={savedArticles}
            readArticleKeys={readLibrary.readKeys}
            canSave={Boolean(auth.user)}
            onSave={auth.user ? library.saveArticle : undefined}
            onToggleRead={readLibrary.toggleReadArticle}
            onRequireLogin={requireLogin}
            onRefresh={refreshNews}
            onExploreStory={exploreStory}
            focusArticleRequest={sourceNavigation}
            emptyTitle={activeTab === 'library' && savedResearchArticles.length ? 'No news saved yet' : undefined}
            emptyMessage={activeTab === 'library' && savedResearchArticles.length ? 'Save news cards from News to see them in this Library section.' : undefined}
          />
          {sharedArticle && (
            <div className="shared-article-banner ui">
              <span>This article was shared with you. Open the card to visit the publisher.</span>
              <button type="button" onClick={returnToNews}>Back to news</button>
            </div>
          )}
        </div>
        <ResearchPapersPage
          hidden={!(activeTab === 'library' && librarySection === 'research')}
          enabled={false}
          mode="library"
          savedArticles={savedResearchArticles}
          readKeys={readLibrary.readKeys}
          canSave={Boolean(auth.user)}
          onSave={library.saveArticle}
          onToggleRead={readLibrary.toggleReadArticle}
          onRequireLogin={requireLogin}
        />
        <BooksPage
          hidden={activeTab !== 'books' && !(activeTab === 'library' && librarySection === 'books')}
          enabled={activeTab === 'books'}
          embedded={activeTab === 'library' && librarySection === 'books'}
          authUser={auth.user}
          authLoading={auth.loading}
          onBookCountChange={setLibraryBookCount}
          onRequireLogin={requireLogin}
          onReaderOpenChange={setBookReaderOpen}
          incomingPdf={incomingPdf}
        />
        <AskNewsPage hidden={activeTab !== 'ask'} authUser={auth.user} chats={chats.savedChats} chatsLoading={chats.loading} onOpenChat={openChat} onRequireLogin={requireLogin} onNewChat={startNewChat}>
          <BriefingAsk key={activeChat?.id || `new-chat-${chatSession}`} groups={askStoryGroup ? [askStoryGroup] : feed.groups} storyGroup={askStoryGroup} pageMode canAsk={Boolean(auth.user)} onRequireLogin={requireLogin} savedChat={activeChat} onSaveChat={chats.saveChat} onOpenSource={openChatSource} onNewChat={startNewChat} onClearStoryGroup={clearAskStoryGroup} />
        </AskNewsPage>
        <ResearchPapersPage
          hidden={activeTab !== 'research'}
          enabled={activeTab === 'research'}
          refreshOnMount={startupRefreshPolicy.current.research}
          savedArticles={savedArticles}
          readKeys={readLibrary.readKeys}
          canSave={Boolean(auth.user)}
          onSave={library.saveArticle}
          onToggleRead={readLibrary.toggleReadArticle}
          onRequireLogin={requireLogin}
        />
        <AiNewsPage
          hidden={!(activeTab === 'home' && newsView === 'ai' && !sharedArticle)}
          savedArticles={savedArticles}
          readKeys={readLibrary.readKeys}
          canSave={Boolean(auth.user)}
          onSave={library.saveArticle}
          onToggleRead={readLibrary.toggleReadArticle}
          onRequireLogin={requireLogin}
        />
        <PodcastsPage hidden={activeTab !== 'podcasts'} authUser={auth.user} />
      </main>
      {!readerIsVisible && !filtersOpen && (activeTab === 'home' || activeTab === 'research') && !(activeTab === 'home' && newsSearchOpen) && <div className="ask-floating-button ui">
        <button className="ask-floating-button-inner" type="button" onClick={handleAskMe} aria-label="Open Ask Me" title="Ask Me">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 5.75A2.75 2.75 0 0 1 7.75 3h8.5A2.75 2.75 0 0 1 19 5.75v7.5A2.75 2.75 0 0 1 16.25 16H10l-5 4v-6.5A2.75 2.75 0 0 1 5 13V5.75Z"/><path d="M8 8h8M8 11.5h5"/></svg>
        </button>
      </div>}
      {activeTab === 'home' && newsView === 'news' && !filtersOpen && !feed.showingSaved && !sharedArticle && <form className={`research-search home-news-search${newsSearchOpen ? ' is-open' : ''}`} role="search" onSubmit={event => {
        event.preventDefault();
        if (!newsSearchOpen) return;
        setNewsSearch(newsSearchDraft.trim());
      }}>
        <input
          ref={newsSearchInputRef}
          type="text"
          inputMode="search"
          value={newsSearchDraft}
          onChange={event => setNewsSearchDraft(event.target.value)}
          placeholder="Search news..."
          aria-label="Search news"
        />
        {newsSearchOpen && <button className="research-close" type="button" aria-label="Close news search" title="Close search" onClick={() => setNewsSearchOpen(false)}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>}
        {newsSearchOpen && <RefreshButton inline refreshing={feed.loading} onRefresh={refreshNews} />}
        <button className="btn primary research-submit" type={newsSearchOpen ? 'submit' : 'button'} aria-label={newsSearchOpen ? 'Search news' : 'Open news search'} aria-expanded={newsSearchOpen} title="Search news" disabled={newsSearchOpen && feed.loading} onClick={() => { if (!newsSearchOpen) setNewsSearchOpen(true); }}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.4 15.4 4.1 4.1" /></svg>
        </button>
      </form>}
      {!readerIsVisible && <BottomNavigation
        activeTab={activeTab}
        newsView={newsView}
        savedCount={savedArticles.length}
        authUser={auth.user}
        savedCountReady={library.ready}
        onTabChange={tab => {
          if (tab === 'home') handleNewsTab();
          else if (tab === 'library') navigate('saved');
          else if (tab === 'research') {
            if (activeTab === 'research') {
              researchScrollPosition.current = 0;
              window.scrollTo({ top: 0, behavior: 'smooth' });
              return;
            }
            rememberCurrentSectionScroll();
            restoreResearchScroll.current = researchScrollPosition.current > 0;
            setActiveTab('research');
            setFiltersOpen(false);
            feed.setShowingSaved(false);
            if (!restoreResearchScroll.current) window.scrollTo({ top: 0, behavior: 'smooth' });
          } else if (tab === 'books') {
            if (activeTab === 'books') {
              booksScrollPosition.current = 0;
              window.scrollTo({ top: 0, behavior: 'smooth' });
              return;
            }
            rememberCurrentSectionScroll();
            restoreBooksScroll.current = booksScrollPosition.current > 0;
            setActiveTab('books');
            setFiltersOpen(false);
            feed.setShowingSaved(false);
            if (!restoreBooksScroll.current) window.scrollTo({ top: 0, behavior: 'smooth' });
          } else if (tab === 'podcasts') {
            if (activeTab !== 'podcasts') {
              rememberCurrentSectionScroll();
              setActiveTab('podcasts');
              setFiltersOpen(false);
              feed.setShowingSaved(false);
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }
          }
        }}
      />}
      <AuthDialog
        open={authDialogOpen}
        initialMode={authDialogMode}
        configured={auth.configured}
        promptMessage={authDialogPrompt}
        onClose={closeAuthDialog}
        onSignIn={auth.signIn}
        onSignUp={auth.signUp}
        onSendPasswordReset={auth.sendPasswordReset}
        onUpdatePassword={auth.updatePassword}
        onSuccess={closeAuthDialog}
      />
    </>
  );
}

// On a native "Open with" cold start, resolve the pending PDF/EPUB before mounting the
// app UI so neither the News tab nor its feed requests start ahead of the book reader.
export default function App() {
  const [startupDocument, setStartupDocument] = useState(null);
  const [startupReady, setStartupReady] = useState(!isNativeApp());

  useEffect(() => {
    if (!isNativeApp()) return;
    let active = true;
    readPendingIncomingDocument().then(pending => {
      if (!active) return;
      setStartupDocument(pending);
      setStartupReady(true);
    });
    return () => { active = false; };
  }, []);

  if (!startupReady) return null;
  return <NewsHubApp startupDocument={startupDocument} />;
}
