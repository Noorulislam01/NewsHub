// YouTube-only discovery helpers for the Podcast Intelligence Engine.
//
// Everything here talks to the official YouTube Data API v3 or YouTube's public
// channel RSS feed. No scraping, no third-party download services, and no video
// or audio re-hosting: the engine only reads metadata a creator has published.
//
// Quota note: search.list costs 100 units per call while videos.list,
// channels.list and playlistItems.list cost 1 unit each. Discovery is therefore
// keyed on a small number of search calls per request and enrichment is batched.

import { PODCAST_CATEGORIES, PODCAST_CATEGORY_IDS, PODCAST_INDUSTRIES, PODCAST_INDUSTRY_IDS, classifyPodcastDimensions, classifyPodcastVideo, isPodcastOrInterview, parseIsoDuration } from '../../src/features/podcasts/podcastTaxonomy.js';

const SEARCH_ENDPOINT = 'https://www.googleapis.com/youtube/v3/search';
const VIDEOS_ENDPOINT = 'https://www.googleapis.com/youtube/v3/videos';
const CHANNELS_ENDPOINT = 'https://www.googleapis.com/youtube/v3/channels';
const PLAYLIST_ITEMS_ENDPOINT = 'https://www.googleapis.com/youtube/v3/playlistItems';
const RSS_ENDPOINT = 'https://www.youtube.com/feeds/videos.xml';

const CATEGORY_BY_ID = new Map(PODCAST_CATEGORIES.map(category => [category.id, category]));
const INDUSTRY_BY_ID = new Map(PODCAST_INDUSTRIES.map(industry => [industry.id, industry]));

export class YouTubeError extends Error {
  constructor(message, { status = 502, reason = '', quota = false } = {}) {
    super(message);
    this.name = 'YouTubeError';
    this.status = status;
    this.reason = reason;
    this.quota = quota;
  }
}

export function youtubeApiKey() {
  return String(process.env.YOUTUBE_API_KEY || '').trim();
}

function isQuotaReason(reason) {
  return /quota|rateLimit/i.test(String(reason || ''));
}

async function callApi(endpoint, params, { key, signal } = {}) {
  const url = new URL(endpoint);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value));
  }
  url.searchParams.set('key', key);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(9000)]) : AbortSignal.timeout(9000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const reason = payload?.error?.errors?.[0]?.reason || '';
        const quota = isQuotaReason(reason);
        if ([500, 502, 503, 504].includes(response.status) && attempt < 2) continue;
        const message = quota
          ? 'The YouTube Data API quota for today is exhausted. New discovery is paused until it resets.'
          : `YouTube API error${reason ? ` (${reason})` : ''}: ${payload?.error?.message || `HTTP ${response.status}`}`;
        throw new YouTubeError(message, { status: quota ? 429 : 502, reason, quota });
      }
      return payload;
    } catch (error) {
      if (error instanceof YouTubeError || error?.name === 'AbortError' || attempt === 2) throw error;
    }
  }
  throw new YouTubeError('YouTube API request failed after retries.');
}

function bestThumbnail(thumbnails) {
  if (!thumbnails) return '';
  return thumbnails.maxres?.url || thumbnails.standard?.url || thumbnails.high?.url || thumbnails.medium?.url || thumbnails.default?.url || '';
}

export function watchUrl(videoId) {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

export function embedUrl(videoId) {
  return `https://www.youtube.com/embed/${encodeURIComponent(videoId)}`;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (!total) return '';
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = value => String(value).padStart(2, '0');
  return hours ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

function baseItem(videoId) {
  return {
    id: videoId,
    title: '',
    description: '',
    channel: 'YouTube',
    channelId: '',
    thumbnail: '',
    publishedAt: '',
    url: watchUrl(videoId),
    embedUrl: embedUrl(videoId),
    duration: 0,
    durationText: '',
    category: '',
    categories: [],
    industryIds: [],
    topicIds: [],
    people: [],
    stats: { views: 0, likes: 0 },
    embeddable: true,
    liveBroadcast: false,
    source: 'youtube'
  };
}

function normalizeSearchItem(item, categoryId) {
  const videoId = item?.id?.videoId;
  if (!videoId) return null;
  const snippet = item.snippet || {};
  const text = `${snippet.title || ''} ${snippet.description || ''} ${snippet.channelTitle || ''}`;
  const topicFallback = PODCAST_CATEGORY_IDS.includes(categoryId) ? categoryId : '';
  const { category, categories } = classifyPodcastVideo(text, topicFallback);
  const dimensions = classifyPodcastDimensions({ title: snippet.title, description: snippet.description, channel: snippet.channelTitle }, categoryId);
  return {
    ...baseItem(videoId),
    title: snippet.title || 'Untitled video',
    description: snippet.description || '',
    channel: snippet.channelTitle || 'YouTube',
    channelId: snippet.channelId || '',
    thumbnail: bestThumbnail(snippet.thumbnails),
    publishedAt: snippet.publishedAt || '',
    category,
    categories: [...new Set([...(topicFallback ? [topicFallback] : []), ...categories])],
    ...dimensions,
    topicIds: [...new Set([...dimensions.topicIds, ...(topicFallback ? [topicFallback] : []), ...categories])]
  };
}

// Runs every configured query for the requested categories and returns the raw
// results tagged with the category that found them. `queryIndex` rotates which
// query of a category runs first so repeated syncs exercise all of them without
// multiplying quota cost in a single call.
export async function discoverByQueries({
  categoryIds,
  publishedAfter = '',
  publishedBefore = '',
  maxPages = 2,
  maxSearchCalls = Number.MAX_SAFE_INTEGER,
  queriesPerCategory = 1,
  resultsPerQuery = 50,
  queryIndex = 0,
  embeddableOnly = true,
  signal
} = {}) {
  const key = youtubeApiKey();
  if (!key) throw new YouTubeError('YouTube discovery is not configured yet. Add YOUTUBE_API_KEY to the environment.', { status: 503 });
  const descriptors = (categoryIds?.length ? categoryIds : [...PODCAST_INDUSTRY_IDS, ...PODCAST_CATEGORY_IDS])
    .map(id => INDUSTRY_BY_ID.get(id) || CATEGORY_BY_ID.get(id))
    .filter(Boolean);
  const rotation = descriptors.length ? queryIndex % descriptors.length : 0;
  const rotatedDescriptors = [...descriptors.slice(rotation), ...descriptors.slice(0, rotation)];

  const results = [];
  const seen = new Set();
  let searchCalls = 0;
  const jobs = rotatedDescriptors.flatMap(category => Array.from(
    { length: Math.min(queriesPerCategory, category.queries.length) },
    (_, offset) => ({ category, query: category.queries[(queryIndex + offset) % category.queries.length] })
  ));
  // Cover every industry/topic query with one page before spending the remaining
  // quota on deeper pages. This avoids starvation of the later discovery facets.
  for (let page = 0; page < maxPages; page++) {
    for (const { category, query } of jobs) {
      if (searchCalls >= maxSearchCalls) return results;
      let pageToken = '';
      let payload;
      for (let currentPage = 0; currentPage <= page; currentPage++) {
        payload = await callApi(SEARCH_ENDPOINT, {
          part: 'snippet',
          type: 'video',
          q: query,
          order: 'date',
          maxResults: Math.min(50, Math.max(1, resultsPerQuery)),
          videoDuration: 'long',
          safeSearch: 'moderate',
          relevanceLanguage: 'en',
          ...(embeddableOnly ? { videoEmbeddable: 'true' } : {}),
          ...(publishedAfter ? { publishedAfter } : {}),
          ...(publishedBefore ? { publishedBefore } : {}),
          ...(pageToken ? { pageToken } : {})
        }, { key, signal });
        searchCalls += 1;
        if (currentPage < page) pageToken = payload.nextPageToken || '';
        if (currentPage < page && !pageToken) break;
      }
      for (const item of payload?.items || []) {
        const normalized = normalizeSearchItem(item, category.id);
        if (!normalized || seen.has(normalized.id)) continue;
        seen.add(normalized.id);
        results.push(normalized);
      }
    }
  }
  return results;
}

// One-off search for a raw user keyword. It deliberately bypasses the curated
// taxonomy so the Podcasts search box can ask YouTube directly, then lets the
// shared classifier place whatever comes back.
export async function searchByKeyword(query, { publishedAfter = '', embeddableOnly = true, signal } = {}) {
  const key = youtubeApiKey();
  if (!key) throw new YouTubeError('YouTube discovery is not configured yet. Add YOUTUBE_API_KEY to the environment.', { status: 503 });
  const payload = await callApi(SEARCH_ENDPOINT, {
    part: 'snippet',
    type: 'video',
    q: String(query || '').slice(0, 120),
    order: 'date',
    maxResults: 50,
    videoDuration: 'long',
    safeSearch: 'moderate',
    relevanceLanguage: 'en',
    ...(embeddableOnly ? { videoEmbeddable: 'true' } : {}),
    ...(publishedAfter ? { publishedAfter } : {})
  }, { key, signal });
  return (payload.items || []).map(item => normalizeSearchItem(item, '')).filter(Boolean);
}

// videos.list is 1 unit per call and accepts up to 50 ids. Missing metadata is
// left empty rather than invented. Batches are independent and cost one unit
// each, so they run together to keep a large catalogue build inside the request
// time budget; the first failure (quota, auth) still propagates to the caller.
export async function fetchVideoDetails(videoIds, { signal } = {}) {
  const key = youtubeApiKey();
  if (!key) throw new YouTubeError('YouTube discovery is not configured yet. Add YOUTUBE_API_KEY to the environment.', { status: 503 });
  const ids = [...new Set((videoIds || []).filter(Boolean))];
  const batches = [];
  for (let index = 0; index < ids.length; index += 50) batches.push(ids.slice(index, index + 50));
  const results = await Promise.all(batches.map(batch => callApi(VIDEOS_ENDPOINT, {
    part: 'snippet,contentDetails,statistics,status',
    id: batch.join(','),
    maxResults: 50
  }, { key, signal })));
  const details = new Map();
  for (const payload of results) {
    for (const item of payload.items || []) details.set(item.id, item);
  }
  return details;
}

export function mergeVideoDetails(item, resource) {
  if (!resource) return item;
  const snippet = resource.snippet || {};
  const text = `${snippet.title || item.title} ${snippet.description || item.description} ${snippet.channelTitle || item.channel}`;
  const { category, categories } = classifyPodcastVideo(text, item.category);
  const dimensions = classifyPodcastDimensions({
    title: snippet.title || item.title,
    description: snippet.description || item.description,
    channel: snippet.channelTitle || item.channel
  });
  const duration = parseIsoDuration(resource.contentDetails?.duration);
  return {
    ...item,
    title: snippet.title || item.title,
    description: snippet.description || item.description,
    channel: snippet.channelTitle || item.channel,
    channelId: snippet.channelId || item.channelId,
    thumbnail: bestThumbnail(snippet.thumbnails) || item.thumbnail,
    publishedAt: snippet.publishedAt || item.publishedAt,
    duration,
    durationText: formatDuration(duration),
    category,
    categories: [...new Set([item.category, ...(item.categories || []), category, ...categories])],
    industryIds: [...new Set([...(item.industryIds || []), ...dimensions.industryIds])],
    topicIds: [...new Set([...(item.topicIds || []), ...dimensions.topicIds, ...categories])],
    people: [...new Set([...(item.people || []), ...dimensions.people])],
    stats: {
      views: Number(resource.statistics?.viewCount) || 0,
      likes: Number(resource.statistics?.likeCount) || 0
    },
    embeddable: resource.status?.embeddable !== false,
    liveBroadcast: snippet.liveBroadcastContent === 'live'
  };
}

// Adds durations, real view counts and embeddability, then drops anything that is
// not a long-form, embeddable recording (clips, live streams, short posts).
export async function enrichAndFilter(items, { minDurationSeconds = 1200, signal } = {}) {
  if (!items.length) return items;
  const details = await fetchVideoDetails(items.map(item => item.id), { signal });
  const enriched = items.map(item => mergeVideoDetails(item, details.get(item.id)));
  return enriched.filter(item => {
    if (item.liveBroadcast) return false;
    if (item.embeddable === false) return false;
    if (!isPodcastOrInterview(item)) return false;
    // A missing duration (video removed or not returned) is kept so a genuine
    // result is not silently hidden, but a known short duration is filtered out.
    if (item.duration && item.duration < minDurationSeconds) return false;
    return true;
  });
}

// channels.list resolves a channel's uploads playlist (1 unit). The playlist is
// then read with playlistItems.list (1 unit) as an API fallback for channels
// whose RSS feed is unavailable.
export async function fetchChannelActivity(channelId, { signal, maxResults = 15 } = {}) {
  const key = youtubeApiKey();
  if (!key) throw new YouTubeError('YouTube discovery is not configured yet. Add YOUTUBE_API_KEY to the environment.', { status: 503 });
  const payload = await callApi(CHANNELS_ENDPOINT, {
    part: 'contentDetails,snippet',
    id: channelId,
    maxResults: 1
  }, { key, signal });
  const channel = payload.items?.[0];
  const uploads = channel?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) return { items: [], channelTitle: channel?.snippet?.title || '', uploadsPlaylistId: '' };
  const playlist = await callApi(PLAYLIST_ITEMS_ENDPOINT, {
    part: 'snippet,contentDetails',
    playlistId: uploads,
    maxResults: Math.min(50, Math.max(1, maxResults))
  }, { key, signal });
  const items = (playlist.items || []).map(entry => {
    const videoId = entry.contentDetails?.videoId || entry.snippet?.resourceId?.videoId;
    if (!videoId) return null;
    const snippet = entry.snippet || {};
    const categoryFallback = classifyPodcastVideo(`${snippet.title} ${snippet.description}`).category;
    const dimensions = classifyPodcastDimensions({ title: snippet.title, description: snippet.description, channel: snippet.channelTitle || channel?.snippet?.title });
    return {
      ...baseItem(videoId),
      title: snippet.title || 'Untitled video',
      description: snippet.description || '',
      channel: snippet.channelTitle || channel?.snippet?.title || 'YouTube',
      channelId: snippet.channelId || channelId,
      uploadsPlaylistId: uploads,
      thumbnail: bestThumbnail(snippet.thumbnails),
      publishedAt: entry.contentDetails?.videoPublishedAt || snippet.publishedAt || '',
      category: categoryFallback,
      categories: [categoryFallback],
      ...dimensions
    };
  }).filter(Boolean);
  return { items, channelTitle: channel?.snippet?.title || '', uploadsPlaylistId: uploads };
}

function decodeXml(value = '') {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&')
    .trim();
}

function xmlText(source, tag) {
  const match = source.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? decodeXml(match[1].replace(/<[^>]+>/g, ' ')) : '';
}

// YouTube's public channel feed. It costs no API quota and is the preferred way
// to notice a new upload on a channel we already follow; the Data API remains the
// primary discovery path for channels we have not seen yet.
export function parseChannelRss(xml, fallbackChannelId = '') {
  const entries = [...String(xml || '').matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map(([, entry]) => {
    const videoId = xmlText(entry, 'yt:videoId');
    if (!videoId) return null;
    const channelId = xmlText(entry, 'yt:channelId') || fallbackChannelId;
    const title = xmlText(entry, 'title') || 'Untitled video';
    const description = xmlText(entry, 'media:description');
    const thumbnail = entry.match(/<media:thumbnail\b[^>]*url="([^"]+)"/i)?.[1] || '';
    const { category, categories } = classifyPodcastVideo(`${title} ${description}`);
    const dimensions = classifyPodcastDimensions({ title, description, channel: xmlText(entry, 'name') || 'YouTube' });
    return {
      ...baseItem(videoId),
      title,
      description,
      channel: xmlText(entry, 'name') || 'YouTube',
      channelId,
      thumbnail,
      publishedAt: xmlText(entry, 'published'),
      category,
      categories,
      ...dimensions
    };
  }).filter(Boolean);
  return entries;
}

export async function fetchChannelRss(channelId, { signal } = {}) {
  if (!/^UC[\w-]{20,}$/.test(String(channelId || ''))) return { items: [], channelTitle: '' };
  const url = `${RSS_ENDPOINT}?channel_id=${encodeURIComponent(channelId)}`;
  const response = await fetch(url, {
    headers: { Accept: 'application/atom+xml, application/xml, text/xml' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new YouTubeError(`Channel feed returned HTTP ${response.status}.`, { status: 502 });
  const xml = await response.text();
  const items = parseChannelRss(xml, channelId);
  return { items, channelTitle: items[0]?.channel || '' };
}

// Merges any number of catalogue lists, keeps the newest metadata for each video
// id (so a later enrichment wins over an earlier search snippet), and sorts
// newest-first by real publication time.
export function mergeCatalogue(...lists) {
  const byId = new Map();
  for (const list of lists) {
    for (const item of list || []) {
      if (!item?.id) continue;
      const current = byId.get(item.id);
      if (!current) { byId.set(item.id, item); continue; }
      const merged = { ...current, ...item };
      merged.categories = [...new Set([...(current.categories || []), ...(item.categories || [])])];
      merged.industryIds = [...new Set([...(current.industryIds || []), ...(item.industryIds || [])])];
      merged.topicIds = [...new Set([...(current.topicIds || []), ...(item.topicIds || [])])];
      merged.people = [...new Set([...(current.people || []), ...(item.people || [])])];
      merged.stats = {
        views: Math.max(current.stats?.views || 0, item.stats?.views || 0),
        likes: Math.max(current.stats?.likes || 0, item.stats?.likes || 0)
      };
      byId.set(item.id, merged);
    }
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
}

// Relevance blends freshness with audience interest. It powers the "relevance"
// sort without hiding brand-new uploads that have not accumulated views yet.
export function relevanceScore(item, now = Date.now()) {
  const ageHours = item.publishedAt ? Math.max(0, (now - Date.parse(item.publishedAt)) / 3_600_000) : 24 * 365;
  const freshness = 1 / (1 + ageHours / 48);
  const views = Math.log10((item.stats?.views || 0) + 10) / 6;
  const likes = Math.log10((item.stats?.likes || 0) + 10) / 6;
  return freshness * 0.6 + Math.min(1, views) * 0.3 + Math.min(1, likes) * 0.1;
}
