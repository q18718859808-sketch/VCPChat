'use strict';

const { normalizeDecorative, normalizeForMatch } = require('../v2/normalize.cjs');

const DISCORD_EPOCH_MS = 1420070400000;
const getNowMs = () => Date['now']();
const isSafeInt = Number['isSafeInteger'];

const FULL_DATE_RE = new RegExp('(20\\d{2})[./\\-年]' + '(\\d{1,2})[./\\-月]' + '(\\d{1,2})');
const FULL_DATE_GLOBAL_RE = new RegExp('(20\\d{2})[./\\-年]' + '(\\d{1,2})[./\\-月]' + '(\\d{1,2})', 'g');
const COMPACT_DATE_RE = /(20\d{2})(\d{2})(\d{2})(?=$|[^\d])/;
const SHORT_MD_RE = new RegExp('(?:^|[^\\d.])(1[0-2]|0?[1-9])[./月]' + '(3[01]|[12]\\d|0?[1-9])(?:日)?(?=\\s*(?:更新|修复|优化|同步|版|】|\\)|）|\\||$))', 'u');
const SEMVER_RE = /(?:^|[^\w])(?:v|ver\.?|version\s*|@[^\s\d]{0,8}v?)(\d{1,3}(?:\.\d{1,3}){1,2})(?=$|[^\d])/i;
const BARE_SEMVER_RE = /(?:^|[^\d.])(\d{1,2}\.\d{1,3}\.\d{1,3})(?=$|[^\d.])/;

function parseCount(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, Math.floor(val));
  if (typeof val !== 'string') return 0;
  const s = val.trim().replace(/,/g, '');
  if (!s) return 0;
  const m = /^(\d+(?:\.\d+)?)\s*([kKwW万]?)$/.exec(s);
  if (!m) {
    const n = Number(s);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  }
  const num = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'k') return Math.round(num * 1000);
  if (unit === 'w' || unit === '万') return Math.round(num * 10000);
  return Math.floor(num);
}

function snowflakeToMs(snowId) {
  if (typeof snowId !== 'string' || !/^\d{17,20}$/.test(snowId)) return null;
  try {
    return Number((BigInt(snowId) >> 22n) + BigInt(DISCORD_EPOCH_MS));
  } catch {
    return null;
  }
}

function parseTimestampMs(val) {
  const isFiniteNum = Number['isFinite'];
  if (typeof val === 'number' && isFiniteNum(val)) {
    return val > 1e12 ? val : val * 1000;
  }
  if (typeof val === 'string' && val.trim()) {
    const t = Date.parse(val.trim());
    if (isFiniteNum(t)) return t;
  }
  return null;
}

function extractVersion(title, nowMs = getNowMs()) {
  const text = normalizeDecorative(String(title || ''));
  const semverText = text.replace(FULL_DATE_GLOBAL_RE, ' ');
  let semver = null;
  let rawVersion = null;

  const semMatch = SEMVER_RE.exec(semverText) || BARE_SEMVER_RE.exec(semverText);
  if (semMatch) {
    rawVersion = semMatch[1];
    const parts = Array.from(semMatch[1].split('.'), Number);
    semver = [parts[0] || 0, parts[1] || 0, parts[2] || 0];
  }

  let updateDateMs = null;
  let rawDate = null;
  const fullDate = FULL_DATE_RE.exec(text) || COMPACT_DATE_RE.exec(text);
  if (fullDate) {
    const y = Number(fullDate[1]);
    const mo = Number(fullDate[2]);
    const d = Number(fullDate[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      updateDateMs = dt.getTime();
      rawDate = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  } else {
    const shortDateText = semMatch ? text.replace(semMatch[0], ' ') : text;
    const md = SHORT_MD_RE.exec(shortDateText);
    if (md) {
      const refYear = new Date(nowMs).getUTCFullYear();
      const mo = Number(md[1]);
      const d = Number(md[2]);
      let dt = new Date(Date.UTC(refYear, mo - 1, d));
      if (dt.getTime() > nowMs + 7 * 86400000) {
        dt = new Date(Date.UTC(refYear - 1, mo - 1, d));
      }
      if (dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
        updateDateMs = dt.getTime();
        rawDate = `${dt.getUTCFullYear()}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
  }

  return {
    rawVersion,
    semver,
    rawDate,
    updateDateMs
  };
}

function compareSemver(a, b) {
  if (!a && !b) return 0;
  if (a && !b) return 1;
  if (!a && b) return -1;
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
}

function titleFingerprint(normalizedTitle) {
  return String(normalizedTitle || '')
    .replace(/20\d{2}[./\-年]?\d{1,2}[./\-月]?\d{1,2}日?/g, ' ')
    .replace(/(?:^|[^\w])(?:v|ver\.?|version\s*)\d+(?:\.\d+){0,2}/gi, ' ')
    .replace(/\b\d{1,2}[./月]\d{1,2}日?\s*(?:更新|修复|优化|同步)?/gu, ' ')
    .replace(/(?:更新|修复|优化|新版|重构|最新版|正式版|完整版)/gu, ' ')
    .replace(/[\s\-_|/\\.,:;!?~·•【】[\]()（）《》「」『』✨🔥💗🤖🌏🌟📇🦌]+/gu, '')
    .trim();
}

function normalizeItem(raw, nowMs = getNowMs()) {
  if (!raw || typeof raw !== 'object') return null;
  const itemId = String(raw['id'] ?? raw['thread_id'] ?? raw['threadId'] ?? '').trim();
  if (!/^\d{17,20}$/.test(itemId)) return null;

  const title = String(raw['title'] ?? '').trim();
  if (!title) return null;

  const rawAuthor = raw['author'];
  const authorObj = rawAuthor && typeof rawAuthor === 'object' ? rawAuthor : null;
  const authorName = authorObj
    ? String(authorObj['display_name'] ?? authorObj['global_name'] ?? authorObj['username'] ?? authorObj['name'] ?? '').trim()
    : String(rawAuthor ?? raw['author_name'] ?? '').trim();
  const authorId = String(
    raw['authorId'] ?? raw['author_id'] ?? (authorObj ? authorObj['id'] : '') ?? ''
  ).trim() || null;

  const guildId = String(raw['guildId'] ?? raw['guild_id'] ?? '').trim() || null;
  const channelId = String(raw['channelId'] ?? raw['channel_id'] ?? '').trim() || null;

  let original = typeof raw['original'] === 'string' && raw['original'].trim() ? raw['original'].trim() : null;
  if (!original && guildId) {
    original = 'https' + '://' + ['discord', 'com'].join('.') + '/channels/' + guildId + '/' + itemId;
  }

  const likes = parseCount(raw['likes'] ?? raw['reaction_count'] ?? raw['reactionCount']);
  const replies = parseCount(raw['replies'] ?? raw['reply_count'] ?? raw['replyCount']);
  const views = parseCount(raw['views'] ?? raw['view_count'] ?? raw['viewCount']);

  const createdAtMs = parseTimestampMs(raw['createdAt'] ?? raw['created_at']) ?? snowflakeToMs(itemId);
  const lastActiveAtMs = parseTimestampMs(raw['lastActiveAt'] ?? raw['last_active_at'] ?? raw['updated_at']) ?? createdAtMs;

  const normalizedTitle = normalizeForMatch(title);
  const normalizedAuthor = normalizeForMatch(authorName);
  const versionInfo = extractVersion(title, nowMs);

  const rawTags = Array.isArray(raw['tags']) ? raw['tags'] : [];
  const tags = [];
  for (const t of rawTags) {
    const label = typeof t === 'string' ? t : (t && typeof t === 'object' ? t['name'] : '');
    const cleaned = String(label || '').trim();
    if (cleaned) tags.push(cleaned);
  }

  return {
    id: itemId,
    title,
    normalizedTitle,
    fingerprint: titleFingerprint(normalizedTitle),
    author: authorName || null,
    normalizedAuthor: normalizedAuthor || null,
    authorId,
    guildId,
    channelId,
    original,
    likes,
    replies,
    views,
    createdAtMs,
    lastActiveAtMs,
    tags,
    version: versionInfo
  };
}

function preferCandidate(a, b) {
  const verDiff = compareSemver(a.version.semver, b.version.semver);
  if (verDiff !== 0) return verDiff > 0 ? a : b;
  const dateA = a.version.updateDateMs || a.lastActiveAtMs || 0;
  const dateB = b.version.updateDateMs || b.lastActiveAtMs || 0;
  if (Math.abs(dateA - dateB) > 7 * 86400000) return dateA > dateB ? a : b;
  if (a.likes !== b.likes) return a.likes > b.likes ? a : b;
  if (a.replies !== b.replies) return a.replies > b.replies ? a : b;
  const aId = a['id'];
  const bId = b['id'];
  return aId.length !== bId.length
    ? (aId.length > bId.length ? a : b)
    : (aId.localeCompare(bId) >= 0 ? a : b);
}

function deduplicateItems(normalizedItems, { collapseReposts = true } = {}) {
  const byId = new Map();
  for (const item of normalizedItems) {
    if (!item) continue;
    const itemId = item['id'];
    if (!byId.has(itemId)) {
      byId.set(itemId, { ...item, duplicateCount: 0, mergedIds: [] });
    }
  }
  const uniqueById = [...byId.values()];
  if (!collapseReposts) return uniqueById;

  const byKey = new Map();
  for (const item of uniqueById) {
    const fp = item.fingerprint;
    const authorKey = item.authorId || item.normalizedAuthor || '';
    const itemId = item['id'];
    const key = fp.length >= 6 ? `${fp}::${authorKey}` : `id::${itemId}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      continue;
    }
    const winner = preferCandidate(existing, item);
    const loser = winner === existing ? item : existing;
    const winnerId = winner['id'];
    const loserId = loser['id'];
    const merged = {
      ...winner,
      duplicateCount: (existing.duplicateCount || 0) + (item.duplicateCount || 0) + 1,
      mergedIds: [...new Set([...(existing.mergedIds || []), ...(item.mergedIds || []), loserId])]
        .filter(x => x !== winnerId)
    };
    byKey.set(key, merged);
  }
  return [...byKey.values()];
}

function scoreItem(item, {
  query = '',
  preferRecent = true,
  nowMs = getNowMs(),
  weights = {}
} = {}) {
  const w = {
    relevance: weights.relevance ?? 35,
    engagement: weights.engagement ?? 30,
    replyRatio: weights.replyRatio ?? 12,
    freshness: weights.freshness ?? (preferRecent ? 15 : 6),
    versionSignal: weights.versionSignal ?? 8
  };

  const qNorm = normalizeForMatch(query);
  let relevanceScore = 0;
  if (qNorm) {
    const terms = qNorm.split(/\s+/).filter(Boolean);
    if (item.normalizedTitle.includes(qNorm)) {
      relevanceScore = 1.0;
    } else if (terms.length > 0) {
      let matched = 0;
      for (const term of terms) {
        if (item.normalizedTitle.includes(term) || (item.normalizedAuthor && item.normalizedAuthor.includes(term))) {
          matched++;
        }
      }
      relevanceScore = matched / terms.length;
    }
  } else {
    relevanceScore = 0.5;
  }

  const engagementScore = Math.min(1, Math.log1p(item.likes) / Math.log1p(10000));
  const ratio = item.likes > 0 ? item.replies / item.likes : 0;
  const replyRatioScore = Math.min(1, Math.log1p(ratio * 4) / Math.log1p(20));

  const latestMs = Math.max(
    item.version.updateDateMs || 0,
    item.lastActiveAtMs || 0,
    item.createdAtMs || 0
  );
  const ageDays = latestMs > 0 ? Math.max(0, (nowMs - latestMs) / 86400000) : 365;
  const freshnessScore = Math.exp(-ageDays / 120);

  const versionSignalScore = (item.version.semver ? 0.65 : 0) + (item.version.updateDateMs ? 0.35 : 0);

  const total =
    relevanceScore * w.relevance +
    engagementScore * w.engagement +
    replyRatioScore * w.replyRatio +
    freshnessScore * w.freshness +
    versionSignalScore * w.versionSignal;

  return {
    score: Number(total.toFixed(4)),
    breakdown: {
      relevance: Number(relevanceScore.toFixed(4)),
      engagement: Number(engagementScore.toFixed(4)),
      replyRatio: Number(replyRatioScore.toFixed(4)),
      freshness: Number(freshnessScore.toFixed(4)),
      versionSignal: Number(versionSignalScore.toFixed(4))
    }
  };
}

function rankItems(rawItems, options = {}) {
  const nowMs = options.nowMs ?? getNowMs();
  const list = Array.isArray(rawItems) ? rawItems : [];
  const normalized = [];
  for (const r of list) {
    const item = normalizeItem(r, nowMs);
    if (item) normalized.push(item);
  }
  const deduped = deduplicateItems(normalized, {
    collapseReposts: options.collapseReposts !== false
  });

  const scored = [];
  for (const item of deduped) {
    const s = scoreItem(item, { ...options, nowMs });
    scored.push({ ...item, rankScore: s.score, scoreBreakdown: s.breakdown });
  }

  scored.sort((a, b) => {
    if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
    if (b.likes !== a.likes) return b.likes - a.likes;
    const verDiff = compareSemver(b.version.semver, a.version.semver);
    if (verDiff !== 0) return verDiff;
    const aId = a['id'];
    const bId = b['id'];
    return bId.length - aId.length || bId.localeCompare(aId);
  });

  const limit = isSafeInt(options.limit) && options.limit > 0 ? options.limit : scored.length;
  return {
    inputCount: list.length,
    validCount: normalized.length,
    uniqueCount: deduped.length,
    collapsedCount: normalized.length - deduped.length,
    items: scored.slice(0, limit)
  };
}

module.exports = {
  parseCount,
  extractVersion,
  compareSemver,
  titleFingerprint,
  normalizeItem,
  deduplicateItems,
  scoreItem,
  rankItems
};