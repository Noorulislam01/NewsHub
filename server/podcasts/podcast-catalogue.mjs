// Orchestrates one full YouTube-only catalogue build.
//
// The user-facing Podcasts route and the scheduled sync route both call this, so
// discovery behaviour (which queries run, how channels are monitored, how the
// result is normalized) stays identical in both paths.
//
// Quota model: search.list costs 100 units. The 7 industry and 18 topic queries
// rotate through a 20-call budget, so one search page covers most facets on each
// build and the starting facet moves hourly. The catalogue is cached for
// PODCAST_CACHE_SECONDS (3h by default), leaving headroom for keyword searches.
import {
  discoverByQueries,
  enrichAndFilter,
  fetchChannelRss,
  fetchChannelActivity,
  mergeCatalogue,
  relevanceScore,
  searchByKeyword
} from './podcast-discovery.mjs';
import { PODCAST_CATEGORIES, PODCAST_DISCOVERY_IDS, PODCAST_INDUSTRIES, PODCAST_MIN_DURATION_SECONDS } from '../../src/features/podcasts/podcastTaxonomy.js';

function intEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
export function catalogueConfig() {
  return {
    maxPages: intEnv('PODCAST_SEARCH_MAX_PAGES', 2, { min: 1, max: 100 }),
    searchBudgetUnits: intEnv('PODCAST_SEARCH_BUDGET_UNITS', 2000, { min: 100, max: 10000 }),
    queriesPerCategory: intEnv('PODCAST_QUERIES_PER_CATEGORY', 1, { min: 1, max: 3 }),
    resultsPerQuery: intEnv('PODCAST_RESULTS_PER_QUERY', 50, { min: 10, max: 50 }),
    embeddableOnly: process.env.PODCAST_EMBEDDABLE_ONLY !== 'false',
    monitorChannels: intEnv('PODCAST_MONITOR_CHANNELS', 8, { min: 0, max: 25 }),
    minDurationSeconds: intEnv('PODCAST_MIN_DURATION_SECONDS', PODCAST_MIN_DURATION_SECONDS, { min: 300, max: 7200 })
  };
}

// Chooses the channels worth monitoring from the videos just discovered: the
// creators who contributed the most results are the most likely to be relevant,
// so their public feeds are polled for uploads the search index may not show yet.
function topChannelIds(items, limit) {
  const counts = new Map();
  for (const item of items) {
    if (!item.channelId || !/^UC[\w-]{20,}$/.test(item.channelId)) continue;
    counts.set(item.channelId, (counts.get(item.channelId) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => id);
}

async function monitorChannels(channelIds, signal) {
  const collected = [];
  const settled = await Promise.allSettled(channelIds.map(async channelId => {
    // RSS supplements the official API feed. The API lookup also refreshes the
    // channel's uploads playlist id for durable monitoring state.
    const [rss, activity] = await Promise.allSettled([
      fetchChannelRss(channelId, { signal }),
      fetchChannelActivity(channelId, { signal, maxResults: 50 })
    ]);
    const apiItems = activity.status === 'fulfilled' ? activity.value.items : [];
    const rssItems = rss.status === 'fulfilled' ? rss.value.items : [];
    return mergeCatalogue(apiItems, rssItems.map(item => ({
      ...item,
      uploadsPlaylistId: activity.status === 'fulfilled' ? activity.value.uploadsPlaylistId : ''
    })));
  }));
  for (const result of settled) {
    if (result.status === 'fulfilled') collected.push(...result.value);
  }
  return collected;
}

export async function buildPodcastCatalogue({
  categoryIds,
  extraQuery = '',
  channelIds = [],
  monitorTopChannels = true,
  sort = 'newest',
  signal
} = {}) {
  const config = catalogueConfig();
  const requestedCategories = (categoryIds?.length ? categoryIds : PODCAST_DISCOVERY_IDS);
  // Rotating which configured query each category starts on widens topical
  // coverage across builds without increasing the cost of any single build.
  const queryIndex = Math.floor(Date.now() / 3_600_000);

  const discovered = await discoverByQueries({
    categoryIds: requestedCategories,
    maxPages: config.maxPages,
    maxSearchCalls: Math.floor(config.searchBudgetUnits / 100),
    queriesPerCategory: config.queriesPerCategory,
    resultsPerQuery: config.resultsPerQuery,
    queryIndex,
    embeddableOnly: config.embeddableOnly,
    signal
  });

  let extraItems = [];
  if (extraQuery) {
    // A raw keyword is one extra search call (100 units) on top of the taxonomy.
    extraItems = await searchByKeyword(extraQuery, {
      embeddableOnly: config.embeddableOnly,
      signal
    }).catch(() => []);
  }

  const explicitChannels = [...new Set(channelIds.filter(id => /^UC[\w-]{20,}$/.test(id)))].slice(0, config.monitorChannels);
  const seeds = mergeCatalogue(discovered, extraItems);
  const monitored = monitorTopChannels
    ? topChannelIds(seeds, config.monitorChannels).filter(id => !explicitChannels.includes(id))
    : [];
  const channelFeed = explicitChannels.length || monitored.length
    ? await monitorChannels([...explicitChannels, ...monitored], signal)
    : [];

  const merged = mergeCatalogue(seeds, channelFeed);
  const enriched = await enrichAndFilter(merged, { minDurationSeconds: config.minDurationSeconds, signal });
  const sorted = sort === 'relevance'
    ? [...enriched].sort((a, b) => relevanceScore(b) - relevanceScore(a))
    : enriched;

  const items = sorted.map(item => ({
    ...item,
    categories: [...new Set([item.category, ...(item.categories || [])])].filter(Boolean),
    industryIds: [...new Set(item.industryIds || [])],
    topicIds: [...new Set([...(item.topicIds || []), ...(item.categories || [])])],
    people: [...new Set(item.people || [])]
  }));

  const channelCounts = new Map();
  for (const item of items) {
    if (!item.channelId) continue;
    const current = channelCounts.get(item.channelId);
    if (current) current.count += 1;
    else channelCounts.set(item.channelId, { id: item.channelId, name: item.channel, count: 1 });
  }
  const categoryCounts = PODCAST_CATEGORIES
    .filter(category => requestedCategories.includes(category.id))
    .map(category => ({
      id: category.id,
      label: category.label,
      count: items.filter(item => (item.topicIds || item.categories || []).includes(category.id)).length
    }));
  const industryCounts = PODCAST_INDUSTRIES
    .filter(industry => requestedCategories.includes(industry.id))
    .map(industry => ({
      id: industry.id,
      label: industry.label,
      count: items.filter(item => (item.industryIds || []).includes(industry.id)).length
    }));

  return {
    items,
    total: items.length,
    channels: [...channelCounts.values()].sort((a, b) => b.count - a.count),
    categories: categoryCounts,
    industries: industryCounts,
    topics: categoryCounts,
    monitoredChannels: [...explicitChannels, ...monitored].length,
    fetchedAt: new Date().toISOString()
  };
}

// Channel-only refresh used by the scheduler and by the app when it wants the
// freshest uploads from channels already in its catalogue. RSS supplements the
// official API, which refreshes each channel's uploads playlist and details.
export async function buildChannelFeed({ channelIds = [], sort = 'newest', signal } = {}) {
  const config = catalogueConfig();
  const ids = [...new Set(channelIds.filter(id => /^UC[\w-]{20,}$/.test(id)))].slice(0, config.monitorChannels);
  if (!ids.length) return { items: [], total: 0, monitoredChannels: 0, fetchedAt: new Date().toISOString() };
  const collected = await monitorChannels(ids, signal);
  const enriched = await enrichAndFilter(mergeCatalogue(collected), { minDurationSeconds: config.minDurationSeconds, signal });
  const items = sort === 'relevance' ? [...enriched].sort((a, b) => relevanceScore(b) - relevanceScore(a)) : enriched;
  return { items, total: items.length, monitoredChannels: ids.length, fetchedAt: new Date().toISOString() };
}
