'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { checkCatalogUpdates } = require('./catalog.cjs');

const CHECKPOINT_VERSION = 1;
const DEFAULT_BATCH_LIMIT = 10;
const DEFAULT_DELAY_MS = 300;
const MAX_BATCH_LIMIT = 100;

const BLOCKING_WORK_STATUSES = Object.freeze(new Set([
  'password_required',
  'challenge_detected',
  'dialog_blocked',
  'age_gate',
  'access_denied',
  'login_required',
  'login_route',
  'risk_escalated_blocked',
  'risk_escalated',
  'no_option_selected',
  'draft_not_empty',
  'no_reusable_tab'
]));

const RATE_LIMIT_STATUSES = Object.freeze(new Set([
  'rate_limited',
  'rate_limited_cooldown'
]));

const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];
const isAbsPath = path['isAbsolute'];
const getNow = () => Date['now']();

function emptyCheckpoint() {
  return {
    version: CHECKPOINT_VERSION,
    updatedAt: null,
    completed: {},
    blocked: {},
    failed: {}
  };
}

function assertCheckpointPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || !isAbsPath(filePath)) {
    throw new TypeError('absolute checkpointPath required');
  }
  const parent = path.dirname(filePath);
  const pst = fs.lstatSync(parent);
  if (!pst['isDirectory']() || pst['isSymbolicLink']()) {
    throw new Error('checkpoint parent must be a real directory');
  }
  return filePath;
}

function loadSyncCheckpoint(checkpointPath) {
  const target = assertCheckpointPath(checkpointPath);
  if (!fs.existsSync(target)) {
    return emptyCheckpoint();
  }
  const st = fs.lstatSync(target);
  if (!st['isFile']() || st['isSymbolicLink']() || st.size > 2 * 1024 * 1024) {
    throw new Error('invalid checkpoint file');
  }
  const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
  if (!raw || typeof raw !== 'object' || isArr(raw)) {
    throw new Error('corrupted checkpoint payload');
  }
  return {
    version: CHECKPOINT_VERSION,
    updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : null,
    completed: raw['completed'] && typeof raw['completed'] === 'object' && !isArr(raw['completed'])
      ? { ...raw['completed'] }
      : {},
    blocked: raw['blocked'] && typeof raw['blocked'] === 'object' && !isArr(raw['blocked'])
      ? { ...raw['blocked'] }
      : {},
    failed: raw['failed'] && typeof raw['failed'] === 'object' && !isArr(raw['failed'])
      ? { ...raw['failed'] }
      : {}
  };
}

function saveSyncCheckpoint(checkpointPath, state, nowMs = getNow()) {
  const target = assertCheckpointPath(checkpointPath);
  const payload = {
    version: CHECKPOINT_VERSION,
    updatedAt: new Date(nowMs).toISOString(),
    completed: state['completed'] || {},
    blocked: state['blocked'] || {},
    failed: state['failed'] || {}
  };
  const serialized = JSON.stringify(payload, null, 2) + '\n';
  const procPid = process['pid'];
  const tmpPath = target + '.tmp-' + procPid + '-' + nowMs;
  fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(tmpPath, target);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }
  return { ok: true, checkpointPath: target, updatedAt: payload.updatedAt };
}

function normalizeWorkItem(raw, idx) {
  if (!raw || typeof raw !== 'object') {
    return { valid: false, workKey: 'invalid:' + idx };
  }
  const guildId = typeof raw['guildId'] === 'string' && /^\d{17,20}$/.test(raw['guildId'].trim())
    ? raw['guildId'].trim()
    : null;
  const threadId = typeof raw['threadId'] === 'string' && /^\d{17,20}$/.test(raw['threadId'].trim())
    ? raw['threadId'].trim()
    : null;
  const threadUrl = typeof raw['threadUrl'] === 'string' && raw['threadUrl'].trim()
    ? raw['threadUrl'].trim()
    : null;
  const explicitKey = typeof raw['workKey'] === 'string' && raw['workKey'].trim()
    ? raw['workKey'].trim()
    : null;
  const workKey = explicitKey || (guildId && threadId ? `${guildId}:${threadId}` : (threadId ? `thread:${threadId}` : null));
  if (!workKey) {
    return { valid: false, workKey: 'invalid:' + idx };
  }
  return {
    valid: true,
    workKey,
    guildId,
    threadId,
    threadUrl,
    title: typeof raw['title'] === 'string' ? raw['title'].trim() : null,
    passwordMention: raw['passwordMention'] === true,
    raw
  };
}

function createBatchSyncRunner({
  orchestrator = null,
  indexApi = null,
  manifestDir = null,
  checkpointPath = null,
  maxWorks = DEFAULT_BATCH_LIMIT,
  delayBetweenWorksMs = DEFAULT_DELAY_MS,
  stopOnRateLimit = true,
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  clock = getNow
} = {}) {
  const now = () => Number(clock());
  const safeDefaultMax = isSafeInt(maxWorks) && maxWorks > 0
    ? Math.min(maxWorks, MAX_BATCH_LIMIT)
    : DEFAULT_BATCH_LIMIT;
  const safeDefaultDelay = isSafeInt(delayBetweenWorksMs) && delayBetweenWorksMs >= 0 && delayBetweenWorksMs <= 60000
    ? delayBetweenWorksMs
    : DEFAULT_DELAY_MS;

  async function planFromCatalog({
    dir = manifestDir,
    workKeys = null,
    limit = safeDefaultMax,
    bypassCache = false
  } = {}) {
    const api = indexApi || orchestrator?.['indexApi'] || null;
    if (!api) {
      throw new Error('indexApi or orchestrator.indexApi required for catalog planning');
    }
    const checkRes = await checkCatalogUpdates({
      manifestDir: dir,
      indexApi: api,
      workKeys,
      maxWorks: limit,
      bypassCache,
      clock: now
    });
    const pendingWorks = checkRes['items']
      .filter(it => it['status'] === 'update_available')
      .map(it => ({
        workKey: it['workKey'],
        guildId: it['guildId'],
        threadId: it['threadId'],
        title: it['remoteSummary']?.['title'] || it['localSummary']?.['title'] || null,
        reasons: it['reasons'] || []
      }));
    return {
      ok: checkRes.ok,
      rateLimited: checkRes.rateLimited,
      checkedCount: checkRes.checkedCount,
      updatesAvailable: checkRes.updatesAvailable,
      pendingWorks,
      checkReport: checkRes
    };
  }

  async function runBatch({
    works = [],
    resume = true,
    dryRun = false,
    limit = safeDefaultMax,
    delayMs = safeDefaultDelay,
    processWork = null,
    workflowOptionsForWork = null
  } = {}) {
    const startedAt = now();
    const safeLimit = isSafeInt(limit) && limit > 0 ? Math.min(limit, MAX_BATCH_LIMIT) : safeDefaultMax;
    const safeDelay = isSafeInt(delayMs) && delayMs >= 0 && delayMs <= 60000 ? delayMs : safeDefaultDelay;
    const queue = isArr(works) ? works : [];

    const checkpoint = checkpointPath && resume
      ? loadSyncCheckpoint(checkpointPath)
      : emptyCheckpoint();

    const results = [];
    let processedCount = 0;
    let succeededCount = 0;
    let duplicateSkippedCount = 0;
    let checkpointSkippedCount = 0;
    let blockedCount = 0;
    let failedCount = 0;
    let deferredCount = 0;
    let rateLimited = false;

    const persistIfEnabled = () => {
      if (checkpointPath && !dryRun) {
        saveSyncCheckpoint(checkpointPath, checkpoint, now());
      }
    };

    for (let i = 0; i < queue.length; i++) {
      const item = normalizeWorkItem(queue[i], i);
      if (!item.valid) {
        failedCount++;
        results.push({
          workKey: item.workKey,
          ok: false,
          status: 'invalid_work_item',
          needsUserAction: false,
          elapsedMs: 0
        });
        continue;
      }

      if (resume && checkpoint['completed'][item.workKey]) {
        checkpointSkippedCount++;
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: true,
          status: 'skipped_checkpoint',
          needsUserAction: false,
          previousRecord: checkpoint['completed'][item.workKey],
          elapsedMs: 0
        });
        continue;
      }

      if (processedCount >= safeLimit) {
        deferredCount++;
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: false,
          status: 'deferred_budget',
          needsUserAction: false,
          elapsedMs: 0
        });
        continue;
      }

      if (rateLimited && stopOnRateLimit) {
        deferredCount++;
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: false,
          status: 'deferred_rate_limit',
          needsUserAction: false,
          elapsedMs: 0
        });
        continue;
      }

      if (dryRun) {
        processedCount++;
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: true,
          status: 'dry_run_planned',
          needsUserAction: false,
          elapsedMs: 0
        });
        continue;
      }

      if (item.passwordMention) {
        processedCount++;
        blockedCount++;
        const blockEntry = {
          status: 'password_required',
          blockedAt: new Date(now()).toISOString(),
          needsUserAction: true
        };
        checkpoint['blocked'][item.workKey] = blockEntry;
        persistIfEnabled();
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: false,
          status: 'password_required',
          needsUserAction: true,
          elapsedMs: 0
        });
        continue;
      }

      if (processedCount > 0 && safeDelay > 0) {
        await sleep(safeDelay);
      }

      const itemStart = now();
      processedCount++;
      let outcome = null;

      try {
        if (typeof processWork === 'function') {
          outcome = await processWork(item, { manifestDir, checkpoint, index: i });
        } else if (orchestrator && typeof orchestrator['runWorkflow'] === 'function') {
          const extra = typeof workflowOptionsForWork === 'function'
            ? (workflowOptionsForWork(item) || {})
            : {};
          outcome = await orchestrator['runWorkflow']({
            guildId: item.guildId,
            threadId: item.threadId,
            threadUrl: item.threadUrl,
            ...extra
          });
        } else {
          outcome = { ok: false, status: 'executor_unavailable', needsUserAction: false };
        }
      } catch {
        outcome = { ok: false, status: 'work_execution_error', needsUserAction: false };
      }

      const elapsedMs = Math.max(0, Math.round(now() - itemStart));
      const status = typeof outcome?.['status'] === 'string' ? outcome['status'] : (outcome?.ok ? 'ok' : 'failed');
      const ok = !!outcome?.ok;

      if (ok) {
        if (status === 'duplicate_sha256') {
          duplicateSkippedCount++;
        } else {
          succeededCount++;
        }
        delete checkpoint['blocked'][item.workKey];
        delete checkpoint['failed'][item.workKey];
        checkpoint['completed'][item.workKey] = {
          status,
          completedAt: new Date(now()).toISOString(),
          sha256: outcome?.['asset']?.['sha256'] || outcome?.['sha256'] || null
        };
        persistIfEnabled();
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: true,
          status,
          needsUserAction: false,
          elapsedMs,
          outcome
        });
      } else if (RATE_LIMIT_STATUSES.has(status)) {
        rateLimited = true;
        deferredCount++;
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: false,
          status,
          needsUserAction: false,
          elapsedMs,
          outcome
        });
      } else if (outcome?.['needsUserAction'] === true || BLOCKING_WORK_STATUSES.has(status)) {
        blockedCount++;
        checkpoint['blocked'][item.workKey] = {
          status,
          blockedAt: new Date(now()).toISOString(),
          needsUserAction: true
        };
        persistIfEnabled();
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: false,
          status,
          needsUserAction: true,
          elapsedMs,
          outcome
        });
      } else {
        failedCount++;
        checkpoint['failed'][item.workKey] = {
          status,
          failedAt: new Date(now()).toISOString()
        };
        persistIfEnabled();
        results.push({
          workKey: item.workKey,
          threadId: item.threadId,
          guildId: item.guildId,
          ok: false,
          status,
          needsUserAction: false,
          elapsedMs,
          outcome
        });
      }
    }

    return {
      ok: failedCount === 0 && !rateLimited,
      dryRun: !!dryRun,
      rateLimited,
      totalQueued: queue.length,
      processedCount,
      succeededCount,
      duplicateSkippedCount,
      checkpointSkippedCount,
      blockedCount,
      failedCount,
      deferredCount,
      elapsedMs: Math.max(0, Math.round(now() - startedAt)),
      checkpointPath: checkpointPath || null,
      results,
      executed: false,
      imported: false,
      automaticImportAllowed: false
    };
  }

  return Object.freeze({
    planFromCatalog,
    runBatch
  });
}

module.exports = {
  CHECKPOINT_VERSION,
  DEFAULT_BATCH_LIMIT,
  DEFAULT_DELAY_MS,
  MAX_BATCH_LIMIT,
  BLOCKING_WORK_STATUSES,
  RATE_LIMIT_STATUSES,
  loadSyncCheckpoint,
  saveSyncCheckpoint,
  createBatchSyncRunner
};