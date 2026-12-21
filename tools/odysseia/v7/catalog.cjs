'use strict';

const fs = require('node:fs');
const {
  SIDECAR_SUFFIX,
  scanManifestDir,
  diffManifestRecords,
  computeWorkKey
} = require('../v5/manifest.cjs');

const DEFAULT_MAX_WORKS = 50;
const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];
const isFiniteNum = Number['isFinite'];
const getNow = () => Date['now']();

function parseIsoMs(val) {
  if (typeof val !== 'string' || !val.trim()) return null;
  const ms = Date.parse(val.trim());
  return isFiniteNum(ms) ? ms : null;
}

function assetPathFromSidecar(sidecarPath) {
  if (typeof sidecarPath !== 'string' || !sidecarPath.endsWith(SIDECAR_SUFFIX)) return null;
  return sidecarPath.slice(0, sidecarPath.length - SIDECAR_SUFFIX.length);
}

function checkAssetExists(sidecarPath) {
  const assetPath = assetPathFromSidecar(sidecarPath);
  if (!assetPath) return false;
  try {
    const st = fs.lstatSync(assetPath);
    return st['isFile']() && !st['isSymbolicLink']();
  } catch {
    return false;
  }
}

function buildLocalCatalog(manifestDir) {
  const scanned = scanManifestDir(manifestDir);
  const byWork = new Map();
  const bySha256 = new Map();
  const riskBreakdown = { low: 0, medium: 0, high: 0, unknown: 0 };
  let missingAssets = 0;

  for (const item of scanned.records) {
    const rec = item.record;
    const sha = rec['file']?.['sha256'] || null;
    const assetPath = assetPathFromSidecar(item.sidecarPath);
    const assetExists = checkAssetExists(item.sidecarPath);
    if (!assetExists) missingAssets++;

    const risk = rec['audit']?.['riskLevel'] || 'unknown';
    if (risk === 'low' || risk === 'medium' || risk === 'high' || risk === 'unknown') {
      riskBreakdown[risk]++;
    } else {
      riskBreakdown.unknown++;
    }

    const enriched = {
      sidecarPath: item.sidecarPath,
      assetPath,
      assetExists,
      record: rec
    };

    if (sha && !bySha256.has(sha)) {
      bySha256.set(sha, enriched);
    }

    const wk = rec['workKey'] || computeWorkKey(rec['source']) || ('sha:' + sha);
    if (!byWork.has(wk)) byWork.set(wk, []);
    byWork.get(wk).push(enriched);
  }

  const works = [];
  const workIndex = new Map();

  for (const [workKey, list] of byWork.entries()) {
    list.sort((a, b) => {
      const ta = parseIsoMs(a.record['fetchedAt']) || 0;
      const tb = parseIsoMs(b.record['fetchedAt']) || 0;
      return tb - ta;
    });

    const latest = list[0];
    const previous = list.length >= 2 ? list[1] : null;
    let latestDiff = null;
    if (previous) {
      try {
        latestDiff = diffManifestRecords(previous.record, latest.record);
      } catch {
        latestDiff = null;
      }
    }

    const rec = latest.record;
    const entry = {
      workKey,
      guildId: rec['source']?.['guildId'] || null,
      threadId: rec['source']?.['threadId'] || null,
      channelId: rec['source']?.['channelId'] || null,
      title: rec['work']?.['title'] || null,
      author: rec['work']?.['author'] || null,
      authorId: rec['work']?.['authorId'] || null,
      version: rec['work']?.['version'] || null,
      fetchedAt: rec['fetchedAt'] || null,
      sha256: rec['file']?.['sha256'] || null,
      bytes: rec['file']?.['bytes'] ?? 0,
      fileName: rec['file']?.['fileName'] || null,
      riskLevel: rec['audit']?.['riskLevel'] || 'unknown',
      reviewRequired: !!rec['audit']?.['reviewRequired'],
      assetExists: latest.assetExists,
      assetPath: latest.assetPath,
      sidecarPath: latest.sidecarPath,
      historyCount: list.length,
      latestDiff,
      latest,
      history: list
    };

    works.push(entry);
    workIndex.set(workKey, entry);
  }

  works.sort((a, b) => {
    const ta = parseIsoMs(a.fetchedAt) || 0;
    const tb = parseIsoMs(b.fetchedAt) || 0;
    if (tb !== ta) return tb - ta;
    return a.workKey.localeCompare(b.workKey);
  });

  return Object.freeze({
    manifestDir,
    totalRecords: scanned.count,
    uniqueWorks: works.length,
    uniqueSha256: bySha256.size,
    missingAssets,
    riskBreakdown,
    works,
    hasSha256(sha256) {
      if (typeof sha256 !== 'string') return false;
      return bySha256.has(sha256.trim().toLowerCase());
    },
    findBySha256(sha256) {
      if (typeof sha256 !== 'string') return null;
      return bySha256.get(sha256.trim().toLowerCase()) || null;
    },
    getWork(workKey) {
      if (typeof workKey !== 'string') return null;
      return workIndex.get(workKey) || null;
    },
    listWorks() {
      return works.slice();
    }
  });
}

function extractLatestUpdateMs(lu) {
  if (typeof lu === 'string') {
    return parseIsoMs(lu);
  }
  if (lu && typeof lu === 'object') {
    const candidates = [
      lu['source_message_at'],
      lu['published_at'],
      lu['updated_at'],
      lu['updatedAt'],
      lu['created_at'],
      lu['createdAt'],
      lu['timestamp']
    ];
    for (const c of candidates) {
      const ms = parseIsoMs(c);
      if (ms !== null) return ms;
    }
  }
  return null;
}

function extractRemoteUpdateTimestamp(remote) {
  if (!remote || typeof remote !== 'object') return null;
  const luMs = extractLatestUpdateMs(remote['latestUpdate']);
  if (luMs !== null) return luMs;
  const activeMs = parseIsoMs(remote['lastActiveAt']);
  if (activeMs !== null) return activeMs;
  return parseIsoMs(remote['createdAt']);
}

function detectWorkUpdate(localEntry, remoteThread) {
  if (!localEntry || typeof localEntry !== 'object') {
    throw new TypeError('localEntry required');
  }
  if (!remoteThread || typeof remoteThread !== 'object') {
    return {
      workKey: localEntry.workKey,
      threadId: localEntry.threadId,
      guildId: localEntry.guildId,
      status: 'indeterminate',
      hasUpdate: false,
      reasons: ['missing_remote_thread'],
      localSummary: {
        title: localEntry.title,
        version: localEntry.version,
        fetchedAt: localEntry.fetchedAt,
        sha256: localEntry.sha256,
        riskLevel: localEntry.riskLevel
      },
      remoteSummary: null
    };
  }

  const reasons = [];
  const localTitle = typeof localEntry.title === 'string' ? localEntry.title.trim() : '';
  const remoteTitle = typeof remoteThread['title'] === 'string' ? remoteThread['title'].trim() : '';
  if (localTitle && remoteTitle && localTitle !== remoteTitle) {
    reasons.push('title_changed');
  }

  const localMs = parseIsoMs(localEntry.fetchedAt);
  const remoteMs = extractRemoteUpdateTimestamp(remoteThread);
  if (localMs !== null && remoteMs !== null && remoteMs > localMs) {
    reasons.push('remote_activity_newer');
  }

  if (remoteThread['latestUpdate'] && localMs !== null) {
    const luMs = extractLatestUpdateMs(remoteThread['latestUpdate']);
    if (luMs !== null && luMs > localMs && !reasons.includes('author_update_newer')) {
      reasons.push('author_update_newer');
    }
  }

  const hasUpdate = reasons.length > 0;
  const status = hasUpdate
    ? 'update_available'
    : (remoteMs !== null || remoteTitle ? 'up_to_date' : 'indeterminate');

  return {
    workKey: localEntry.workKey,
    threadId: localEntry.threadId || remoteThread['id'] || null,
    guildId: localEntry.guildId || remoteThread['guildId'] || null,
    status,
    hasUpdate,
    reasons,
    localSummary: {
      title: localEntry['title'],
      author: localEntry['author'],
      version: localEntry['version'],
      fetchedAt: localEntry.fetchedAt,
      sha256: localEntry.sha256,
      riskLevel: localEntry.riskLevel
    },
    remoteSummary: {
      threadId: remoteThread['id'] || null,
      title: remoteTitle || null,
      author: remoteThread['author'] || null,
      authorId: remoteThread['authorId'] || null,
      likes: remoteThread['likes'] ?? null,
      replies: remoteThread['replies'] ?? null,
      lastActiveAt: remoteThread['lastActiveAt'] || null,
      latestUpdate: remoteThread['latestUpdate'] || null
    }
  };
}

function evaluateCandidateAgainstCatalog(catalog, candidateRecord) {
  if (!catalog || typeof catalog.findBySha256 !== 'function') {
    throw new TypeError('valid catalog required');
  }
  if (!candidateRecord || typeof candidateRecord !== 'object') {
    throw new TypeError('candidateRecord required');
  }

  const sha = candidateRecord['file']?.['sha256'] || null;
  if (sha) {
    const dup = catalog.findBySha256(sha);
    if (dup) {
      return {
        status: 'duplicate_sha256',
        skipDownload: true,
        blocked: false,
        existing: dup,
        diff: null
      };
    }
  }

  const wk = candidateRecord['workKey'] || computeWorkKey(candidateRecord['source']);
  const existingWork = wk ? catalog.getWork(wk) : null;
  if (!existingWork) {
    return {
      status: 'new_work',
      skipDownload: false,
      blocked: false,
      existing: null,
      diff: null
    };
  }

  const diff = diffManifestRecords(existingWork.latest.record, candidateRecord);
  if (diff.sameContent) {
    return {
      status: 'duplicate_sha256',
      skipDownload: true,
      blocked: false,
      existing: existingWork.latest,
      diff
    };
  }
  if (diff.riskEscalated) {
    return {
      status: 'risk_escalated',
      skipDownload: false,
      blocked: true,
      existing: existingWork.latest,
      diff
    };
  }

  return {
    status: 'new_version',
    skipDownload: false,
    blocked: false,
    existing: existingWork.latest,
    diff
  };
}

async function checkCatalogUpdates({
  manifestDir,
  indexApi,
  workKeys = null,
  maxWorks = DEFAULT_MAX_WORKS,
  bypassCache = false,
  includeAuthorProfile = false,
  clock = getNow
} = {}) {
  if (!indexApi || typeof indexApi.getThread !== 'function') {
    throw new TypeError('indexApi with getThread required');
  }
  const now = () => Number(clock());
  const t0 = now();
  const catalog = buildLocalCatalog(manifestDir);
  const allowedSet = isArr(workKeys) && workKeys.length > 0 ? new Set(workKeys) : null;
  const safeMax = isSafeInt(maxWorks) && maxWorks > 0 ? Math.min(maxWorks, 200) : DEFAULT_MAX_WORKS;

  const targets = catalog['works']
    .filter(w => (!allowedSet || allowedSet.has(w.workKey)))
    .slice(0, safeMax);

  const items = [];
  let checkedCount = 0;
  let updatesAvailable = 0;
  let upToDate = 0;
  let failed = 0;
  let skippedRateLimit = 0;
  let rateLimited = false;

  for (const entry of targets) {
    if (!entry.threadId) {
      items.push({
        workKey: entry.workKey,
        threadId: null,
        guildId: entry.guildId,
        status: 'skipped_no_thread_id',
        hasUpdate: false,
        reasons: ['missing_thread_id'],
        localSummary: {
          title: entry.title,
          version: entry.version,
          fetchedAt: entry.fetchedAt,
          sha256: entry.sha256,
          riskLevel: entry.riskLevel
        },
        remoteSummary: null
      });
      continue;
    }

    if (rateLimited) {
      skippedRateLimit++;
      items.push({
        workKey: entry.workKey,
        threadId: entry.threadId,
        guildId: entry.guildId,
        status: 'skipped_rate_limit',
        hasUpdate: false,
        reasons: ['rate_limited_cooldown'],
        localSummary: {
          title: entry.title,
          version: entry.version,
          fetchedAt: entry.fetchedAt,
          sha256: entry.sha256,
          riskLevel: entry.riskLevel
        },
        remoteSummary: null
      });
      continue;
    }

    const res = await indexApi.getThread(entry.threadId, { bypassCache });
    if (!res || !res.ok) {
      const st = res?.status || 'fetch_failed';
      if (st === 'rate_limited' || st === 'rate_limited_cooldown') {
        rateLimited = true;
        skippedRateLimit++;
      } else {
        failed++;
      }
      items.push({
        workKey: entry.workKey,
        threadId: entry.threadId,
        guildId: entry.guildId,
        status: st,
        hasUpdate: false,
        reasons: [st],
        retryAfterSeconds: res?.retryAfterSeconds ?? null,
        localSummary: {
          title: entry.title,
          version: entry.version,
          fetchedAt: entry.fetchedAt,
          sha256: entry.sha256,
          riskLevel: entry.riskLevel
        },
        remoteSummary: null
      });
      continue;
    }

    checkedCount++;
    const remoteData = res['data'];
    const compared = detectWorkUpdate(entry, remoteData);
    if (compared.status === 'update_available') updatesAvailable++;
    else if (compared.status === 'up_to_date') upToDate++;

    let authorProfile = null;
    if (includeAuthorProfile && typeof indexApi.getAuthorProfile === 'function') {
      const aid = remoteData?.['authorId'] || entry.authorId;
      if (aid) {
        const aRes = await indexApi.getAuthorProfile(aid, { bypassCache });
        if (aRes && aRes.ok) authorProfile = aRes['data'];
      }
    }

    items.push({
      ...compared,
      cached: !!res.cached,
      transport: res.transport || 'unknown',
      authorProfile
    });
  }

  return {
    ok: !rateLimited && failed === 0,
    rateLimited,
    checkedCount,
    updatesAvailable,
    upToDate,
    failed,
    skippedRateLimit,
    totalCatalogWorks: catalog.uniqueWorks,
    totalCatalogRecords: catalog.totalRecords,
    elapsedMs: Math.max(0, Math.round(now() - t0)),
    items,
    executed: false,
    imported: false,
    automaticImportAllowed: false
  };
}

module.exports = {
  DEFAULT_MAX_WORKS,
  buildLocalCatalog,
  detectWorkUpdate,
  evaluateCandidateAgainstCatalog,
  checkCatalogUpdates
};