'use strict';

const path = require('node:path');
const { searchWithFallback } = require('./api-search.cjs');
const { rankItems } = require('./ranker.cjs');
const { code: COMPOSITE_PROBE_CODE } = require('./composite-probe.cjs');
const { buildObserverCode } = require('./observer-acquire.cjs');
const {
  computeWorkKey,
  buildManifestRecord,
  diffManifestRecords,
  writeSidecar,
  scanManifestDir
} = require('./manifest.cjs');
const { downloadAndInspect } = require('../v3/downloader.cjs');
const { downloadAuditAndPersistSinglePass } = require('../v6/single-pass-store.cjs');

const getNow = () => Date['now']();
const isArr = Array['isArray'];

const BLOCKING_PAGE_STATUSES = Object.freeze(new Set([
  'age_gate',
  'access_denied',
  'dialog_blocked',
  'login_required',
  'login_route',
  'out_of_scope',
  'layout_clipped',
  'connection_error',
  'app_handoff',
  'ambiguous_web_continue'
]));

function createPipeline({
  browserFetch = null,
  hostFetch = null,
  domFallback = null,
  runCompositeProbe = null,
  runAcquireObserver = null,
  downloadImpl = downloadAndInspect,
  manifestDir = null,
  clock = getNow
} = {}) {
  const now = () => Number(clock());

  async function runStage(timings, stageName, fn) {
    const t0 = now();
    const result = await fn();
    timings[stageName] = Math.max(0, Math.round(now() - t0));
    return result;
  }

  async function searchAndRank({
    searchOptions = {},
    rankOptions = {},
    timeoutMs = 10000
  } = {}) {
    const timings = {};
    const searchRes = await runStage(timings, 'searchMs', () => searchWithFallback({
      options: searchOptions,
      browserFetch,
      hostFetch,
      domFallback,
      timeoutMs
    }));

    if (!searchRes.ok) {
      return {
        ok: false,
        stage: 'search',
        status: searchRes.status,
        transport: searchRes.transport,
        fallbackUsed: searchRes.fallbackUsed,
        attempts: searchRes.attempts,
        ranked: null,
        timings
      };
    }

    const ranked = await runStage(timings, 'rankMs', () => rankItems(searchRes.items, {
      query: searchOptions['keyword'] || '',
      nowMs: now(),
      ...rankOptions
    }));

    return {
      ok: true,
      stage: 'rank',
      status: 'ok',
      transport: searchRes.transport,
      fallbackUsed: searchRes.fallbackUsed,
      attempts: searchRes.attempts,
      total: searchRes['total'],
      ranked,
      timings
    };
  }

  async function inspectThread({ tab = null, context = null } = {}) {
    if (typeof runCompositeProbe !== 'function') {
      return { ok: false, stage: 'inspect', status: 'probe_unavailable', probe: null, timings: {} };
    }
    const timings = {};
    const probe = await runStage(timings, 'inspectMs', () => runCompositeProbe({
      tab,
      code: COMPOSITE_PROBE_CODE,
      context
    }));
    const status = probe?.status || 'probe_failed';
    if (status !== 'ok') {
      return {
        ok: false,
        stage: 'inspect',
        status,
        needsUserAction: BLOCKING_PAGE_STATUSES.has(status),
        probe,
        timings
      };
    }
    return {
      ok: true,
      stage: 'inspect',
      status: 'ok',
      needsUserAction: false,
      probe,
      timings
    };
  }

  async function acquireWithObserver({
    tab = null,
    observerOptions = {},
    context = null
  } = {}) {
    if (typeof runAcquireObserver !== 'function') {
      return { ok: false, stage: 'acquire', status: 'observer_unavailable', result: null, timings: {} };
    }
    const timings = {};
    const code = buildObserverCode(observerOptions);
    const result = await runStage(timings, 'acquireMs', () => runAcquireObserver({
      tab,
      code,
      options: observerOptions,
      context
    }));
    const ok = !!result?.ok;
    return {
      ok,
      stage: 'acquire',
      status: result?.status || (ok ? 'ok' : 'acquire_failed'),
      needsUserAction: result?.status === 'challenge_detected' || result?.status === 'dialog_blocked',
      result,
      timings
    };
  }

  async function downloadAuditAndManifest({
    url,
    source = {},
    work = {},
    saveDir = manifestDir,
    fileName = null,
    expectedSha256 = null,
    maxBytes,
    timeoutMs,
    fetchImpl,
    blockOnRiskEscalation = true,
    writeManifest = true
  } = {}) {
    if (downloadImpl === downloadAndInspect) {
      return downloadAuditAndPersistSinglePass({
        url,
        source,
        work,
        saveDir,
        fileName,
        expectedSha256,
        maxBytes,
        timeoutMs,
        fetchImpl,
        blockOnRiskEscalation,
        writeManifest,
        clock
      });
    }
    const timings = {};
    let existingIndex = null;
    if (saveDir) {
      existingIndex = await runStage(timings, 'indexMs', () => scanManifestDir(saveDir));
      if (expectedSha256) {
        const hit = existingIndex.findBySha256(expectedSha256);
        if (hit) {
          return {
            ok: true,
            stage: 'manifest',
            status: 'deduplicated_by_sha256',
            deduplicated: true,
            existingSidecarPath: hit.sidecarPath,
            manifest: hit.record,
            diff: null,
            download: null,
            executed: false,
            imported: false,
            automaticImportAllowed: false,
            timings
          };
        }
      }
    }

    const dl = await runStage(timings, 'downloadAndAuditMs', () => downloadImpl({
      url,
      maxBytes,
      timeoutMs,
      expectedSha256,
      saveDir: null,
      fileName,
      fetchImpl
    }));

    if (!dl || !dl.ok) {
      return {
        ok: false,
        stage: 'download',
        status: dl?.status || 'download_failed',
        deduplicated: false,
        download: dl || null,
        manifest: null,
        diff: null,
        executed: false,
        imported: false,
        automaticImportAllowed: false,
        timings
      };
    }

    if (existingIndex) {
      const shaHit = existingIndex.findBySha256(dl.sha256);
      if (shaHit) {
        return {
          ok: true,
          stage: 'manifest',
          status: 'deduplicated_by_sha256',
          deduplicated: true,
          existingSidecarPath: shaHit.sidecarPath,
          manifest: shaHit.record,
          diff: null,
          download: dl,
          executed: false,
          imported: false,
          automaticImportAllowed: false,
          timings
        };
      }
    }

    const resolvedSource = {
      ...source,
      channelId: source['channelId'] || dl.channelId || null,
      attachmentId: source['attachmentId'] || dl.attachmentId || null
    };
    const resolvedFileName = fileName || (dl.savedPath ? path.basename(dl.savedPath) : null) || 'asset.bin';
    const record = buildManifestRecord({
      source: resolvedSource,
      work,
      file: {
        fileName: resolvedFileName,
        bytes: dl.bytes,
        sha256: dl.sha256
      },
      inspection: dl.inspection,
      fetchedAt: new Date(now()).toISOString()
    });

    let diff = null;
    const workKey = computeWorkKey(resolvedSource);
    if (existingIndex && workKey) {
      const prev = existingIndex.findLatestForWork(workKey);
      if (prev) {
        diff = diffManifestRecords(prev.record, record);
      }
    }

    if (blockOnRiskEscalation && diff && diff.riskEscalated) {
      return {
        ok: false,
        stage: 'audit',
        status: 'risk_escalated_blocked',
        deduplicated: false,
        download: dl,
        manifest: record,
        diff,
        savedPath: null,
        sidecarPath: null,
        executed: false,
        imported: false,
        automaticImportAllowed: false,
        timings
      };
    }

    let savedPath = null;
    let sidecarPath = null;
    if (saveDir) {
      const saveRes = await runStage(timings, 'persistMs', async () => {
        const persisted = await downloadImpl({
          url,
          maxBytes,
          timeoutMs,
          expectedSha256: dl.sha256,
          saveDir,
          fileName: resolvedFileName,
          fetchImpl
        });
        if (!persisted || !persisted.ok || !persisted.savedPath) {
          return { ok: false, status: persisted?.status || 'save_failed', persisted };
        }
        let scPath = null;
        if (writeManifest) {
          const sc = writeSidecar(persisted.savedPath, record, { overwrite: false });
          scPath = sc.sidecarPath;
        }
        return { ok: true, savedPath: persisted.savedPath, sidecarPath: scPath, persisted };
      });
      if (!saveRes.ok) {
        return {
          ok: false,
          stage: 'manifest',
          status: saveRes.status,
          deduplicated: false,
          download: saveRes.persisted || dl,
          manifest: record,
          diff,
          savedPath: null,
          sidecarPath: null,
          executed: false,
          imported: false,
          automaticImportAllowed: false,
          timings
        };
      }
      savedPath = saveRes.savedPath;
      sidecarPath = saveRes.sidecarPath;
    }

    return {
      ok: true,
      stage: 'manifest',
      status: record.audit.riskLevel === 'high' ? 'verified_high_risk' : 'verified',
      deduplicated: false,
      download: dl,
      manifest: record,
      diff,
      savedPath,
      sidecarPath,
      executed: false,
      imported: false,
      automaticImportAllowed: false,
      timings
    };
  }

  async function runFull({
    searchOptions = null,
    rankOptions = {},
    selectCandidate = null,
    tab = null,
    observerOptions = null,
    downloadOptions = null
  } = {}) {
    const startedAt = now();
    const trace = [];
    let selected = null;

    if (searchOptions) {
      const sr = await searchAndRank({ searchOptions, rankOptions });
      trace.push({ stage: 'search_rank', ok: sr.ok, status: sr.status, timings: sr.timings });
      if (!sr.ok) {
        return { ok: false, stoppedAt: 'search_rank', status: sr.status, trace, totalMs: Math.round(now() - startedAt), searchRank: sr };
      }
      const list = isArr(sr.ranked?.items) ? sr.ranked.items : [];
      selected = typeof selectCandidate === 'function' ? selectCandidate(list) : (list[0] || null);
      if (!selected) {
        return { ok: false, stoppedAt: 'rank', status: 'no_candidates', trace, totalMs: Math.round(now() - startedAt), searchRank: sr };
      }
    }

    let inspectRes = null;
    if (typeof runCompositeProbe === 'function') {
      inspectRes = await inspectThread({ tab, context: { selected } });
      trace.push({ stage: 'inspect', ok: inspectRes.ok, status: inspectRes.status, timings: inspectRes.timings });
      if (!inspectRes.ok) {
        return {
          ok: false,
          stoppedAt: 'inspect',
          status: inspectRes.status,
          needsUserAction: inspectRes.needsUserAction,
          trace,
          totalMs: Math.round(now() - startedAt),
          selected,
          inspect: inspectRes
        };
      }
    }

    let acquireRes = null;
    if (observerOptions && typeof runAcquireObserver === 'function') {
      acquireRes = await acquireWithObserver({ tab, observerOptions, context: { selected, inspect: inspectRes } });
      trace.push({ stage: 'acquire', ok: acquireRes.ok, status: acquireRes.status, timings: acquireRes.timings });
      if (!acquireRes.ok) {
        return {
          ok: false,
          stoppedAt: 'acquire',
          status: acquireRes.status,
          needsUserAction: acquireRes.needsUserAction,
          trace,
          totalMs: Math.round(now() - startedAt),
          selected,
          inspect: inspectRes,
          acquire: acquireRes
        };
      }
    }

    let assetRes = null;
    if (downloadOptions && downloadOptions['url']) {
      const mergedSource = {
        guildId: selected?.guildId || inspectRes?.probe?.source?.guild || null,
        threadId: selected?.['id'] || inspectRes?.probe?.source?.thread || null,
        messageId: acquireRes?.result?.matchedPanel?.messageId || null,
        ...(downloadOptions['source'] || {})
      };
      const mergedWork = {
        title: selected?.title || null,
        author: selected?.author || inspectRes?.probe?.firstAuthor || null,
        authorId: selected?.authorId || null,
        version: acquireRes?.result?.matchedPanel?.['delivery']?.version || selected?.version?.rawVersion || null,
        ...(downloadOptions['work'] || {})
      };
      assetRes = await downloadAuditAndManifest({
        ...downloadOptions,
        source: mergedSource,
        work: mergedWork
      });
      trace.push({ stage: 'download_audit_manifest', ok: assetRes.ok, status: assetRes.status, timings: assetRes.timings });
      if (!assetRes.ok) {
        return {
          ok: false,
          stoppedAt: assetRes.stage,
          status: assetRes.status,
          trace,
          totalMs: Math.round(now() - startedAt),
          selected,
          inspect: inspectRes,
          acquire: acquireRes,
          asset: assetRes
        };
      }
    }

    return {
      ok: true,
      stoppedAt: null,
      status: assetRes ? assetRes.status : 'ok',
      trace,
      totalMs: Math.round(now() - startedAt),
      selected,
      inspect: inspectRes,
      acquire: acquireRes,
      asset: assetRes,
      executed: false,
      imported: false,
      automaticImportAllowed: false
    };
  }

  return Object.freeze({
    searchAndRank,
    inspectThread,
    acquireWithObserver,
    downloadAuditAndManifest,
    runFull
  });
}

module.exports = {
  BLOCKING_PAGE_STATUSES,
  createPipeline
};