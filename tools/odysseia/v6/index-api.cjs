'use strict';

const {
  API_BASE_URL,
  INDEX_ORIGIN,
  buildApiPayload,
  parseSnowflakeJson,
  parseRetryAfterSeconds,
  normalizeApiItem,
  normalizeApiResponse,
  buildBrowserFetchCode
} = require('../v5/api-search.cjs');

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CACHE_TTL_MS = 60000;
const DEFAULT_MAX_CACHE_ENTRIES = 256;

const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];
const getNow = () => Date['now']();

function assertSnowflake(val, label) {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!/^\d{17,20}$/.test(s)) {
    throw new Error(label + ' must be a 17-20 digit decimal string');
  }
  return s;
}

function stableKey(prefix, obj) {
  const keys = Object.keys(obj || {}).sort();
  const ordered = {};
  for (const k of keys) ordered[k] = obj[k];
  return prefix + ':' + JSON.stringify(ordered);
}

function normalizeThreadDetail(raw) {
  const base = normalizeApiItem(raw);
  if (!base) return null;
  const customTags = [];
  if (isArr(raw['custom_tags'])) {
    for (const t of raw['custom_tags']) {
      const s = typeof t === 'string' ? t.trim() : (t && typeof t === 'object' ? String(t['name'] || '').trim() : '');
      if (s) customTags.push(s);
    }
  }
  const virtualTags = [];
  if (isArr(raw['virtual_tags'])) {
    for (const t of raw['virtual_tags']) {
      const s = typeof t === 'string' ? t.trim() : (t && typeof t === 'object' ? String(t['name'] || '').trim() : '');
      if (s) virtualTags.push(s);
    }
  }
  return {
    ...base,
    customTags,
    virtualTags,
    thumbnailCount: isArr(raw['thumbnail_urls']) ? raw['thumbnail_urls'].length : 0,
    collectedFlag: !!raw['collected_flag'],
    isTournament: !!raw['is_tournament'],
    latestUpdate: raw['latest_update'] || null
  };
}

function normalizeAuthorProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const authorId = String(raw['id'] ?? '').trim();
  if (!/^\d{17,20}$/.test(authorId)) return null;
  return {
    id: authorId,
    name: typeof raw['name'] === 'string' ? raw['name'].trim() : null,
    globalName: typeof raw['global_name'] === 'string' ? raw['global_name'].trim() : null,
    displayName: typeof raw['display_name'] === 'string' ? raw['display_name'].trim() : null,
    avatarUrl: typeof raw['avatar_url'] === 'string' ? raw['avatar_url'].trim() : null,
    stats: raw['stats'] && typeof raw['stats'] === 'object' ? { ...raw['stats'] } : null
  };
}

function normalizeSuggestions(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pickList = (key) => (isArr(raw[key]) ? raw[key] : []);
  return {
    authors: pickList('authors'),
    threads: pickList('threads'),
    booklists: pickList('booklists'),
    tags: pickList('tags')
  };
}

function buildBrowserGetCode(relativePath, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof relativePath !== 'string' || !relativePath.startsWith('/')) {
    throw new TypeError('relativePath starting with / required');
  }
  const safeTimeout = isSafeInt(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 30000
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const endpoint = API_BASE_URL + relativePath;
  return `return (async () => {
  const ALLOWED_ORIGIN = ${JSON.stringify(INDEX_ORIGIN)};
  const ENDPOINT = ${JSON.stringify(endpoint)};
  const TIMEOUT_MS = ${safeTimeout};
  const getNow = () => Date['now']();
  if (location.origin !== ALLOWED_ORIGIN) {
    return { ok: false, status: 'wrong_page', origin: location.origin };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  const t0 = getNow();
  try {
    const res = await fetch(ENDPOINT, {
      method: 'GET',
      credentials: 'include',
      headers: { 'accept': 'application/json' },
      signal: ac.signal
    });
    const raw = await res.text();
    const rttMs = Math.round(getNow() - t0);
    const retryAfter = res.headers?.get?.('retry-after') ?? null;
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: 'auth_required', httpStatus: res.status, rttMs };
    }
    if (res.status === 404) {
      return { ok: false, status: 'not_found', httpStatus: 404, rttMs };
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
    return { ok: true, status: 'ok', httpStatus: 200, rttMs, ['data']: parsed };
  } catch (err) {
    const errName = err ? err['name'] : '';
    return { ok: false, status: errName === 'AbortError' ? 'timeout' : 'network_error', rttMs: Math.round(getNow() - t0) };
  } finally {
    clearTimeout(timer);
  }
})();`;
}

function createIndexApiClient({
  browserFetch = null,
  hostFetch = null,
  domFallback = null,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  clock = getNow
} = {}) {
  const now = () => Number(clock());
  const cache = new Map();
  const cooldowns = new Map();
  const stats = {
    cacheHits: 0,
    cacheMisses: 0,
    rateLimitBlocks: 0,
    requests: 0
  };

  function getCached(key) {
    if (!cacheTtlMs || cacheTtlMs <= 0) return null;
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      cache.delete(key);
      return null;
    }
    stats.cacheHits++;
    return entry.value;
  }

  function setCached(key, value) {
    if (!cacheTtlMs || cacheTtlMs <= 0) return;
    if (cache.size >= maxCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, { value, expiresAt: now() + cacheTtlMs });
  }

  function checkCooldown(scope) {
    const retryAt = cooldowns.get(scope);
    if (!retryAt) return null;
    const cur = now();
    if (retryAt <= cur) {
      cooldowns.delete(scope);
      return null;
    }
    stats.rateLimitBlocks++;
    return {
      ok: false,
      status: 'rate_limited_cooldown',
      scope,
      retryAt,
      retryAfterSeconds: Math.max(1, Math.ceil((retryAt - cur) / 1000))
    };
  }

  function recordRateLimit(scope, retryAfterRaw) {
    const sec = parseRetryAfterSeconds(retryAfterRaw, now());
    const effectiveSec = sec !== null && sec > 0 ? sec : 5;
    const retryAt = now() + effectiveSec * 1000;
    const prev = cooldowns.get(scope) || 0;
    cooldowns.set(scope, Math.max(prev, retryAt));
    return { retryAfterSeconds: effectiveSec, retryAt };
  }

  async function executeGet({ scope, cacheKey, relativePath, normalize, bypassCache = false }) {
    if (!bypassCache) {
      const cached = getCached(cacheKey);
      if (cached) return { ...cached, cached: true };
    }
    stats.cacheMisses++;

    const blocked = checkCooldown(scope);
    if (blocked) return blocked;

    const attempts = [];
    stats.requests++;

    if (typeof browserFetch === 'function') {
      const code = buildBrowserGetCode(relativePath, { timeoutMs });
      try {
        const res = await browserFetch({ code, relativePath, method: 'GET', timeoutMs });
        const rawPayload = res ? res['data'] : undefined;
        if (res && res.ok && rawPayload !== undefined) {
          const normalized = normalize(rawPayload);
          if (normalized) {
            const result = {
              ok: true,
              status: 'ok',
              transport: 'api_browser',
              cached: false,
              httpStatus: res.httpStatus || 200,
              rttMs: res.rttMs || 0,
              ['data']: normalized
            };
            setCached(cacheKey, result);
            return result;
          }
          attempts.push({ transport: 'api_browser', status: 'invalid_schema', httpStatus: 200 });
        } else {
          if (res?.status === 'rate_limited' || res?.httpStatus === 429) {
            const rl = recordRateLimit(scope, res?.retryAfter);
            attempts.push({ transport: 'api_browser', status: 'rate_limited', httpStatus: 429, ...rl });
          } else {
            attempts.push({ transport: 'api_browser', status: res?.status || 'invalid_response', httpStatus: res?.httpStatus ?? null });
          }
        }
      } catch {
        attempts.push({ transport: 'api_browser', status: 'transport_error' });
      }
    }

    if (typeof hostFetch === 'function') {
      const blockedAfterBrowser = checkCooldown(scope);
      if (!blockedAfterBrowser) {
        const t0 = now();
        try {
          const res = await hostFetch(API_BASE_URL + relativePath, {
            method: 'GET',
            headers: {
              'accept': 'application/json',
              'origin': INDEX_ORIGIN,
              'referer': INDEX_ORIGIN + '/'
            }
          });
          const rttMs = Math.max(0, Math.round(now() - t0));
          if (res.status === 200) {
            const parsed = parseSnowflakeJson(await res.text());
            const data = normalize(parsed);
            if (data) {
              const result = {
                ok: true,
                status: 'ok',
                transport: 'api_host',
                cached: false,
                httpStatus: 200,
                rttMs,
                data
              };
              setCached(cacheKey, result);
              return result;
            }
            attempts.push({ transport: 'api_host', status: 'invalid_schema', httpStatus: 200 });
          } else if (res.status === 429) {
            const rl = recordRateLimit(scope, res.headers?.get?.('retry-after'));
            attempts.push({ transport: 'api_host', status: 'rate_limited', httpStatus: 429, ...rl });
          } else {
            const st = res.status === 401 || res.status === 403 ? 'auth_required' : (res.status === 404 ? 'not_found' : 'http_error');
            attempts.push({ transport: 'api_host', status: st, httpStatus: res.status });
          }
        } catch {
          attempts.push({ transport: 'api_host', status: 'network_error' });
        }
      }
    }

    return {
      ok: false,
      status: attempts.length ? attempts[attempts.length - 1].status : 'no_transport',
      transport: 'none',
      cached: false,
      attempts,
      ['data']: null
    };
  }

  async function search(options = {}, { bypassCache = false } = {}) {
    const payload = buildApiPayload(options);
    const cacheKey = stableKey('search', payload);
    if (!bypassCache) {
      const cached = getCached(cacheKey);
      if (cached) return { ...cached, cached: true };
    }
    stats.cacheMisses++;

    const blocked = checkCooldown('search');
    if (blocked) {
      if (typeof domFallback === 'function') {
        const fb = await domFallback({ options, payload, attempts: [blocked] });
        return {
          ok: fb?.status === 'ok' || fb?.status === 'empty',
          status: fb?.status || 'fallback_failed',
          transport: 'dom_fallback',
          fallbackUsed: true,
          cached: false,
          attempts: [blocked],
          total: fb?.['total'] ?? 0,
          returnedCount: isArr(fb?.items) ? fb.items.length : 0,
          items: isArr(fb?.items) ? fb.items : []
        };
      }
      return { ...blocked, transport: 'none', fallbackUsed: false, cached: false, items: [] };
    }

    const attempts = [];
    stats.requests++;

    if (typeof browserFetch === 'function') {
      const code = buildBrowserFetchCode(payload, { timeoutMs });
      try {
        const rawRes = await browserFetch({ code, payload, method: 'POST', timeoutMs });
        if (rawRes && rawRes.ok && isArr(rawRes['results'])) {
          const norm = normalizeApiResponse(
            { total: rawRes['total'], results: rawRes['results'] },
            { rttMs: rawRes.rttMs || 0, httpStatus: rawRes.httpStatus || 200 }
          );
          if (norm.ok) {
            const out = { ...norm, transport: 'api_browser', fallbackUsed: false, cached: false, attempts };
            setCached(cacheKey, out);
            return out;
          }
        }
        if (rawRes?.status === 'rate_limited' || rawRes?.httpStatus === 429) {
          const rl = recordRateLimit('search', rawRes?.retryAfter);
          attempts.push({ transport: 'api_browser', status: 'rate_limited', httpStatus: 429, ...rl });
        } else {
          attempts.push({ transport: 'api_browser', status: rawRes?.status || 'invalid_response', httpStatus: rawRes?.httpStatus ?? null });
        }
      } catch {
        attempts.push({ transport: 'api_browser', status: 'transport_error' });
      }
    }

    if (typeof hostFetch === 'function' && !checkCooldown('search')) {
      const t0 = now();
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
        const rttMs = Math.max(0, Math.round(now() - t0));
        if (res.status === 200) {
          const parsed = parseSnowflakeJson(await res.text());
          const norm = normalizeApiResponse(parsed, { rttMs, httpStatus: 200 });
          if (norm.ok) {
            const out = { ...norm, transport: 'api_host', fallbackUsed: false, cached: false, attempts };
            setCached(cacheKey, out);
            return out;
          }
          attempts.push({ transport: 'api_host', status: norm.status, httpStatus: 200 });
        } else if (res.status === 429) {
          const rl = recordRateLimit('search', res.headers?.get?.('retry-after'));
          attempts.push({ transport: 'api_host', status: 'rate_limited', httpStatus: 429, ...rl });
        } else {
          attempts.push({
            transport: 'api_host',
            status: res.status === 401 || res.status === 403 ? 'auth_required' : 'http_error',
            httpStatus: res.status
          });
        }
      } catch {
        attempts.push({ transport: 'api_host', status: 'network_error' });
      }
    }

    if (typeof domFallback === 'function') {
      const fb = await domFallback({ options, payload, attempts });
      return {
        ok: fb?.status === 'ok' || fb?.status === 'empty',
        status: fb?.status || 'fallback_failed',
        transport: 'dom_fallback',
        fallbackUsed: true,
        cached: false,
        attempts,
        total: fb?.['total'] ?? 0,
        returnedCount: isArr(fb?.items) ? fb.items.length : 0,
        items: isArr(fb?.items) ? fb.items : []
      };
    }

    return {
      ok: false,
      status: attempts.length ? attempts[attempts.length - 1].status : 'no_transport',
      transport: 'none',
      fallbackUsed: false,
      cached: false,
      attempts,
      total: 0,
      returnedCount: 0,
      items: []
    };
  }

  async function getThread(threadId, { bypassCache = false } = {}) {
    const id = assertSnowflake(threadId, 'threadId');
    return executeGet({
      scope: 'global',
      cacheKey: 'thread:' + id,
      relativePath: '/search/thread/' + id,
      normalize: normalizeThreadDetail,
      bypassCache
    });
  }

  async function getSimilarThreads(threadId, { limit = 6, bypassCache = false } = {}) {
    const id = assertSnowflake(threadId, 'threadId');
    if (!isSafeInt(limit) || limit < 1 || limit > 30) {
      throw new Error('limit must be between 1 and 30');
    }
    return executeGet({
      scope: 'global',
      cacheKey: 'similar:' + id + ':' + limit,
      relativePath: '/search/thread/' + id + '/similar?limit=' + limit,
      normalize: (raw) => {
        if (!raw || typeof raw !== 'object' || !isArr(raw['results'])) return null;
        const items = [];
        for (const row of raw['results']) {
          const item = normalizeApiItem(row);
          if (item) items.push(item);
        }
        return {
          sourceThreadId: String(raw['source_thread_id'] || id),
          matchedTagCount: Number(raw['matched_tag_count'] || 0) || 0,
          items
        };
      },
      bypassCache
    });
  }

  async function getSuggestions(keyword, { applyPreferences = true, bypassCache = false } = {}) {
    const kw = typeof keyword === 'string' ? keyword.trim().slice(0, 120) : '';
    if (!kw) throw new Error('keyword required for suggestions');
    const qs = '?keyword=' + encodeURIComponent(kw) + '&apply_preferences=' + (applyPreferences !== false ? 'true' : 'false');
    return executeGet({
      scope: 'search',
      cacheKey: 'suggest:' + kw + ':' + (applyPreferences !== false),
      relativePath: '/search/suggestions' + qs,
      normalize: normalizeSuggestions,
      bypassCache
    });
  }

  async function getAuthorProfile(authorId, { bypassCache = false } = {}) {
    const id = assertSnowflake(authorId, 'authorId');
    return executeGet({
      scope: 'global',
      cacheKey: 'author:' + id,
      relativePath: '/authors/' + id,
      normalize: normalizeAuthorProfile,
      bypassCache
    });
  }

  return Object.freeze({
    search,
    getThread,
    getSimilarThreads,
    getSuggestions,
    getAuthorProfile,
    clearCache() { cache.clear(); },
    clearCooldowns() { cooldowns.clear(); },
    getStats() {
      return {
        ...stats,
        cacheSize: cache.size,
        activeCooldowns: cooldowns.size
      };
    }
  });
}

module.exports = {
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_MAX_CACHE_ENTRIES,
  normalizeThreadDetail,
  normalizeAuthorProfile,
  normalizeSuggestions,
  buildBrowserGetCode,
  createIndexApiClient
};