// Scheduled podcast discovery.
//
// This is the automation entry point for the Podcast Intelligence Engine. It is
// wired to a Vercel cron (see vercel.json) and can also be called manually with
// the sync token when one is configured.
//
// Modes:
//   discovery (default) — run the full keyword + channel discovery build. Costs
//                         ~2000 YouTube quota units (10 search calls).
//   channels            — poll known uploads playlists and public RSS feeds.
//   metadata            — refresh stored video details and statistics.
//
// Intervals are configured by whatever schedule calls this route; the defaults in
// vercel.json are intentionally conservative because search.list is the expensive
// YouTube endpoint and the daily quota is shared across the whole deployment.
import { withCors } from '../cors.mjs';
import { buildPodcastCatalogue, buildChannelFeed } from '../server/podcasts/podcast-catalogue.mjs';
import { YouTubeError, fetchVideoDetails, mergeVideoDetails } from '../server/podcasts/podcast-discovery.mjs';
import { PODCAST_DISCOVERY_IDS } from '../src/features/podcasts/podcastTaxonomy.js';
import { readMonitoredChannels, readPodcastCatalogue, savePodcastVideos } from '../server/podcasts/podcast-store.mjs';

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function authorized(request, params) {
  const expected = String(process.env.PODCAST_SYNC_TOKEN || '').trim();
  const cronSecret = String(process.env.CRON_SECRET || '').trim();
  const authorization = request.headers.get('authorization') || '';
  if (cronSecret && authorization === `Bearer ${cronSecret}`) return true;
  if (!expected && !cronSecret) return !process.env.VERCEL;
  const provided = request.headers.get('x-sync-token') || params.get('token') || '';
  return provided === expected;
}

async function handleSync(request) {
  if (!['GET', 'POST'].includes(request.method)) return json(405, { error: 'Use GET or POST.' });
  const params = new URL(request.url).searchParams;
  if (!authorized(request, params)) return json(401, { error: 'Invalid sync token.' });
  if (!process.env.YOUTUBE_API_KEY) {
    return json(503, { error: 'YouTube discovery is not configured yet. Add YOUTUBE_API_KEY to the deployment environment.' });
  }

  const mode = ['channels', 'discovery', 'metadata'].includes(params.get('mode')) ? params.get('mode') : 'discovery';
  const channelIds = (params.get('channels') || '').split(',').map(value => value.trim()).filter(Boolean);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 55000);
  try {
    if (mode === 'channels') {
      const ids = channelIds.length ? channelIds : (await readMonitoredChannels()).map(channel => channel.channel_id);
      if (!ids.length) {
        return json(200, { mode, monitoredChannels: 0, total: 0, note: 'No channel ids were supplied, so there was nothing to monitor.' });
      }
      const feed = await buildChannelFeed({ channelIds: ids, signal: controller.signal });
      await savePodcastVideos(feed.items, { syncMode: 'channels' });
      return json(200, { mode, ...feed });
    }
    if (mode === 'metadata') {
      const stored = await readPodcastCatalogue();
      const details = await fetchVideoDetails(stored?.items.map(item => item.id) || [], { signal: controller.signal });
      const items = (stored?.items || []).map(item => mergeVideoDetails(item, details.get(item.id)));
      await savePodcastVideos(items, { syncMode: 'metadata' });
      return json(200, { mode, total: items.length, refreshed: details.size, fetchedAt: new Date().toISOString() });
    }
    const catalogue = await buildPodcastCatalogue({
      categoryIds: PODCAST_DISCOVERY_IDS,
      signal: controller.signal
    });
    await savePodcastVideos(catalogue.items, { syncMode: 'discovery' });
    return json(200, {
      mode,
      total: catalogue.total,
      channels: catalogue.channels.length,
      monitoredChannels: catalogue.monitoredChannels,
      fetchedAt: catalogue.fetchedAt
    });
  } catch (error) {
    if (error instanceof YouTubeError) return json(error.status, { error: error.message, quota: error.quota });
    if (error?.name === 'AbortError') return json(504, { error: 'Discovery run took too long.' });
    console.error('Podcast sync failed:', error?.message || error);
    return json(502, { error: 'Podcast sync failed. Please try again.' });
  } finally {
    clearTimeout(timeout);
  }
}

export default { fetch: withCors(handleSync) };
