// Podcast Intelligence Engine discovery endpoint.
//
// YouTube is the only content source. This route builds (or serves a cached copy
// of) the podcast catalogue and returns normalized video metadata. All filtering
// the reader applies — publication date window, category, channel, keyword, sort
// order — happens on the client against this catalogue, so switching a filter
// never triggers another YouTube search.
//
// Caching: the catalogue URL is stable and cached at the CDN edge for
// PODCAST_CACHE_SECONDS, which keeps discovery well inside the YouTube quota. A
// `refresh` request bypasses the cache, and a keyword search gets its own shorter
// cache key. The default cache window matches the three-hour channel monitor.
import { withCors } from '../cors.mjs';
import { buildPodcastCatalogue } from '../server/podcasts/podcast-catalogue.mjs';
import { YouTubeError, enrichAndFilter, searchByKeyword, relevanceScore } from '../server/podcasts/podcast-discovery.mjs';
import { PODCAST_CATEGORIES, PODCAST_DISCOVERY_IDS, PODCAST_INDUSTRIES, isPodcastOrInterview } from '../src/features/podcasts/podcastTaxonomy.js';
import { podcastStoreEnabled, readPodcastCatalogue, savePodcastVideos } from '../server/podcasts/podcast-store.mjs';

function json(status, body, cache = 'no-store') {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache }
  });
}

async function handlePodcasts(request) {
  if (request.method !== 'GET') return json(405, { error: 'Use GET.' });
  const params = new URL(request.url).searchParams;
  const refresh = params.has('refresh');
  const query = (params.get('q') || '').trim().slice(0, 120);
  const sort = params.get('sort') === 'relevance' ? 'relevance' : 'newest';
  const requestedCategories = (params.get('categories') || '')
    .split(',').map(value => value.trim())
    .filter(id => PODCAST_DISCOVERY_IDS.includes(id));
  const channelIds = (params.get('channels') || '')
    .split(',').map(value => value.trim())
    .filter(id => /^UC[\w-]{20,}$/.test(id));

  const cacheSeconds = query
    ? Number(process.env.PODCAST_QUERY_CACHE_SECONDS) || 3600
    : Number(process.env.PODCAST_CACHE_SECONDS) || 3 * 60 * 60;
  const cacheControl = refresh
    ? 'no-store'
    : `public, s-maxage=${cacheSeconds}, stale-while-revalidate=${Math.max(cacheSeconds, 86400)}`;

  if (!process.env.YOUTUBE_API_KEY) {
    return json(503, { error: 'YouTube discovery is not configured yet. Add YOUTUBE_API_KEY to the deployment environment.' }, 'no-store');
  }

  const controller = new AbortController();
  // A full build runs one search per category plus batched enrichment, so the
  // route allows up to a minute; the abort still fires early enough to return a
  // clean error instead of a platform timeout (maxDuration is 60s).
  const timeout = setTimeout(() => controller.abort(), 55000);
  try {
    // Serve the durable catalogue without spending YouTube quota. Discovery is
    // refreshed by the cron job or an explicit user refresh.
    if (!query && !refresh && podcastStoreEnabled()) {
      const stored = await readPodcastCatalogue();
      if (stored?.total) {
        const items = (stored.items || []).filter(isPodcastOrInterview);
        return json(200, {
          ...stored, items, total: items.length, source: 'youtube', range: 'all', fetchedAt: stored.lastSyncedAt || new Date().toISOString(),
          categories: PODCAST_CATEGORIES.map(category => ({
            id: category.id, label: category.label,
            count: items.filter(item => (item.topicIds || item.categories || []).includes(category.id)).length
          })),
          topics: PODCAST_CATEGORIES.map(category => ({
            id: category.id, label: category.label,
            count: items.filter(item => (item.topicIds || item.categories || []).includes(category.id)).length
          })),
          industries: PODCAST_INDUSTRIES.map(industry => ({
            id: industry.id, label: industry.label,
            count: items.filter(item => (item.industryIds || []).includes(industry.id)).length
          }))
        }, cacheControl);
      }
    }
    const catalogue = query
      ? await (async () => {
          const found = await searchByKeyword(query, { signal: controller.signal });
          const items = await enrichAndFilter(found, { signal: controller.signal });
          if (sort === 'relevance') items.sort((a, b) => relevanceScore(b) - relevanceScore(a));
          const channels = [...new Map(items.filter(item => item.channelId).map(item => [item.channelId, {
            id: item.channelId, name: item.channel, count: items.filter(video => video.channelId === item.channelId).length
          }])).values()];
          return { items, total: items.length, channels, monitoredChannels: 0, fetchedAt: new Date().toISOString() };
        })()
      : await buildPodcastCatalogue({
          categoryIds: requestedCategories.length ? requestedCategories : PODCAST_DISCOVERY_IDS,
          channelIds,
          sort,
          signal: controller.signal
        });
    if (podcastStoreEnabled()) await savePodcastVideos(catalogue.items, { syncMode: query ? 'query' : 'discovery' });
    return json(200, {
      ...catalogue,
      source: 'youtube',
      range: 'all',
      categories: catalogue.categories?.length
        ? catalogue.categories
        : PODCAST_CATEGORIES.map(category => ({ id: category.id, label: category.label, count: catalogue.items.filter(item => (item.topicIds || item.categories || []).includes(category.id)).length })),
      topics: catalogue.topics?.length
        ? catalogue.topics
        : PODCAST_CATEGORIES.map(topic => ({ id: topic.id, label: topic.label, count: catalogue.items.filter(item => (item.topicIds || item.categories || []).includes(topic.id)).length })),
      industries: catalogue.industries?.length
        ? catalogue.industries
        : PODCAST_INDUSTRIES.map(industry => ({ id: industry.id, label: industry.label, count: catalogue.items.filter(item => (item.industryIds || []).includes(industry.id)).length }))
    }, cacheControl);
  } catch (error) {
    if (error?.name === 'AbortError') {
      return json(504, { error: 'YouTube discovery took too long. Try again in a moment.' }, 'no-store');
    }
    if (error instanceof YouTubeError) {
      return json(error.status, { error: error.message, quota: error.quota }, 'no-store');
    }
    console.error('Podcast discovery failed:', error?.message || error);
    return json(502, { error: 'Could not load the YouTube podcast catalogue. Please try again.' }, 'no-store');
  } finally {
    clearTimeout(timeout);
  }
}

export default { fetch: withCors(handlePodcasts) };
