import { withCors } from '../cors.mjs';

const CATEGORIES = [
  { id: 'ai', label: 'AI', query: 'artificial intelligence AI podcast interview' },
  { id: 'technology', label: 'Technology', query: 'technology tech podcast interview' },
  { id: 'computer-science', label: 'Computer Science', query: 'computer science programming podcast interview' },
  { id: 'science', label: 'Science', query: 'science research podcast interview' },
  { id: 'health', label: 'Health', query: 'health medicine podcast interview' },
  {
    id: 'leaders', label: 'CEOs & Founders',
    query: '"Sam Altman"|"Dario Amodei"|"Arthur Mensch"|"Patrick Collison"|"Brian Armstrong"|"Jack Dorsey"|"Vlad Tenev"|"David Velez" CEO interview podcast'
  },
  {
    id: 'scientists-engineers', label: 'Scientists & Engineers',
    query: '"Geoffrey Hinton"|"Fei-Fei Li"|"Yann LeCun"|"Andrew Ng" scientist researcher engineer interview podcast robotics'
  }
];
const DATE_RANGES = new Set(['24h', '7d', '30d', 'all']);

const json = (status, body, cache = 'no-store') => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': cache }
});

async function handlePodcasts(request) {
  if (request.method !== 'GET') return json(405, { error: 'Use GET.' });
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return json(503, { error: 'YouTube search is not configured yet. Add YOUTUBE_API_KEY to the deployment environment.' });
  const params = new URL(request.url).searchParams;
  const requestedTopics = (params.get('topics') || CATEGORIES.map(category => category.id).join(','))
    .split(',').map(value => value.trim()).filter(value => CATEGORIES.some(category => category.id === value));
  const range = DATE_RANGES.has(params.get('range')) ? params.get('range') : '7d';
  const cacheControl = params.has('refresh') ? 'no-store' : 'public, max-age=1800, s-maxage=1800';
  const categories = CATEGORIES.filter(category => requestedTopics.includes(category.id));
  if (!categories.length) return json(200, { items: [] }, cacheControl);
  try {
    const rangeMs = { '24h': 24 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000, '30d': 30 * 24 * 60 * 60 * 1000 }[range];
    const since = rangeMs ? new Date(Date.now() - rangeMs).toISOString() : '';
    const groups = await Promise.all(categories.map(async category => {
        const url = new URL('https://www.googleapis.com/youtube/v3/search');
        const searchParams = new URLSearchParams({
          part: 'snippet', type: 'video', q: category.query, maxResults: '50',
          order: range === 'all' || range === '30d' ? 'viewCount' : 'date', videoDuration: 'long', safeSearch: 'moderate', relevanceLanguage: 'en', key
        });
        if (since) searchParams.set('publishedAfter', since);
        url.search = searchParams;
        const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(9000) });
        const data = await response.json();
        if (!response.ok) {
          const reason = data?.error?.errors?.[0]?.reason || '';
          const apiMessage = data?.error?.message;
          const message = reason === 'quotaExceeded' || reason === 'dailyLimitExceeded'
            ? 'YouTube search quota reached. Please try again after the quota resets.'
            : apiMessage
              ? `YouTube API error${reason ? ` (${reason})` : ''}: ${apiMessage}`
              : 'YouTube could not load podcast results. Check the API key and YouTube Data API access.';
          throw new Error(message);
        }
        return (data.items || []).map(item => ({
          id: item.id?.videoId,
          title: item.snippet?.title || 'Untitled video',
          channel: item.snippet?.channelTitle || 'YouTube',
          description: item.snippet?.description || '',
          publishedAt: item.snippet?.publishedAt || '',
          thumbnail: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.medium?.url || '',
          category: category.label,
          url: `https://www.youtube.com/watch?v=${encodeURIComponent(item.id?.videoId || '')}`
        })).filter(item => item.id);
    }));
    const byId = new Map();
    for (const item of groups.flat()) {
      const current = byId.get(item.id);
      if (current) current.categories = [...new Set([...current.categories, item.category])];
      else byId.set(item.id, { ...item, categories: [item.category] });
    }
    const items = [...byId.values()].sort((a, b) => range === 'all' || range === '30d'
      ? Date.parse(a.publishedAt) - Date.parse(b.publishedAt)
      : Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
    return json(200, { items }, cacheControl);
  } catch (error) {
    return json(502, { error: error.message || 'Could not load YouTube podcasts.' });
  }
}

export default { fetch: withCors(handlePodcasts) };
