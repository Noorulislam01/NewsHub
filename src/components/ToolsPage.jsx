import { useEffect, useRef, useState } from 'react';
import { FONT_STYLES, SIZE_STYLES } from '../features/preferences/preferences.js';
import { getUserGeminiKey, saveUserGeminiKey } from '../shared/aiKey.js';

function ActionIcon({ type }) {
  const paths = {
    account: <><circle cx="12" cy="8" r="3.5" /><path d="M5 21v-1.5a7 7 0 0 1 14 0V21" /></>,
    password: <><circle cx="8" cy="15" r="4" /><path d="m11 12 8-8 2 2-2 2 2 2-3 3-2-2-2 2" /></>,
    appearance: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" /></>,
    textStyle: <><path d="M4 8V6h16v2" /><path d="M12 6v12" /><path d="M9 18h6" /></>,
    textSize: <><path d="M4 19 8 8l4 11" /><path d="M5.6 15h4.8" /><path d="M15 19h5m-2.5 0v-7m-1.8 1.4L17.5 11l1.8 1.4" /></>,
    install: <path d="M12 3v12m-5-5 5 5 5-5M5 17v4h14v-4" />,
    share: <><circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" /><path d="m8.7 10.6 6.6-4.2m-6.6 9 6.6 4.2" /></>,
    ask: <><path d="M5 5.75A2.75 2.75 0 0 1 7.75 3h8.5A2.75 2.75 0 0 1 19 5.75v7.5A2.75 2.75 0 0 1 16.25 16H10l-5 4v-6.5A2.75 2.75 0 0 1 5 13V5.75Z" /><path d="M8 8h8M8 11.5h5" /></>,
    ai: <><path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z" /><path d="M19 15l.9 2.6L22.5 18.5l-2.6.9L19 22l-.9-2.6-2.6-.9 2.6-.9z" /></>
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[type]}</svg>;
}

export default function ToolsPage({ authUser, theme, onThemeChange, textFont, textSize, onTextFontChange, onTextSizeChange, installAvailable, onInstall, onSignOut, onRequireLogin, onChangePassword, onAskMe }) {
  const [shareFeedback, setShareFeedback] = useState('');
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [geminiKeyDraft, setGeminiKeyDraft] = useState('');
  const [geminiKeySet, setGeminiKeySet] = useState(() => Boolean(getUserGeminiKey()));
  const [geminiKeyLast4, setGeminiKeyLast4] = useState(() => getUserGeminiKey().slice(-4));
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [geminiKeyOpen, setGeminiKeyOpen] = useState(false);
  const [geminiKeyFeedback, setGeminiKeyFeedback] = useState('');
  const feedbackTimer = useRef(null);
  const geminiKeyTimer = useRef(null);
  const cancelSignOutRef = useRef(null);

  useEffect(() => () => { window.clearTimeout(feedbackTimer.current); window.clearTimeout(geminiKeyTimer.current); }, []);

  useEffect(() => {
    if (!signOutOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    requestAnimationFrame(() => cancelSignOutRef.current?.focus());
    const closeOnEscape = event => {
      if (event.key === 'Escape' && !signingOut) setSignOutOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [signOutOpen, signingOut]);

  async function confirmSignOut() {
    setSigningOut(true);
    try {
      await onSignOut?.();
      setSignOutOpen(false);
    } finally {
      setSigningOut(false);
    }
  }

  async function copyAppUrl(url) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      return;
    }
    const input = document.createElement('textarea');
    input.value = url;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.append(input);
    input.select();
    const copied = document.execCommand('copy');
    input.remove();
    if (!copied) throw new Error('Clipboard access is unavailable.');
  }

  function flashGeminiKeyFeedback(message) {
    setGeminiKeyFeedback(message);
    window.clearTimeout(geminiKeyTimer.current);
    geminiKeyTimer.current = window.setTimeout(() => setGeminiKeyFeedback(''), 2600);
  }

  function saveGeminiKey() {
    const saved = saveUserGeminiKey(geminiKeyDraft);
    setGeminiKeySet(Boolean(saved));
    setGeminiKeyLast4(saved.slice(-4));
    setGeminiKeyDraft('');
    setShowGeminiKey(false);
    setGeminiKeyOpen(false);
    flashGeminiKeyFeedback(saved ? 'API key saved on this device.' : 'API key removed — using the shared app key.');
  }

  function clearGeminiKey() {
    saveUserGeminiKey('');
    setGeminiKeySet(false);
    setGeminiKeyLast4('');
    setGeminiKeyDraft('');
    setShowGeminiKey(false);
    flashGeminiKeyFeedback('API key removed — using the shared app key.');
  }

  async function shareApp() {
    const isLocal = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    const appUrl = import.meta.env.VITE_PUBLIC_SITE_URL?.trim()
      || (isLocal ? 'https://newshub-delta-nine.vercel.app/' : `${window.location.origin}/`);
    try {
      if (navigator.share) {
        try {
          await navigator.share({ title: 'One News Hub', text: 'A clearer view of the stories shaping today.', url: appUrl });
          setShareFeedback('Thanks for sharing One News Hub.');
        } catch (error) {
          if (error?.name === 'AbortError') return;
          await copyAppUrl(appUrl);
          setShareFeedback('App link copied.');
        }
      } else {
        await copyAppUrl(appUrl);
        setShareFeedback('App link copied.');
      }
    } catch {
      setShareFeedback('Could not share the app link.');
    }
    window.clearTimeout(feedbackTimer.current);
    feedbackTimer.current = window.setTimeout(() => setShareFeedback(''), 2600);
  }

  return (
    <section className="tools-page ui" aria-labelledby="toolsPageTitle">
      <header className="tools-page-header">
        <h1 id="toolsPageTitle">Account</h1>
        <p>Manage your profile and app preferences.</p>
      </header>
      <section className="tools-page-account" aria-label="Account">
        <div className="tools-page-account-profile">
          <span className="tools-page-account-avatar"><ActionIcon type="account" /></span>
          <div className="tools-page-account-details">
            <h2>Your account</h2>
            <p>{authUser?.email || 'You are not signed in'}</p>
          </div>
          {authUser
            ? <button className="tools-page-secondary" type="button" onClick={() => setSignOutOpen(true)}>Sign out</button>
            : <button className="tools-page-secondary" type="button" onClick={() => onRequireLogin?.()}>Sign in</button>}
        </div>
        {authUser && <button className="tools-page-password-action" type="button" onClick={onChangePassword}>
          <span className="tools-page-icon"><ActionIcon type="password" /></span>
          <span><strong>Change password</strong><small>Set a new password for your account</small></span>
          <span className="tools-page-chevron" aria-hidden="true">›</span>
        </button>}
      </section>
      <h2 className="tools-page-group-heading">Preferences</h2>
      <div className="tools-page-appearance">
        <span className="tools-page-icon"><ActionIcon type="appearance" /></span>
        <span className="tools-page-appearance-copy"><strong>Appearance</strong><small>{theme === 'dark' ? 'Dark mode' : 'Light mode'}</small></span>
        <button
          className={`tools-page-theme-switch${theme === 'dark' ? ' is-on' : ''}`}
          type="button"
          role="switch"
          aria-checked={theme === 'dark'}
          aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
          onClick={() => onThemeChange?.(theme === 'dark' ? 'light' : 'dark')}
        ><span /></button>
      </div>
      <div className="tools-page-pref">
        <span className="tools-page-icon"><ActionIcon type="textStyle" /></span>
        <span className="tools-page-pref-copy"><strong>Text style</strong><small>{(FONT_STYLES.find(style => style.id === textFont) || FONT_STYLES[0]).hint}</small></span>
        <select className="tools-page-pref-select" value={textFont} aria-label="Text style" onChange={event => onTextFontChange?.(event.target.value)}>
          {FONT_STYLES.map(style => <option key={style.id} value={style.id}>{style.name}</option>)}
        </select>
      </div>
      <div className="tools-page-pref">
        <span className="tools-page-icon"><ActionIcon type="textSize" /></span>
        <span className="tools-page-pref-copy"><strong>Text size</strong><small>{(SIZE_STYLES.find(style => style.id === textSize) || SIZE_STYLES[0]).hint}</small></span>
        <select className="tools-page-pref-select" value={textSize} aria-label="Text size" onChange={event => onTextSizeChange?.(event.target.value)}>
          {SIZE_STYLES.map(style => <option key={style.id} value={style.id}>{style.name}</option>)}
        </select>
      </div>
      <h2 className="tools-page-group-heading">AI</h2>
      <div className="tools-page-apikey-card">
        <button
          className={`tools-page-apikey-head${geminiKeyOpen ? ' is-open' : ''}`}
          type="button"
          aria-expanded={geminiKeyOpen}
          aria-controls="geminiKeyPanel"
          onClick={() => setGeminiKeyOpen(current => !current)}
        >
          <span className="tools-page-icon"><ActionIcon type="ai" /></span>
          <span className="tools-page-pref-copy">
            <strong>Gemini API key</strong>
            <small>{geminiKeySet ? `Your key is active ····${geminiKeyLast4}` : 'Optional — run AI features on your own quota'}</small>
          </span>
          <span className={`tools-page-apikey-badge${geminiKeySet ? ' is-active' : ''}`}>{geminiKeySet ? 'Your key' : 'Shared key'}</span>
          <span className="tools-page-apikey-chevron" aria-hidden="true">›</span>
        </button>
        <div className={`tools-page-apikey-collapse${geminiKeyOpen ? ' is-open' : ''}`}>
          <div className="tools-page-apikey-collapse-inner">
            <div className="tools-page-apikey-body" id="geminiKeyPanel">
              <div className="tools-page-apikey-field">
                <input
                  type={showGeminiKey ? 'text' : 'password'}
                  value={geminiKeyDraft}
                  onChange={event => setGeminiKeyDraft(event.target.value)}
                  onKeyDown={event => { if (event.key === 'Enter') saveGeminiKey(); }}
                  placeholder={geminiKeySet ? 'Paste a new key to replace it' : 'Paste your Gemini API key'}
                  aria-label="Gemini API key"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button
                  className="tools-page-apikey-toggle"
                  type="button"
                  onClick={() => setShowGeminiKey(current => !current)}
                  aria-label={showGeminiKey ? 'Hide API key' : 'Show API key'}
                  aria-pressed={showGeminiKey}
                >
                  {showGeminiKey
                    ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 3l18 18" /><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c7 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.2M6.6 6.6C3.9 8.4 2 12 2 12s3 7 10 7a10.7 10.7 0 0 0 4.4-.9" /><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" /></svg>
                    : <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></svg>}
                </button>
              </div>
              <div className="tools-page-apikey-actions">
                <button className="tools-page-apikey-save" type="button" onClick={saveGeminiKey} disabled={!geminiKeyDraft.trim()}>{geminiKeySet ? 'Replace key' : 'Save key'}</button>
                {geminiKeySet && <button className="tools-page-apikey-remove" type="button" onClick={clearGeminiKey}>Remove</button>}
              </div>
            </div>
            <p className="tools-page-apikey-note">
              Stored only on this device and sent with AI requests, so features run on your key's quota. Without a key, the app's shared key is used.
              {' '}<a href="https://aistudio.google.com/app/apikey" target="_blank" rel="noopener noreferrer">Get a free Gemini key</a>
            </p>
          </div>
        </div>
        {geminiKeyFeedback && <p className="tools-page-feedback" role="status" aria-live="polite">{geminiKeyFeedback}</p>}
      </div>
      <h2 className="tools-page-group-heading">App</h2>
      <div className="tools-page-actions" aria-label="App tools">
        <button className="tools-page-action" type="button" onClick={onAskMe}>
          <span className="tools-page-icon"><ActionIcon type="ask" /></span><span><strong>Ask Me</strong><small>Ask a question about news and research</small></span><span className="tools-page-chevron" aria-hidden="true">›</span>
        </button>
        {installAvailable && <button className="tools-page-action" type="button" onClick={onInstall}>
          <span className="tools-page-icon"><ActionIcon type="install" /></span><span><strong>Install app</strong><small>Add One News Hub to your device</small></span><span className="tools-page-chevron" aria-hidden="true">›</span>
        </button>}
        <button className="tools-page-action" type="button" onClick={shareApp}>
          <span className="tools-page-icon"><ActionIcon type="share" /></span><span><strong>Share this app</strong><small>Send One News Hub to someone</small></span><span className="tools-page-chevron" aria-hidden="true">›</span>
        </button>
        {shareFeedback && <p className="tools-page-feedback" role="status" aria-live="polite">{shareFeedback}</p>}
      </div>
      {signOutOpen && (
        <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !signingOut) setSignOutOpen(false); }}>
          <section className="auth-dialog account-confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="signOutTitle" aria-describedby="signOutDescription">
            <button className="auth-close" type="button" aria-label="Close confirmation" onClick={() => setSignOutOpen(false)} disabled={signingOut}>×</button>
            <div className="account-confirm-heading">
              <div className="account-confirm-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M10 17l5-5-5-5m5 5H3" /><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6" /></svg>
              </div>
              <h2 id="signOutTitle">Sign out?</h2>
            </div>
            <p className="auth-intro" id="signOutDescription">Are you sure you want to sign out of One News Hub?</p>
            <div className="account-confirm-actions">
              <button ref={cancelSignOutRef} className="btn" type="button" onClick={() => setSignOutOpen(false)} disabled={signingOut}>Cancel</button>
              <button className="btn primary" type="button" onClick={confirmSignOut} disabled={signingOut}>{signingOut ? 'Signing out…' : 'Sign out'}</button>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
