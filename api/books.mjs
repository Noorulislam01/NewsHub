const TOPICS = {
  all: 'subject:psychology OR subject:philosophy OR subject:"human behavior" OR subject:"artificial intelligence"',
  psychology: 'subject:psychology',
  behavior: 'subject:"human behavior" OR subject:"behavioral sciences" OR subject:"social psychology"',
  philosophy: 'subject:philosophy OR subject:ethics',
  ai: 'subject:"artificial intelligence" OR subject:"machine learning"'
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status >= 200 && status < 300
        ? 's-maxage=900, stale-while-revalidate=3600'
        : 'no-store'
    }
  });
}

function normalizeBook(book) {
  const key = typeof book.key === 'string' ? book.key : '';
  const subjects = Array.isArray(book.subject) ? book.subject.slice(0, 6) : [];
  const firstSentence = Array.isArray(book.first_sentence) ? book.first_sentence[0] : book.first_sentence;
  return {
    id: key || `${book.title || 'book'}-${book.cover_i || ''}`,
    key,
    title: book.title || 'Untitled book',
    authors: Array.isArray(book.author_name) ? book.author_name.slice(0, 5) : [],
    year: book.first_publish_year || null,
    cover: book.cover_i ? `https://covers.openlibrary.org/b/id/${book.cover_i}-M.jpg` : '',
    subjects,
    description: typeof firstSentence === 'string' ? firstSentence : '',
    ratingAverage: book.ratings_average != null && Number.isFinite(Number(book.ratings_average)) && Number(book.ratings_average) > 0
      ? Number(book.ratings_average)
      : null,
    ratingCount: Number.isFinite(Number(book.ratings_count)) ? Number(book.ratings_count) : 0,
    wantToReadCount: Number.isFinite(Number(book.want_to_read_count)) ? Number(book.want_to_read_count) : 0,
    editionCount: Number.isFinite(Number(book.edition_count)) ? Number(book.edition_count) : 0,
    hasFullText: Boolean(book.has_fulltext),
    publicScan: Boolean(book.public_scan_b),
    url: key ? `https://openlibrary.org${key}` : 'https://openlibrary.org'
  };
}

export default {
  async fetch(request) {
    if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
    const params = new URL(request.url).searchParams;
    const topic = TOPICS[params.get('topic')] ? params.get('topic') : 'all';
    const query = (params.get('q') || '').trim().slice(0, 160);
    const page = Math.max(1, Math.min(100, Number.parseInt(params.get('page') || '1', 10) || 1));
    const limit = Math.max(10, Math.min(50, Number.parseInt(params.get('limit') || '20', 10) || 20));
    const openLibraryQuery = query
      ? `(${TOPICS[topic]}) AND (${query})`
      : TOPICS[topic];
    const url = new URL('https://openlibrary.org/search.json');
    url.searchParams.set('q', openLibraryQuery);
    // Request only fields exposed by Open Library's work-search schema. An
    // unsupported field can reject the whole search, leaving cached page one
    // visible while every newly requested page fails.
    url.searchParams.set('fields', 'key,title,author_name,first_publish_year,cover_i,subject,first_sentence,ratings_count,want_to_read_count,edition_count,has_fulltext');
    url.searchParams.set('page', String(page));
    url.searchParams.set('limit', String(limit));

    const controller = new AbortController();
    // Leave a small margin inside the 15-second Vercel function limit while
    // allowing slower Open Library search pages more time to respond.
    const timeout = setTimeout(() => controller.abort(), 13_000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'OneNewsHub/1.0 (book discovery; https://github.com/Noorulislam01/NewsHub)'
        }
      });
      if (!response.ok && topic === 'all' && response.status >= 500) {
        // Open Library can fail on the broad multi-subject query, especially
        // on later pages. Retry as smaller topic searches and merge by work ID.
        const topicKeys = ['psychology', 'behavior', 'philosophy', 'ai'];
        const topicLimit = Math.min(15, Math.max(8, Math.ceil(limit / topicKeys.length) + 3));
        const topicResponses = await Promise.all(topicKeys.map(topicKey => {
          const topicUrl = new URL(url);
          const topicQuery = query
            ? `(${TOPICS[topicKey]}) AND (${query})`
            : TOPICS[topicKey];
          topicUrl.searchParams.set('q', topicQuery);
          topicUrl.searchParams.set('limit', String(topicLimit));
          return fetch(topicUrl, {
            signal: controller.signal,
            headers: {
              Accept: 'application/json',
              'User-Agent': 'OneNewsHub/1.0 (book discovery; https://github.com/Noorulislam01/NewsHub)'
            }
          });
        }));
        const successfulResponses = topicResponses.filter(topicResponse => topicResponse.ok);
        if (successfulResponses.length) {
          const topicPayloads = await Promise.all(successfulResponses.map(topicResponse => topicResponse.json()));
          const uniqueBooks = new Map();
          for (const topicPayload of topicPayloads) {
            for (const book of topicPayload.docs || []) {
              if (book.key && !uniqueBooks.has(book.key)) uniqueBooks.set(book.key, book);
            }
          }
          const books = [...uniqueBooks.values()];
          const total = topicPayloads.reduce((sum, topicPayload) => sum + (Number(topicPayload.numFound) || 0), 0);
          return json({ books: books.slice(0, limit).map(normalizeBook), total, page, limit });
        }
      }
      if (!response.ok) return json({ error: `Book catalog returned HTTP ${response.status}.` }, 502);
      const payload = await response.json();
      return json({
        books: (payload.docs || []).map(normalizeBook),
        total: Number(payload.numFound) || 0,
        page,
        limit
      });
    } catch (error) {
      const message = error?.name === 'AbortError' ? 'The book catalog timed out.' : 'Could not reach the book catalog.';
      return json({ error: message }, 502);
    } finally {
      clearTimeout(timeout);
    }
  }
};
