import { useEffect, useRef, useState } from 'react';

const TAB_ICONS = {
  home: <><path d="M4 4.75A1.75 1.75 0 0 1 5.75 3h12.5A1.75 1.75 0 0 1 20 4.75v14.5A1.75 1.75 0 0 1 18.25 21H5.75A1.75 1.75 0 0 1 4 19.25V4.75Z" /><path d="M8 7h8M8 10.5h8M8 14h3v4H8zM14 14h2M14 17h2" /></>,
  library: <path d="M6 4.75A1.75 1.75 0 0 1 7.75 3h8.5A1.75 1.75 0 0 1 18 4.75V21l-6-3.75L6 21V4.75Z" />,
  ask: <><path d="M5 5.75A2.75 2.75 0 0 1 7.75 3h8.5A2.75 2.75 0 0 1 19 5.75v7.5A2.75 2.75 0 0 1 16.25 16H10l-5 4v-6.5A2.75 2.75 0 0 1 5 13V5.75Z" /><path d="M8 8h8M8 11.5h5" /></>,
  research: <><path d="M9 3h6M10 3v6.2l-4.4 7.1A3.1 3.1 0 0 0 8.2 21h7.6a3.1 3.1 0 0 0 2.6-4.7L14 9.2V3" /><path d="M8.3 15h7.4M10 12h4" /></>,
  books: <><path d="M4.5 5.5A2.5 2.5 0 0 1 7 3h12.5v17H7a2.5 2.5 0 0 1-2.5-2.5v-12Z"/><path d="M4.5 6A2.5 2.5 0 0 1 7 3.5h1v16H7a2.5 2.5 0 0 1-2.5-2.5M11 7h5m-5 3.5h5m-5 3.5h4"/></>,
  ai: <><path d="M9.5 7 11.2 11.3 15.5 13 11.2 14.7 9.5 19 7.8 14.7 3.5 13 7.8 11.3Z" /><path d="M18 3l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9Z" /></>,
  podcasts: <><path d="M9 7a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0V7Z" /><path d="M6 11v2a6 6 0 0 0 12 0v-2M12 19v3m-3 0h6" /></>,
  people: <><circle cx="9" cy="8" r="3.2"/><path d="M3.5 20v-1.5A4.5 4.5 0 0 1 8 14h2a4.5 4.5 0 0 1 4.5 4.5V20z"/><path d="M16 4.8a3.2 3.2 0 0 1 0 6.2M17 14h.5a4 4 0 0 1 4 4v2h-5"/></>,
};

function Icon({ name }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{TAB_ICONS[name]}</svg>;
}

function readSeenSavedCount(userId) {
  try {
    const value = window.localStorage.getItem(`onh_library_seen_${userId || 'guest'}`);
    if (value === null) return null;
    const count = Number(value);
    return Number.isFinite(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

function writeSeenSavedCount(userId, count) {
  try {
    window.localStorage.setItem(`onh_library_seen_${userId || 'guest'}`, String(count));
  } catch {
    // Keep the tab badge functional for this session if storage is unavailable.
  }
}

export default function BottomNavigation({ activeTab, newsView = 'news', savedCount, authUser, savedCountReady, onTabChange }) {
  const currentUserId = authUser?.id || null;
  const userIdRef = useRef(currentUserId);
  const [seenSavedCount, setSeenSavedCount] = useState(() => readSeenSavedCount(currentUserId));

  useEffect(() => {
    if (userIdRef.current !== currentUserId) {
      userIdRef.current = currentUserId;
      setSeenSavedCount(readSeenSavedCount(currentUserId));
      return;
    }
    if (!savedCountReady) return;
    if (seenSavedCount === null) {
      setSeenSavedCount(savedCount);
      writeSeenSavedCount(currentUserId, savedCount);
      return;
    }
    if (activeTab === 'library' || savedCount < seenSavedCount) {
      setSeenSavedCount(savedCount);
      writeSeenSavedCount(currentUserId, savedCount);
    }
  }, [activeTab, currentUserId, savedCount, savedCountReady, seenSavedCount]);

  const unseenSavedCount = Math.max(0, savedCount - (seenSavedCount ?? savedCount));

  return (
    <nav className="bottom-navigation-shell ui" aria-label="Main navigation">
      <div className="bottom-navigation">
        {[
          ['research', 'Research'], ['podcasts', 'Podcasts'], ['people', 'Experts'], ['home', 'News'], ['books', 'My Books'], ['library', 'Library']
        ].map(([tab, label]) => {
          const isNewsTab = tab === 'home';
          const aiView = isNewsTab && newsView === 'ai';
          return <button
            className={`bottom-tab${activeTab === tab ? ' is-active' : ''}${isNewsTab ? ' is-news' : ''}`}
            type="button"
            key={tab}
            aria-current={activeTab === tab ? 'page' : undefined}
            aria-label={tab === 'home' ? (aiView ? 'AI News. Double-tap to return to News.' : 'News. Double-tap to open AI news.') : undefined}
            onClick={() => onTabChange(tab)}
          >
            <Icon name={aiView ? 'ai' : tab} />
            <span>{aiView ? 'AI News' : label}</span>
            {tab === 'library' && unseenSavedCount > 0 && activeTab !== 'library' && <small>{unseenSavedCount}</small>}
          </button>;
        })}
      </div>
    </nav>
  );
}
