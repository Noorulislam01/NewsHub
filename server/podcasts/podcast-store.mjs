// Durable catalogue and analysis storage. The service role key is read only on
// the server and is never returned to the browser.
const TABLE_VIDEOS = 'podcast_videos';
const TABLE_CHANNELS = 'podcast_channels';
const TABLE_SYNC = 'podcast_sync_state';
const TABLE_ANALYSIS = 'podcast_analyses';

function config() {
  const url = String(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return url && key ? { url, key } : null;
}

async function rest(table, { method = 'GET', query = '', body, prefer = '' } = {}) {
  const cfg = config();
  if (!cfg) return null;
  const response = await fetch(`${cfg.url}/rest/v1/${table}${query ? `?${query}` : ''}`, {
    method,
    headers: {
      apikey: cfg.key,
      Authorization: `Bearer ${cfg.key}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(prefer ? { Prefer: prefer } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`Podcast storage request failed (${response.status}): ${detail}`);
  }
  if (response.status === 204) return [];
  return response.json().catch(() => []);
}

export function podcastStoreEnabled() { return Boolean(config()); }

function fromRow(row) {
  return {
    id: row.video_id, title: row.title || '', description: row.description || '',
    channel: row.channel_name || 'YouTube', channelId: row.channel_id || '',
    thumbnail: row.thumbnail_url || '', publishedAt: row.published_at || '',
    url: row.video_url || `https://www.youtube.com/watch?v=${row.video_id}`,
    embedUrl: row.embed_url || `https://www.youtube.com/embed/${row.video_id}`,
    duration: row.duration_seconds || 0, durationText: row.duration_text || '',
    category: row.category_id || '', categories: row.category_ids || [],
    industryIds: row.industry_ids || [], topicIds: row.topic_ids || row.category_ids || [], people: row.people || [],
    stats: { views: row.view_count || 0, likes: row.like_count || 0 },
    embeddable: row.embeddable !== false, liveBroadcast: false, source: 'youtube',
    processingStatus: row.processing_status || 'discovered',
    transcriptAvailable: row.transcript_available,
    discoveredAt: row.discovered_at, lastSyncedAt: row.last_synced_at
  };
}

export async function savePodcastVideos(items, { syncMode = 'discovery' } = {}) {
  if (!config() || !items?.length) return 0;
  const now = new Date().toISOString();
  const rows = items.map(item => ({
    video_id: item.id, title: item.title || '', description: item.description || '',
    channel_name: item.channel || 'YouTube', channel_id: item.channelId || '',
    thumbnail_url: item.thumbnail || '', published_at: item.publishedAt || null,
    video_url: item.url || `https://www.youtube.com/watch?v=${item.id}`,
    embed_url: item.embedUrl || `https://www.youtube.com/embed/${item.id}`,
    duration_seconds: item.duration || 0, duration_text: item.durationText || '',
    category_id: item.category || null, category_ids: item.categories || [],
    industry_ids: item.industryIds || [], topic_ids: item.topicIds || item.categories || [], people: item.people || [],
    view_count: item.stats?.views || 0, like_count: item.stats?.likes || 0,
    embeddable: item.embeddable !== false, discovered_at: item.discoveredAt || now,
    last_synced_at: now
  }));
  for (let start = 0; start < rows.length; start += 250) {
    await rest(TABLE_VIDEOS, {
      method: 'POST', query: 'on_conflict=video_id', body: rows.slice(start, start + 250),
      prefer: 'resolution=merge-duplicates,return=minimal'
    });
  }
  const channels = new Map();
  for (const item of items) if (item.channelId) {
    const row = {
      channel_id: item.channelId, channel_name: item.channel || 'YouTube',
      last_synced_at: now, last_video_published_at: item.publishedAt || null
    };
    if (item.uploadsPlaylistId) row.uploads_playlist_id = item.uploadsPlaylistId;
    channels.set(item.channelId, row);
  }
  if (channels.size) await rest(TABLE_CHANNELS, {
    method: 'POST', query: 'on_conflict=channel_id', body: [...channels.values()],
    prefer: 'resolution=merge-duplicates,return=minimal'
  });
  await rest(TABLE_SYNC, {
    method: 'POST', query: 'on_conflict=sync_key',
    body: [{ sync_key: 'catalogue', last_synced_at: now, sync_mode: syncMode }],
    prefer: 'resolution=merge-duplicates,return=minimal'
  });
  return rows.length;
}

export async function readPodcastCatalogue() {
  if (!config()) return null;
  const rows = [];
  const pageSize = 1000;
  for (let start = 0; ; start += pageSize) {
    const page = await rest(TABLE_VIDEOS, {
      query: `select=*&order=published_at.desc&limit=${pageSize}&offset=${start}`
    });
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  const channelRows = await rest(TABLE_CHANNELS, { query: 'select=channel_id,channel_name&order=channel_name.asc' });
  const channelCounts = new Map();
  for (const item of rows) if (item.channel_id) channelCounts.set(item.channel_id, (channelCounts.get(item.channel_id) || 0) + 1);
  const channels = (channelRows || []).map(row => ({ id: row.channel_id, name: row.channel_name, count: channelCounts.get(row.channel_id) || 0 }));
  const sync = await rest(TABLE_SYNC, { query: 'select=last_synced_at&sync_key=eq.catalogue&limit=1' });
  return {
    items: rows.map(fromRow), total: rows.length, channels,
    lastSyncedAt: sync?.[0]?.last_synced_at || null
  };
}

export async function readMonitoredChannels(limit = 25) {
  if (!config()) return [];
  return await rest(TABLE_CHANNELS, {
    query: `select=channel_id,uploads_playlist_id&order=last_synced_at.asc&limit=${limit}`
  }) || [];
}

export async function savePodcastAnalysis(videoId, mode, data) {
  if (!config()) return false;
  await rest(TABLE_ANALYSIS, {
    method: 'POST', query: 'on_conflict=video_id,mode',
    body: [{ video_id: videoId, mode, analysis: data, generated_at: new Date().toISOString() }],
    prefer: 'resolution=merge-duplicates,return=minimal'
  });
  await rest(TABLE_VIDEOS, {
    method: 'PATCH', query: `video_id=eq.${encodeURIComponent(videoId)}`,
    body: {
      processing_status: 'analysis-ready',
      transcript_available: data?.transcriptAvailable === 'provided-or-readable'
    },
    prefer: 'return=minimal'
  });
  return true;
}

export async function readPodcastAnalysis(videoId, mode) {
  if (!config()) return null;
  const rows = await rest(TABLE_ANALYSIS, {
    query: `select=analysis&video_id=eq.${encodeURIComponent(videoId)}&mode=eq.${encodeURIComponent(mode)}&limit=1`
  });
  return rows?.[0]?.analysis || null;
}
