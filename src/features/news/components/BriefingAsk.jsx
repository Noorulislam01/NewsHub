import { useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '../../../shared/supabase/client.js';
import { apiUrl } from '../../../shared/apiBase.js';

const QUERY_STOP_WORDS = new Set('about after all and are can did does for from have how into its main news of on tell that the their them these this today was were what when where which who why with'.split(' '));

function tokens(value) {
  return new Set(String(value || '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []);
}

function selectAskGroups(groups, question) {
  const queryTokens = [...tokens(question)].filter(token => !QUERY_STOP_WORDS.has(token));
  if (queryTokens.includes('ai')) queryTokens.push('artificial', 'intelligence');
  if (!queryTokens.length) return groups.slice(0, 30);

  const ranked = groups.map(group => {
    const articles = [group.main, ...group.others];
    const titleTokens = tokens(articles.map(article => article.title).join(' '));
    // Handle new cats structure (primary + tags) or old array format
    const allCats = articles.flatMap(article => {
      if (!article.cats) return [];
      if (typeof article.cats === 'object' && article.cats.primary) {
        return [article.cats.primary, ...(article.cats.tags || [])];
      }
      return Array.isArray(article.cats) ? article.cats : [];
    });
    const categoryTokens = tokens(allCats.join(' '));
    const excerptTokens = tokens(articles.map(article => article.summary).join(' '));
    const score = queryTokens.reduce((total, token) => total
      + (titleTokens.has(token) ? 5 : 0)
      + (categoryTokens.has(token) ? 4 : 0)
      + (excerptTokens.has(token) ? 2 : 0), 0);
    return { group, score };
  });
  const matches = ranked.filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || (right.group.main.date || 0) - (left.group.main.date || 0))
    .slice(0, 24);
  const selected = matches.map(item => item.group);
  const selectedSet = new Set(selected);
  return [...selected, ...groups.filter(group => !selectedSet.has(group)).slice(0, 30 - selected.length)];
}

function toNewsSources(groups, question) {
  return selectAskGroups(groups, question).flatMap(({ main, others }) => {
    const coverage = [main, ...others];
    return coverage.map(article => {
      // Handle new cats structure (primary + tags) or old array format
      const allCats = article.cats && typeof article.cats === 'object' && article.cats.primary
        ? [article.cats.primary, ...(article.cats.tags || [])]
        : (Array.isArray(article.cats) ? article.cats : []);
      return {
        title: article.title,
        publisher: article.pub,
        category: allCats.join(', '),
        date: article.date ? new Date(article.date).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : 'Date unavailable',
        excerpt: article.summary || 'No excerpt provided by the publisher.',
        url: article.link,
        alsoCoveredBy: coverage.filter(other => other.pub !== article.pub).slice(0, 5).map(other => other.pub)
      };
    });
  }).slice(0, 30);
}

function toResearchSources(papers, question) {
  const queryTokens = [...tokens(question)].filter(token => !QUERY_STOP_WORDS.has(token));
  const ranked = papers.map(paper => {
    const titleTokens = tokens(paper.title);
    const categoryTokens = tokens((paper.categories || []).join(' '));
    const abstractTokens = tokens(paper.abstract);
    const score = queryTokens.reduce((total, token) => total
      + (titleTokens.has(token) ? 5 : 0)
      + (categoryTokens.has(token) ? 4 : 0)
      + (abstractTokens.has(token) ? 2 : 0), 0);
    return { paper, score };
  });
  const matched = ranked.filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || (right.paper.date || '').localeCompare(left.paper.date || ''));
  const selected = (matched.length ? matched : ranked.sort((left, right) => (right.paper.date || '').localeCompare(left.paper.date || ''))).slice(0, 15);
  return selected.map(({ paper }) => ({
    title: paper.title,
    publisher: paper.source || 'Research repository',
    sourceType: paper.recordType || 'Research paper',
    category: (paper.categories || []).join(', '),
    date: paper.date || 'Date unavailable',
    excerpt: paper.abstract || 'No abstract is available for this paper.',
    url: paper.url,
    alsoCoveredBy: []
  }));
}

function toAskSources(groups, papers, question) {
  return [...toNewsSources(groups, question).slice(0, 15), ...toResearchSources(papers, question)].slice(0, 30);
}

const SUGGESTED_QUESTIONS = [
  'Generate my daily briefing: the top stories and key research findings.',
  'What are the biggest stories today?',
  'Summarize the latest research papers in my feed.',
  'Which stories are getting the most coverage?'
];

function inCategory(cats, selected) {
  if (selected === 'all') return true;
  const target = selected.toLowerCase();
  // Handle new cats structure (primary + tags) or old array format
  const allCats = cats && typeof cats === 'object' && cats.primary
    ? [cats.primary, ...(cats.tags || [])]
    : (Array.isArray(cats) ? cats : []);
  return allCats.some(cat => String(cat).toLowerCase() === target);
}

function normalizeAnswer(text) {
  return String(text || '')
    .replace(/\\\r?\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\([*_#[\]])/g, '$1')
    .replace(/\r\n?/g, '\n');
}

function newChatId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
    const random = Math.random() * 16 | 0;
    return (char === 'x' ? random : (random & 0x3 | 0x8)).toString(16);
  });
}

function renderInline(text, keyPrefix) {
  const parts = String(text).split(/(\*\*[^*]+?\*\*|__[^_]+?__)/g).filter(Boolean);
  return parts.map((part, index) => {
    const bold = (part.startsWith('**') && part.endsWith('**')) || (part.startsWith('__') && part.endsWith('__'));
    return bold
      ? <strong key={`${keyPrefix}-${index}`}>{part.slice(2, -2)}</strong>
      : <span key={`${keyPrefix}-${index}`}>{part}</span>;
  });
}

function AnswerText({ text }) {
  const lines = normalizeAnswer(text).split('\n');
  return (
    <div className="briefing-answer-text">
      {lines.map((line, index) => {
        if (!line.trim()) return <div className="briefing-answer-space" key={`space-${index}`} />;
        const heading = line.match(/^\s*#{1,3}\s+(.+)$/);
        if (heading) return <h4 key={`heading-${index}`}>{renderInline(heading[1], `heading-${index}`)}</h4>;
        const bullet = line.match(/^\s*[-*+•]\s+(.+)$/);
        if (bullet) {
          return <p className="briefing-answer-bullet" key={`bullet-${index}`}><span aria-hidden="true">•</span><span>{renderInline(bullet[1], `bullet-${index}`)}</span></p>;
        }
        const numbered = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
        if (numbered) {
          return <p className="briefing-answer-bullet" key={`number-${index}`}><span aria-hidden="true">{numbered[1]}.</span><span>{renderInline(numbered[2], `number-${index}`)}</span></p>;
        }
        return <p key={`paragraph-${index}`}>{renderInline(line, `paragraph-${index}`)}</p>;
      })}
    </div>
  );
}

export default function BriefingAsk({ groups, canAsk, onRequireLogin, savedChat, onSaveChat, onOpenSource, onNewChat, onClearStoryGroup, storyGroup, pageMode = false }) {
  const [question, setQuestion] = useState(storyGroup ? 'Compare coverage of this story: what do publishers agree on, what differs, and what is still unclear?' : '');
  const [status, setStatus] = useState('idle');
  const [messages, setMessages] = useState(() => Array.isArray(savedChat?.messages)
    ? savedChat.messages.map(message => ({ ...message, sourceNavigation: 'publisher' }))
    : []);
  const [chatId, setChatId] = useState(() => savedChat?.id || null);
  const [minimized, setMinimized] = useState(false);
  const [saveState, setSaveState] = useState('idle');
  const requestController = useRef(null);
  const answerCardRef = useRef(null);
  const saveQueueRef = useRef(Promise.resolve());
  const researchCache = useRef({ expiresAt: 0, papers: [] });
  const [askCategory, setAskCategory] = useState('all');
  const [researchVersion, setResearchVersion] = useState(0);

  useEffect(() => {
    if (!savedChat?.id) return;
    const historicalMessages = (Array.isArray(savedChat.messages) ? savedChat.messages : [])
      .map(message => ({ ...message, sourceNavigation: 'publisher' }));
    setMessages(historicalMessages);
    setChatId(savedChat.id);
    setQuestion('');
    setStatus('idle');
    setSaveState('saved');
    setMinimized(false);
  }, [savedChat?.id, savedChat?.updated_at]);

  useEffect(() => {
    const card = answerCardRef.current;
    if (card && messages.length) card.scrollTo({ top: card.scrollHeight, behavior: 'smooth' });
  }, [messages, status]);

  useEffect(() => {
    if (researchCache.current.expiresAt > Date.now()) return undefined;
    let cancelled = false;
    fetch(apiUrl('/api/research?category=all&limit=30'))
      .then(response => (response.ok ? response.json() : null))
      .then(payload => {
        if (!cancelled && Array.isArray(payload?.papers) && payload.papers.length) {
          researchCache.current = { expiresAt: Date.now() + 5 * 60 * 1000, papers: payload.papers };
          setResearchVersion(value => value + 1);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const askCategories = useMemo(() => {
    const seen = new Map();
    const add = cat => {
      const label = String(cat || '').trim();
      if (label && !/^top\s*news$/i.test(label)) seen.set(label.toLowerCase(), label);
    };
    for (const group of groups) {
      for (const article of [group?.main, ...(group?.others || [])]) {
        // Handle new cats structure (primary + tags) or old array format
        const allCats = article?.cats && typeof article.cats === 'object' && article.cats.primary
          ? [article.cats.primary, ...(article.cats.tags || [])]
          : (Array.isArray(article?.cats) ? article.cats : []);
        for (const cat of allCats) add(cat);
      }
    }
    for (const paper of researchCache.current.papers) {
      for (const cat of paper?.categories || []) add(cat);
    }
    return [...seen.values()].slice(0, 12);
  }, [groups, researchVersion]);

  const effectiveCategory = storyGroup ? 'all' : askCategory;

  function updateMessage(id, update) {
    setMessages(current => current.map(message => message.id === id ? { ...message, ...update } : message));
  }

  function clearSearch() {
    requestController.current?.abort();
    requestController.current = null;
    setQuestion('');
    setStatus('idle');
    setMessages([]);
    setChatId(null);
    setMinimized(false);
    setSaveState('idle');
    onNewChat?.();
  }

  function saveConversation(conversation = messages, id = chatId) {
    if (!canAsk || !conversation.length || !onSaveChat || !id) return Promise.resolve(null);
    setSaveState('saving');
    const snapshot = conversation.map(message => ({ ...message, sourceNavigation: 'publisher' }));
    saveQueueRef.current = saveQueueRef.current
      .catch(() => null)
      .then(() => onSaveChat({ id, title: conversation[0]?.question || 'Ask Me chat', messages: snapshot }))
      .then(saved => {
        setSaveState(saved ? 'saved' : 'error');
        return saved;
      });
    return saveQueueRef.current;
  }

  async function handleSubmit(event) {
    event.preventDefault();
    await askQuestion(question.trim());
  }

  async function askQuestion(trimmedQuestion) {
    if (!trimmedQuestion || trimmedQuestion.length < 3 || status === 'loading') return;
    if (!canAsk) {
      onRequireLogin?.('Sign in to ask questions about the briefing.');
      return;
    }
    const turnId = `${Date.now()}-${Math.random()}`;
    const pendingMessage = { id: turnId, question: trimmedQuestion, status: 'loading', answer: '', sources: [], error: '' };
    const pendingMessages = [...messages, pendingMessage];
    let currentChatId = chatId;
    setMessages(pendingMessages);
    setQuestion('');
    setMinimized(false);
    setStatus('loading');
    if (!supabase) {
      updateMessage(turnId, { status: 'error', error: 'Sign-in is not configured, so Ask Me is unavailable.' });
      setStatus('done');
      return;
    }

    const controller = new AbortController();
    requestController.current = controller;
    try {
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (controller.signal.aborted) return;
      if (sessionError) throw sessionError;
      const token = data.session?.access_token;
      if (!token) {
        onRequireLogin?.('Sign in to ask questions about the briefing.');
        setMessages(current => current.filter(message => message.id !== turnId));
        setQuestion(trimmedQuestion);
        setStatus('idle');
        return;
      }

      currentChatId ||= newChatId();
      setChatId(currentChatId);
      void saveConversation(pendingMessages, currentChatId);

      let researchPapers = [];
      if (researchCache.current.expiresAt > Date.now()) {
        researchPapers = researchCache.current.papers;
      } else {
        try {
          const researchResponse = await fetch(apiUrl('/api/research?category=all&limit=30'), { signal: controller.signal });
          if (researchResponse.ok) {
            const researchPayload = await researchResponse.json();
            researchPapers = Array.isArray(researchPayload.papers) ? researchPayload.papers : [];
            researchCache.current = { expiresAt: Date.now() + 5 * 60 * 1000, papers: researchPapers };
            setResearchVersion(value => value + 1);
          }
        } catch (researchError) {
          if (researchError?.name === 'AbortError') throw researchError;
          // Continue with news sources if research services are temporarily unavailable.
        }
      }

      const scopedGroups = effectiveCategory === 'all' ? groups : groups.filter(group =>
        [group?.main, ...(group?.others || [])].some(article => inCategory(article?.cats, effectiveCategory)));
      const scopedPapers = effectiveCategory === 'all' ? researchPapers : researchPapers.filter(paper => inCategory(paper?.categories, effectiveCategory));
      const response = await fetch(apiUrl('/api/ask-news'), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          question: trimmedQuestion,
          history: messages.filter(message => message.status === 'done').slice(-4).map(({ question: previousQuestion, answer }) => ({ question: previousQuestion, answer })),
          stories: toAskSources(scopedGroups, scopedPapers, trimmedQuestion)
        })
      });
      let result = {};
      try { result = await response.json(); } catch {}
      if (!response.ok || !result.answer) {
        if (response.status === 404) throw new Error('Ask Me is not available on this deployment yet.');
        throw new Error(result.error || 'Could not answer from the briefing.');
      }
      const completed = { id: turnId, question: trimmedQuestion, status: 'done', answer: result.answer, sources: Array.isArray(result.sources) ? result.sources : [], followUps: Array.isArray(result.followUps) ? result.followUps : [], sourceNavigation: 'card', error: '' };
      const nextMessages = pendingMessages.map(message => message.id === turnId ? completed : message);
      setMessages(nextMessages);
      void saveConversation(nextMessages, currentChatId);
      setStatus('done');
    } catch (requestError) {
      if (requestError?.name === 'AbortError') return;
      const failedMessages = pendingMessages.map(message => message.id === turnId
        ? { ...message, status: 'error', error: requestError?.message || 'Could not answer from the briefing.' }
        : message);
      setMessages(failedMessages);
      setStatus('done');
      if (currentChatId) void saveConversation(failedMessages, currentChatId);
    } finally {
      if (requestController.current === controller) requestController.current = null;
    }
  }

  return (
    <section className={`briefing-ask ui${pageMode ? ' briefing-ask-page' : ''}`} aria-labelledby="briefingAskTitle">
      {!pageMode && <div className="briefing-ask-heading">
        <div>
          <h3 id="briefingAskTitle">{storyGroup ? 'Compare story coverage' : 'Ask about these stories'}</h3>
          <p>{storyGroup ? storyGroup.main.title : 'Answers use news and research sources, with links to their publishers.'}</p>
        </div>
        {storyGroup && <button className="briefing-ask-clear-scope" type="button" onClick={onClearStoryGroup}>Ask across current feed</button>}
      </div>}
      {pageMode && messages.length === 0 && (
        <div className="briefing-ask-welcome">
          <h2>What would you like to know?</h2>
          <p>Ask a question about the latest stories in your feed.</p>
          {!storyGroup && (
            <div className="briefing-ask-suggestions">
              {SUGGESTED_QUESTIONS.map(suggestion => (
                <button key={suggestion} type="button" className="briefing-ask-suggestion" onClick={() => { void askQuestion(suggestion); }}>{suggestion}</button>
              ))}
            </div>
          )}
        </div>
      )}
      {messages.length > 0 && (
        <div className={`briefing-answer${minimized ? ' is-minimized' : ''}${pageMode ? ' briefing-answer-inline' : ''}`} aria-live="polite" ref={answerCardRef}>
          {!pageMode ? <div className="briefing-answer-toolbar">
            <strong>Ask Me chat</strong>
            <div className="briefing-answer-toolbar-actions">
              {messages.length > 0 && <button className="briefing-answer-save-retry" type="button" onClick={() => saveConversation()} disabled={!canAsk || status === 'loading' || saveState === 'saving' || saveState === 'saved'} title={saveState === 'error' ? 'Retry saving this conversation' : 'Save this conversation'}>{saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved' : saveState === 'error' ? 'Retry save' : 'Save chat'}</button>}
              {saveState === 'error' && <span className="briefing-chat-save-state is-error" role="status">Couldn’t save</span>}
              <button className="briefing-answer-tool" type="button" onClick={() => setMinimized(value => !value)} aria-label={minimized ? 'Expand chat' : 'Minimize chat'} title={minimized ? 'Expand chat' : 'Minimize chat'} aria-expanded={!minimized}>
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">{minimized ? <path d="m6 14 6-6 6 6" /> : <path d="M6 10h12" />}</svg>
              </button>
              <button className="briefing-answer-tool" type="button" onClick={clearSearch} aria-label="Close chat and clear conversation" title="Close chat">
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
              </button>
            </div>
          </div> : saveState === 'error' && <div className="briefing-chat-save-error" role="status">Chat couldn’t save. <button type="button" onClick={() => saveConversation()} disabled={status === 'loading'}>Retry</button></div>}
          {!minimized && messages.map((message, index) => (
            <section className="briefing-chat-turn" key={message.id}>
              <p className="briefing-chat-question">{message.question}</p>
              <div className="briefing-chat-response">
                {message.status === 'loading' && <p className="briefing-ask-state" role="status">Searching news and research papers…</p>}
                {message.status === 'error' && <p className="briefing-ask-error" role="alert">{message.error}</p>}
                {message.answer && <AnswerText text={message.answer} />}
                {message.sources.length > 0 && (
                  <div className="briefing-answer-sources">
                    <strong>Sources</strong>
                    <ol>
                      {message.sources.map((source, sourceIndex) => (
                        <li key={`${source.url}-${sourceIndex}`} value={source.id || sourceIndex + 1}>
                          <a href={source.url} target="_blank" rel="noopener noreferrer" onClick={event => { if (onOpenSource?.(source.url)) event.preventDefault(); }}>{source.title}</a>
                          <span> — {source.publisher}{source.sourceType ? ` · ${source.sourceType}` : ''}{source.alsoCoveredBy?.length ? `; also covered by ${source.alsoCoveredBy.join(', ')}` : ''}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
                {message.status === 'done' && index === messages.length - 1 && message.followUps?.length > 0 && (
                  <div className="briefing-followups">
                    {message.followUps.map(suggestion => (
                      <button key={suggestion} type="button" className="briefing-followup-chip" disabled={status === 'loading'} onClick={() => { void askQuestion(suggestion); }}>{suggestion}</button>
                    ))}
                  </div>
                )}
              </div>
            </section>
          ))}
        </div>
      )}
      <form className="briefing-ask-form" onSubmit={handleSubmit}>
        {pageMode && !storyGroup && messages.length === 0 && askCategories.length > 0 && (
          <div className="briefing-ask-categories" role="group" aria-label="Limit sources to a category">
            <button type="button" className={`briefing-ask-category${effectiveCategory === 'all' ? ' is-active' : ''}`} onClick={() => setAskCategory('all')}>All</button>
            {askCategories.map(category => (
              <button key={category} type="button" className={`briefing-ask-category${effectiveCategory === category ? ' is-active' : ''}`} onClick={() => setAskCategory(category)}>{category}</button>
            ))}
          </div>
        )}
        <div className="ask-news-composer-row">
          <div className="briefing-composer">
            <label className="sr-only" htmlFor="briefingQuestion">Ask about news or research</label>
            <input
              type="text"
              id="briefingQuestion"
              value={question}
              onChange={event => setQuestion(event.target.value)}
              maxLength={500}
              autoComplete="off"
              enterKeyHint="send"
              placeholder="Ask about news or research papers..."
            />
            <button className={`briefing-ask-submit${status === 'loading' ? ' is-loading' : ''}`} type="submit" aria-label={status === 'loading' ? 'Preparing answer' : 'Ask Me'} title={status === 'loading' ? 'Preparing answer' : 'Ask Me about news or research'} aria-busy={status === 'loading'} disabled={status === 'loading' || question.trim().length < 3}>
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" />
              </svg>
            </button>
          </div>
        </div>
      </form>
      {!pageMode && <p className="briefing-ask-disclaimer">Answers are based on RSS headlines and excerpts, which may not include the full articles.</p>}
    </section>
  );
}
