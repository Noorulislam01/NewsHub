import { useState } from 'react';
import { articleKey, storage } from '../../../shared/storage.js';
import { apiUrl } from '../../../shared/apiBase.js';
import { getUserGeminiKey } from '../../../shared/aiKey.js';
import MarkdownText from '../../../shared/MarkdownText.jsx';

const SUMMARY_ENDPOINT = apiUrl('/api/summarize');

function summaryCacheKey(article) {
  const key = articleKey(article);
  return article.kind === 'book' ? `inh_book_sum_v2_${key}` : `inh_sum_${key}`;
}

function readCachedSummary(article) {
  const cached = storage.get(summaryCacheKey(article), null);
  return cached?.text
    ? { status: 'done', text: cached.text, basis: cached.basis, sources: cached.sources || [] }
    : { status: 'idle', text: '', basis: '', sources: [] };
}

export default function ArticleSummary({ article, canSummarize, onRequireLogin }) {
  const [summary, setSummary] = useState(() => readCachedSummary(article));
  const [open, setOpen] = useState(false);

  async function handleToggle() {
    if (!canSummarize) {
      onRequireLogin?.('Sign in to summarize this article.');
      return;
    }
    if (summary.status === 'loading') return;
    if (summary.status === 'done') {
      setOpen(current => !current);
      return;
    }
    setOpen(true);
    setSummary({ status: 'loading', text: '', basis: '' });
    try {
      const isBook = article.kind === 'book';
      const response = await fetch(SUMMARY_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          geminiApiKey: getUserGeminiKey() || '',
          ...(isBook
            ? {
                kind: 'book',
                url: article.link,
                title: article.title,
                snippet: article.summary || '',
                book: {
                  key: article.book?.key || '',
                  authors: article.book?.authors || [],
                  year: article.book?.year || null,
                  subjects: article.book?.subjects || [],
                  readerInterest: article.readerInterest || ''
                }
              }
            : { url: article.link, title: article.title, snippet: article.summary || '' })
        })
      });
      let data = {};
      try { data = await response.json(); } catch {}
      if (!response.ok || !data.summary) {
        const message = response.status === 404
          ? 'The summary API returned 404. Check this deployment includes the /api/summarize function.'
          : (data.error || 'Could not summarize this article.');
        throw new Error(message);
      }

      const result = { status: 'done', text: data.summary, basis: data.basis || '', sources: data.sources || [] };
      storage.set(summaryCacheKey(article), { text: result.text, basis: result.basis, sources: result.sources });
      setSummary(result);
    } catch (error) {
      setSummary({ status: 'error', text: error?.message || 'Could not summarize this article.', basis: '' });
    }
  }

  return (
    <div className="summary-control">
      <button className="sum-btn" type="button" onClick={handleToggle} aria-expanded={open}>
        {summary.status === 'loading' ? 'Summarizing...' : summary.status === 'error' ? 'Retry summary' : (open ? 'Hide summary' : 'Summary')}
      </button>
      {open && (
        <div className="sum-box ui" aria-live="polite">
          {summary.status === 'loading' && <div className="sum-loading">{article.kind === 'book' ? 'Preparing a book overview…' : 'Reading the article and writing a summary…'}</div>}
          {summary.status === 'error' && <div className="sum-err">{summary.text}{article.kind === 'book' ? '' : ' You can still tap the card to read it.'}</div>}
          {summary.status === 'done' && (
            <>
              <div className="sum-text"><MarkdownText text={summary.text} /></div>
              {article.kind === 'book'
                ? <>
                    <div className="sum-note">Built from available online book descriptions, not the full book text.</div>
                    {summary.sources?.length > 0 && <div className="sum-sources"><strong>Sources</strong>{summary.sources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a>)}</div>}
                  </>
                : summary.basis === 'snippet' && <div className="sum-note">Based on the headline and short preview only (the full article could not be read).</div>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
