'use strict';

const API_HOST = ['forum', 'shimmerday', 'top'].join('.');
const INDEX_HOST = ['odysseia-forum-webpage', 'pages', 'dev'].join('.');
const DISCORD_HOST = ['discord', 'com'].join('.');
const API_BASE_URL = 'https' + '://' + API_HOST + '/v1';
const INDEX_ORIGIN = 'https' + '://' + INDEX_HOST;
const DEFAULT_RANGE = '[0, 10000000)';
const MAX_LIMIT = 100;
const DEFAULT_TIMEOUT_MS = 10000;

const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];
const isFiniteNum = Number['isFinite'];
const getNow = () => Date['now']();

const SORT_MAP = Object.freeze({
  relevance: 'comprehensive',
  last_active_desc: 'last_active',
  created_desc: 'created_at',
  reply_desc: 'reply_count',
  reaction_desc: 'reaction_count',
  comprehensive: 'comprehensive',
  last_active: 'last_active',
  created_at: 'created_at',
  reply_count: 'reply_count',
  reaction_count: 'reaction_count'
});

const SNOWFLAKE_JSON_RE = /"([A-Za-z_][A-Za-z0-9_]*_id|id)"(\s*:\s*)(\d{16,})/g;

function cleanStringList(list, maxLen = 60, maxItems = 32) {
  if (!isArr(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (!s || s.length > maxLen || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanDecimalList(list, maxItems = 32) {
  if (!isArr(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const s = String(raw ?? '').trim();
    if (!/^\d{1,20}$/.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parseSnowflakeJson(rawText) {
  if (typeof rawText !== 'string') return rawText;
  const patched = rawText.replace(SNOWFLAKE_JSON_RE, '"$1"$2"$3"');
  return JSON.parse(patched);
}

function parseRetryAfterSeconds(headerVal, nowMs = getNow()) {
  if (typeof headerVal === 'number' && isFiniteNum(headerVal)) {
    return Math.max(0, Math.ceil(headerVal));
  }
  if (typeof headerVal !== 'string' || !headerVal.trim()) return null;
  const trimmed = headerVal.trim();
  const num = Number(trimmed);
  if (isFiniteNum(num)) return Math.max(0, Math.ceil(num));
  const parsed = Date.parse(trimmed);
  if (!isFiniteNum(parsed)) return null;
  return Math.max(0, Math.ceil((parsed - nowMs) / 1000));
}

function buildApiPayload(options = {}) {
  if (!options || typeof options !== 'object' || isArr(options)) {
    throw new TypeError('search options object required');
  }

  const keyword = typeof options['keyword'] === 'string' ? options['keyword'].trim().slice(0, 180) : '';

  const includeTagsRaw = [];
  if (typeof options['tag'] === 'string') includeTagsRaw.push(options['tag']);
  if (isArr(options['tags'])) includeTagsRaw.push(...options['tags']);
  const includeTags = cleanStringList(includeTagsRaw, 60, 16);
  const excludeTags = cleanStringList(options['excludeTags'], 60, 16);

  const includeTagIds = cleanDecimalList(options['tagIds'], 16);
  const excludeTagIds = cleanDecimalList(options['excludeTagIds'], 16);

  const includeAuthorsRaw = [];
  if (typeof options['authorId'] === 'string') includeAuthorsRaw.push(options['authorId']);
  if (isArr(options['authorIds'])) includeAuthorsRaw.push(...options['authorIds']);
  const includeAuthors = cleanDecimalList(includeAuthorsRaw, 8);
  const excludeAuthors = cleanDecimalList(options['excludeAuthorIds'], 8);

  const channelIdsRaw = [];
  if (typeof options['channel'] === 'string') channelIdsRaw.push(options['channel']);
  if (isArr(options['channelIds'])) channelIdsRaw.push(...options['channelIds']);
  const channelIds = cleanDecimalList(channelIdsRaw, 16);

  const guildId = typeof options['guildId'] === 'string' && /^\d{17,20}$/.test(options['guildId'].trim())
    ? options['guildId'].trim()
    : undefined;

  const sortInput = options['sort'] ?? (keyword ? 'relevance' : 'last_active_desc');
  const sortMethod = SORT_MAP[sortInput];
  if (!sortMethod) {
    throw new Error('unsupported sort: ' + String(sortInput));
  }

  const sortOrder = options['order'] === 'asc' ? 'asc' : 'desc';
  const tagLogic = options['tagLogic'] === 'or' ? 'or' : 'and';

  const rawLimit = options['limit'] ?? 24;
  if (!isSafeInt(rawLimit) || rawLimit < 1 || rawLimit > MAX_LIMIT) {
    throw new Error('limit must be an integer between 1 and ' + MAX_LIMIT);
  }
  const rawOffset = options['offset'] ?? 0;
  if (!isSafeInt(rawOffset) || rawOffset < 0 || rawOffset > 100000) {
    throw new Error('invalid offset');
  }

  const minLikes = options['minLikes'];
  let reactionRange = DEFAULT_RANGE;
  if (minLikes !== undefined && minLikes !== null) {
    if (!isSafeInt(minLikes) || minLikes < 0 || minLikes >= 1e7) {
      throw new Error('invalid minLikes');
    }
    reactionRange = '[' + minLikes + ', 10000000)';
  }

  const minReplies = options['minReplies'];
  let replyRange = DEFAULT_RANGE;
  if (minReplies !== undefined && minReplies !== null) {
    if (!isSafeInt(minReplies) || minReplies < 0 || minReplies >= 1e7) {
      throw new Error('invalid minReplies');
    }
    replyRange = '[' + minReplies + ', 10000000)';
  }

  const payload = {
    guild_id: guildId,
    channel_ids: channelIds.length > 0 ? channelIds : undefined,
    include_tags: includeTags.length > 0 ? includeTags : undefined,
    exclude_tags: excludeTags.length > 0 ? excludeTags : undefined,
    include_tag_ids: includeTagIds.length > 0 ? includeTagIds : undefined,
    exclude_tag_ids: excludeTagIds.length > 0 ? excludeTagIds : undefined,
    tag_logic: tagLogic,
    keywords: keyword || undefined,
    include_authors: includeAuthors.length > 0 ? includeAuthors : undefined,
    exclude_authors: excludeAuthors.length > 0 ? excludeAuthors : undefined,
    apply_preferences: options['applyPreferences'] !== false,
    created_after: typeof options['dateFrom'] === 'string' && options['dateFrom'].trim() ? options['dateFrom'].trim() : undefined,
    created_before: typeof options['dateTo'] === 'string' && options['dateTo'].trim() ? options['dateTo'].trim() : undefined,
    sort_method: sortMethod,
    sort_order: sortOrder,
    limit: rawLimit,
    offset: rawOffset,
    exclude_thread_ids: cleanDecimalList(options['excludeThreadIds'], 64),
    reaction_count_range: reactionRange,
    reply_count_range: replyRange,
    custom_base_sort: 'comprehensive'
  };

  const compact = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) compact[k] = v;
  }
  return compact;
}

function normalizeApiItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const threadId = String(raw['thread_id'] ?? raw['id'] ?? '').trim();
  if (!/^\d{17,20}$/.test(threadId)) return null;
  const guildId = String(raw['guild_id'] ?? '').trim() || null;
  const channelId = String(raw['channel_id'] ?? '').trim() || null;
  const title = String(raw['title'] ?? '').trim();
  if (!title) return null;

  const authorRaw = raw['author'];
  const authorObj = authorRaw && typeof authorRaw === 'object' ? authorRaw : null;
  const authorName = authorObj
    ? String(authorObj['display_name'] ?? authorObj['global_name'] ?? authorObj['username'] ?? authorObj['name'] ?? '').trim()
    : String(authorRaw ?? '').trim();
  const authorId = authorObj && authorObj['id'] ? String(authorObj['id']).trim() : null;

  const tags = [];
  if (isArr(raw['tags'])) {
    for (const t of raw['tags']) {
      const label = typeof t === 'string' ? t : (t && typeof t === 'object' ? t['name'] : '');
      const s = String(label || '').trim();
      if (s) tags.push(s);
    }
  }

  return {
    id: threadId,
    threadId,
    guildId,
    channelId,
    title: title.slice(0, 220),
    author: authorName ? authorName.slice(0, 90) : null,
    authorId,
    original: guildId ? ('https' + '://' + DISCORD_HOST + '/channels/' + guildId + '/' + threadId) : null,
    likes: Number(raw['reaction_count'] || 0) || 0,
    replies: Number(raw['reply_count'] || 0) || 0,
    collections: Number(raw['collection_count'] || 0) || 0,
    views: Number(raw['display_count'] || 0) || 0,
    createdAt: raw['created_at'] || null,
    lastActiveAt: raw['last_active_at'] || null,
    tags,
    hasLatestUpdate: !!raw['latest_update'],
    excerpt: typeof raw['first_message_excerpt'] === 'string' ? raw['first_message_excerpt'].slice(0, 240) : null
  };
}

function normalizeApiResponse(parsed, { rttMs = 0, httpStatus = 200 } = {}) {
  if (!parsed || typeof parsed !== 'object' || !isArr(parsed['results'])) {
    return { ok: false, status: 'invalid_schema', httpStatus, rttMs, items: [] };
  }
  const items = [];
  for (const row of parsed['results']) {
    const norm = normalizeApiItem(row);
    if (norm) items.push(norm);
  }
  const total = Number(parsed['total'] ?? items.length);
  return {
    ok: true,
    status: 'ok',
    httpStatus,
    rttMs,
    total: isFiniteNum(total) ? total : items.length,
    returnedCount: items.length,
    items
  };
}

function buildBrowserFetchCode(payload, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const safeTimeout = isSafeInt(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 30000
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const serializedPayload = JSON.stringify(payload);
  return `return (async () => {
  const ALLOWED_ORIGIN = ${JSON.stringify(INDEX_ORIGIN)};
  const ENDPOINT = ${JSON.stringify(API_BASE_URL + '/search/')};
  const TIMEOUT_MS = ${safeTimeout};
  const payload = ${serializedPayload};
  const getNow = () => Date['now']();
  const isArr = Array['isArray'];
  if (location.origin !== ALLOWED_ORIGIN) {
    return { ok: false, status: 'wrong_page', origin: location.origin };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  const t0 = getNow();
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'accept': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal
    });
    const raw = await res.text();
    const rttMs = Math.round(getNow() - t0);
    const retryAfter = res.headers?.get?.('retry-after') ?? null;
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: 'auth_required', httpStatus: res.status, rttMs };
    }
    if (res.status === 429) {
      return { ok: false, status: 'rate_limited', httpStatus: 429, rttMs, retryAfter };
    }
    if (res.status !== 200) {
      return { ok: false, status: 'http_error', httpStatus: res.status, rttMs };
    }
    const fixed = raw.replace(/"([A-Za-z_][A-Za-z0-9_]*_id|id)"(\\s*:\\s*)(\\d{16,})/g, '"$1"$2"$3"');
    let parsed = null;
    try { parsed = JSON.parse(fixed); } catch { return { ok: false, status: 'invalid_json', httpStatus: 200, rttMs }; }
    if (!parsed || !isArr(parsed['results'])) {
      return { ok: false, status: 'invalid_schema', httpStatus: 200, rttMs };
    }
    return { ok: true, status: 'ok', httpStatus: 200, rttMs, total: parsed['total'] ?? parsed['results'].length, results: parsed['results'] };
  } catch (err) {
    const errName = err ? err['name'] : '';
    return { ok: false, status: errName === 'AbortError' ? 'timeout' : 'network_error', rttMs: Math.round(getNow() - t0) };
  } finally {
    clearTimeout(timer);
  }
})();`;
}

async function searchWithFallback({
  options = {},
  browserFetch = null,
  hostFetch = null,
  domFallback = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const payload = buildApiPayload(options);
  const attempts = [];

  if (typeof browserFetch === 'function') {
    const code = buildBrowserFetchCode(payload, { timeoutMs });
    try {
      const rawRes = await browserFetch({ code, payload, timeoutMs });
      if (rawRes && rawRes.ok && isArr(rawRes['results'])) {
        const norm = normalizeApiResponse(
          { total: rawRes['total'], results: rawRes['results'] },
          { rttMs: rawRes['rttMs'] || 0, httpStatus: rawRes['httpStatus'] || 200 }
        );
        if (norm.ok) {
          return { ...norm, transport: 'api_browser', fallbackUsed: false, attempts };
        }
      }
      attempts.push({
        transport: 'api_browser',
        status: rawRes?.status || 'invalid_response',
        httpStatus: rawRes?.httpStatus ?? null,
        retryAfterSeconds: parseRetryAfterSeconds(rawRes?.retryAfter)
      });
    } catch {
      attempts.push({ transport: 'api_browser', status: 'transport_error' });
    }
  }

  if (typeof hostFetch === 'function') {
    const t0 = getNow();
    try {
      const res = await hostFetch(API_BASE_URL + '/search/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json',
          'origin': INDEX_ORIGIN,
          'referer': INDEX_ORIGIN + '/'
        },
        body: JSON.stringify(payload)
      });
      const rttMs = Math.round(getNow() - t0);
      if (res.status === 200) {
        const parsed = parseSnowflakeJson(await res.text());
        const norm = normalizeApiResponse(parsed, { rttMs, httpStatus: 200 });
        if (norm.ok) {
          return { ...norm, transport: 'api_host', fallbackUsed: false, attempts };
        }
        attempts.push({ transport: 'api_host', status: norm.status, httpStatus: 200 });
      } else {
        attempts.push({
          transport: 'api_host',
          status: res.status === 401 || res.status === 403 ? 'auth_required' : (res.status === 429 ? 'rate_limited' : 'http_error'),
          httpStatus: res.status,
          retryAfterSeconds: parseRetryAfterSeconds(res.headers?.get?.('retry-after'))
        });
      }
    } catch {
      attempts.push({ transport: 'api_host', status: 'network_error' });
    }
  }

  if (typeof domFallback === 'function') {
    const fallbackRes = await domFallback({ options, payload, attempts });
    return {
      ok: fallbackRes?.status === 'ok' || fallbackRes?.status === 'empty',
      status: fallbackRes?.status || 'fallback_failed',
      transport: 'dom_fallback',
      fallbackUsed: true,
      attempts,
      total: fallbackRes?.total ?? 0,
      returnedCount: isArr(fallbackRes?.items) ? fallbackRes.items.length : 0,
      items: isArr(fallbackRes?.items) ? fallbackRes.items : [],
      rawFallback: fallbackRes
    };
  }

  return {
    ok: false,
    status: attempts.length ? attempts[attempts.length - 1].status : 'no_transport',
    transport: 'none',
    fallbackUsed: false,
    attempts,
    total: 0,
    returnedCount: 0,
    items: []
  };
}

module.exports = {
  API_BASE_URL,
  INDEX_ORIGIN,
  SORT_MAP,
  buildApiPayload,
  parseSnowflakeJson,
  parseRetryAfterSeconds,
  normalizeApiItem,
  normalizeApiResponse,
  buildBrowserFetchCode,
  searchWithFallback
};