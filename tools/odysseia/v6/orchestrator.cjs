'use strict';

const { createLoomBridge, DISCORD_ORIGIN, ALLOWED_GUILDS } = require('./loom-bridge.cjs');
const { createIndexApiClient } = require('./index-api.cjs');
const { downloadAuditAndPersistSinglePass } = require('./single-pass-store.cjs');
const { rankItems } = require('../v5/ranker.cjs');
const { code: COMPOSITE_PROBE_CODE } = require('../v5/composite-probe.cjs');
const { buildObserverCode } = require('../v5/observer-acquire.cjs');
const { BLOCKING_PAGE_STATUSES } = require('../v5/pipeline.cjs');
const { createOdysseiaBotDriver } = require('../v7/bot-driver.cjs');

const RETRYABLE_PROBE_STATUSES = Object.freeze(new Set([
  'not_ready',
  'loading',
  'thread_not_mounted',
  'background_thread'
]));

const getNow = () => Date['now']();
const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];

function buildDiscordThreadUrl(guildId, threadId) {
  const g = typeof guildId === 'string' ? guildId.trim() : '';
  const t = typeof threadId === 'string' ? threadId.trim() : '';
  if (!ALLOWED_GUILDS.has(g) || !/^\d{17,20}$/.test(t)) return null;
  return DISCORD_ORIGIN + '/channels/' + g + '/' + t;
}

function createOdysseiaV6Orchestrator({
  controller = null,
  bridge = null,
  indexApi = null,
  botDriver = null,
  storeRoot = null,
  manifestDir = null,
  indexTabId = null,
  discordTabId = null,
  activateWaitMs = 250,
  cacheTtlMs = 60000,
  timeoutMs = 10000,
  hostFetch = null,
  domFallback = null,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  clock = getNow
} = {}) {
  const now = () => Number(clock());

  const resolvedBridge = bridge || (controller
    ? createLoomBridge({ controller, activateWaitMs, sleep })
    : null);

  const browserFetchAdapter = resolvedBridge
    ? resolvedBridge.createBrowserFetchAdapter({ tabId: indexTabId, activateIfNeeded: false })
    : null;

  const resolvedIndexApi = indexApi || createIndexApiClient({
    browserFetch: browserFetchAdapter,
    hostFetch,
    domFallback,
    cacheTtlMs,
    timeoutMs,
    clock: now
  });

  const resolvedBotDriver = botDriver || (resolvedBridge
    ? createOdysseiaBotDriver({ bridge: resolvedBridge, storeRoot, clock: now })
    : null);

  async function discover({
    searchOptions = {},
    rankOptions = {},
    enrichTopK = 0,
    includeAuthorProfile = false,
    bypassCache = false
  } = {}) {
    const timings = {};
    const tSearch0 = now();
    const runSearch = resolvedIndexApi['search'];
    const searchRes = await runSearch(searchOptions, { bypassCache });
    timings.searchMs = Math.max(0, Math.round(now() - tSearch0));

    if (!searchRes || !searchRes.ok) {
      return {
        ok: false,
        stage: 'search',
        status: searchRes ? searchRes.status : 'search_failed',
        transport: searchRes ? searchRes.transport : 'none',
        fallbackUsed: !!searchRes?.fallbackUsed,
        cached: !!searchRes?.cached,
        attempts: searchRes?.attempts || [],
        ranked: null,
        enrichments: [],
        timings
      };
    }

    const tRank0 = now();
    const ranked = rankItems(searchRes.items, {
      query: searchOptions['keyword'] || '',
      nowMs: now(),
      ...rankOptions
    });
    timings.rankMs = Math.max(0, Math.round(now() - tRank0));

    const enrichments = [];
    const safeTopK = isSafeInt(enrichTopK) && enrichTopK > 0 ? Math.min(enrichTopK, 5) : 0;
    if (safeTopK > 0 && ranked.items.length > 0) {
      const tEnrich0 = now();
      const slice = ranked.items.slice(0, safeTopK);
      for (const item of slice) {
        const tid = item['id'];
        const entry = { threadId: tid, detail: null, authorProfile: null };
        try {
          const detailRes = await resolvedIndexApi.getThread(tid, { bypassCache });
          if (detailRes && detailRes.ok) entry.detail = detailRes['data'];
        } catch { /* ignore enrichment error */ }
        if (includeAuthorProfile && item.authorId) {
          try {
            const authorRes = await resolvedIndexApi.getAuthorProfile(item.authorId, { bypassCache });
            if (authorRes && authorRes.ok) entry.authorProfile = authorRes['data'];
          } catch { /* ignore author enrichment error */ }
        }
        enrichments.push(entry);
      }
      timings.enrichMs = Math.max(0, Math.round(now() - tEnrich0));
    }

    return {
      ok: true,
      stage: 'rank',
      status: 'ok',
      transport: searchRes.transport,
      fallbackUsed: !!searchRes.fallbackUsed,
      cached: !!searchRes.cached,
      totalCount: searchRes['total'] ?? ranked.uniqueCount,
      ranked,
      enrichments,
      timings
    };
  }

  async function inspectWork({
    threadUrl = null,
    guildId = null,
    threadId = null,
    tabId = discordTabId,
    navigate = true,
    waitAfterNavigateMs = 500,
    maxReadyRetries = 6,
    retryDelayMs = 150
  } = {}) {
    if (!resolvedBridge) {
      return { ok: false, stage: 'inspect', status: 'bridge_unavailable', needsUserAction: false, tabId: null, probe: null, timings: {} };
    }

    const timings = {};
    let targetTab = tabId;
    if (!targetTab) {
      const tRes0 = now();
      const found = await resolvedBridge.resolveTab('discord', { guildId });
      timings.resolveTabMs = Math.max(0, Math.round(now() - tRes0));
      if (!found.ok) {
        return {
          ok: false,
          stage: 'inspect',
          status: found.status,
          needsUserAction: found.status === 'no_reusable_tab',
          tabId: null,
          probe: null,
          timings
        };
      }
      targetTab = found.tab.tabId;
    }

    const destination = (typeof threadUrl === 'string' && threadUrl.trim())
      ? threadUrl.trim()
      : buildDiscordThreadUrl(guildId, threadId);

    if (navigate && destination) {
      const tNav0 = now();
      const navRes = await resolvedBridge.navigateInTab(targetTab, destination, {
        kind: 'discord',
        activateIfNeeded: true
      });
      timings.navigateMs = Math.max(0, Math.round(now() - tNav0));
      if (!navRes.ok) {
        return {
          ok: false,
          stage: 'inspect',
          status: navRes.status,
          needsUserAction: false,
          tabId: targetTab,
          probe: null,
          timings
        };
      }
      if (waitAfterNavigateMs > 0) await sleep(waitAfterNavigateMs);
    }

    const tProbe0 = now();
    let probe = null;
    const retries = isSafeInt(maxReadyRetries) && maxReadyRetries >= 0 ? Math.min(maxReadyRetries, 20) : 6;
    for (let attempt = 0; attempt <= retries; attempt++) {
      probe = await resolvedBridge.runCompositeProbe({
        tab: targetTab,
        code: COMPOSITE_PROBE_CODE,
        activateIfNeeded: !navigate && attempt === 0
      });
      const st = probe?.status || 'probe_failed';
      if (st === 'ok' || !RETRYABLE_PROBE_STATUSES.has(st)) break;
      if (attempt < retries && retryDelayMs > 0) await sleep(retryDelayMs);
    }
    timings.inspectMs = Math.max(0, Math.round(now() - tProbe0));

    const status = probe?.status || 'probe_failed';
    if (status !== 'ok') {
      return {
        ok: false,
        stage: 'inspect',
        status,
        needsUserAction: BLOCKING_PAGE_STATUSES.has(status),
        tabId: targetTab,
        probe,
        timings
      };
    }

    return {
      ok: true,
      stage: 'inspect',
      status: 'ok',
      needsUserAction: false,
      tabId: targetTab,
      probe,
      timings
    };
  }

  async function acquireWork({
    tabId = discordTabId,
    observerOptions = {},
    botOptions = null
  } = {}) {
    if (botOptions && typeof botOptions === 'object') {
      if (!resolvedBotDriver) {
        return { ok: false, stage: 'acquire', status: 'bot_driver_unavailable', needsUserAction: false, result: null, timings: {} };
      }
      const timings = {};
      const t0 = now();
      const result = await resolvedBotDriver.acquireResource({
        tabId,
        ...botOptions
      });
      timings.acquireMs = Math.max(0, Math.round(now() - t0));
      return {
        ok: !!result?.ok,
        stage: 'acquire',
        status: result?.status || (result?.ok ? 'ok' : 'acquire_failed'),
        needsUserAction: !!result?.needsUserAction,
        result,
        timings
      };
    }
    if (!resolvedBridge) {
      return { ok: false, stage: 'acquire', status: 'bridge_unavailable', needsUserAction: false, result: null, timings: {} };
    }
    const timings = {};
    const t0 = now();
    const code = buildObserverCode(observerOptions);
    const result = await resolvedBridge.runAcquireObserver({
      tab: tabId,
      code,
      activateIfNeeded: true
    });
    timings.acquireMs = Math.max(0, Math.round(now() - t0));
    const ok = !!result?.ok;
    const status = result?.status || (ok ? 'ok' : 'acquire_failed');
    return {
      ok,
      stage: 'acquire',
      status,
      needsUserAction: status === 'challenge_detected' || status === 'dialog_blocked',
      result,
      timings
    };
  }

  async function fetchAsset({
    url,
    source = {},
    work = {},
    saveDir = manifestDir,
    fileName = null,
    expectedSha256 = null,
    maxBytes,
    timeoutMs: dlTimeoutMs,
    fetchImpl: customFetch = fetchImpl,
    blockOnRiskEscalation = true,
    writeManifest = true
  } = {}) {
    return downloadAuditAndPersistSinglePass({
      url,
      source,
      work,
      saveDir,
      fileName,
      expectedSha256,
      maxBytes,
      timeoutMs: dlTimeoutMs,
      fetchImpl: customFetch,
      blockOnRiskEscalation,
      writeManifest,
      clock: now
    });
  }

  async function runWorkflow({
    searchOptions = null,
    rankOptions = {},
    enrichTopK = 0,
    includeAuthorProfile = false,
    selectCandidate = null,
    threadUrl = null,
    guildId = null,
    threadId = null,
    tabId = discordTabId,
    navigate = true,
    waitAfterNavigateMs = 500,
    maxReadyRetries = 6,
    retryDelayMs = 150,
    observerOptions = null,
    botOptions = null,
    downloadOptions = null
  } = {}) {
    const startedAt = now();
    const trace = [];
    let selected = null;
    let discovery = null;

    if (searchOptions) {
      discovery = await discover({ searchOptions, rankOptions, enrichTopK, includeAuthorProfile });
      trace.push({ stage: 'discover', ok: discovery.ok, status: discovery.status, timings: discovery.timings });
      if (!discovery.ok) {
        return {
          ok: false,
          stoppedAt: 'discover',
          status: discovery.status,
          needsUserAction: false,
          trace,
          totalMs: Math.max(0, Math.round(now() - startedAt)),
          discovery
        };
      }
      const list = isArr(discovery.ranked?.items) ? discovery.ranked.items : [];
      selected = typeof selectCandidate === 'function' ? selectCandidate(list) : (list[0] || null);
      if (!selected) {
        return {
          ok: false,
          stoppedAt: 'rank',
          status: 'no_candidates',
          needsUserAction: false,
          trace,
          totalMs: Math.max(0, Math.round(now() - startedAt)),
          discovery
        };
      }
    }

    let inspectRes = null;
    const effectiveUrl = threadUrl || selected?.original || buildDiscordThreadUrl(guildId || selected?.guildId, threadId || selected?.['id']);
    if (resolvedBridge && (effectiveUrl || tabId)) {
      inspectRes = await inspectWork({
        threadUrl: effectiveUrl,
        guildId: guildId || selected?.guildId || null,
        threadId: threadId || selected?.['id'] || null,
        tabId,
        navigate: navigate && !!effectiveUrl,
        waitAfterNavigateMs,
        maxReadyRetries,
        retryDelayMs
      });
      trace.push({ stage: 'inspect', ok: inspectRes.ok, status: inspectRes.status, timings: inspectRes.timings });
      if (!inspectRes.ok) {
        return {
          ok: false,
          stoppedAt: 'inspect',
          status: inspectRes.status,
          needsUserAction: inspectRes.needsUserAction,
          trace,
          totalMs: Math.max(0, Math.round(now() - startedAt)),
          discovery,
          selected,
          inspect: inspectRes
        };
      }
    }

    let acquireRes = null;
    if ((observerOptions || botOptions) && resolvedBridge) {
      acquireRes = await acquireWork({
        tabId: inspectRes?.tabId || tabId,
        observerOptions: observerOptions || {},
        botOptions: botOptions
          ? {
              guildId: guildId || selected?.guildId || inspectRes?.probe?.source?.guild || null,
              threadId: threadId || selected?.['id'] || inspectRes?.probe?.source?.thread || null,
              ...botOptions
            }
          : null
      });
      trace.push({ stage: 'acquire', ok: acquireRes.ok, status: acquireRes.status, timings: acquireRes.timings });
      if (!acquireRes.ok) {
        return {
          ok: false,
          stoppedAt: 'acquire',
          status: acquireRes.status,
          needsUserAction: acquireRes.needsUserAction,
          trace,
          totalMs: Math.max(0, Math.round(now() - startedAt)),
          discovery,
          selected,
          inspect: inspectRes,
          acquire: acquireRes
        };
      }
    }

    let assetRes = null;
    const capturedUrl = isArr(acquireRes?.result?.downloadUrls) && acquireRes.result.downloadUrls.length > 0
      ? acquireRes.result.downloadUrls[0]
      : null;
    const effectiveDownloadUrl = downloadOptions?.['url'] || capturedUrl;
    if (downloadOptions && effectiveDownloadUrl) {
      const mergedSource = {
        guildId: selected?.guildId || inspectRes?.probe?.source?.guild || guildId || null,
        threadId: selected?.['id'] || inspectRes?.probe?.source?.thread || threadId || null,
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
      assetRes = await fetchAsset({
        ...downloadOptions,
        url: effectiveDownloadUrl,
        source: mergedSource,
        work: mergedWork
      });
      trace.push({
        stage: 'fetch_asset',
        ok: assetRes.ok,
        status: assetRes.status,
        networkRequests: assetRes.networkRequests,
        timings: assetRes.timings
      });
      if (!assetRes.ok) {
        return {
          ok: false,
          stoppedAt: assetRes.stage,
          status: assetRes.status,
          needsUserAction: assetRes.status === 'risk_escalated_blocked',
          trace,
          totalMs: Math.max(0, Math.round(now() - startedAt)),
          discovery,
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
      needsUserAction: false,
      trace,
      totalMs: Math.max(0, Math.round(now() - startedAt)),
      discovery,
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
    bridge: resolvedBridge,
    indexApi: resolvedIndexApi,
    botDriver: resolvedBotDriver,
    discover,
    inspectWork,
    acquireWork,
    fetchAsset,
    runWorkflow,
    getStats() {
      return {
        indexApi: resolvedIndexApi.getStats()
      };
    }
  });
}

module.exports = {
  RETRYABLE_PROBE_STATUSES,
  buildDiscordThreadUrl,
  createOdysseiaV6Orchestrator
};