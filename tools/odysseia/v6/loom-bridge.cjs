'use strict';

const { APP, unwrap } = require('../v3/loom-reader.cjs');

const DISCORD_ORIGIN = 'https' + '://' + ['discord', 'com'].join('.');
const INDEX_ORIGIN = 'https' + '://' + ['odysseia-forum-webpage', 'pages', 'dev'].join('.');
const ALLOWED_GUILDS = Object.freeze(new Set(['1134557553011998840', '1380075940285124724']));
const VALID_TAB_RE = /^browser:[1-9]\d{0,14}$/;
const DEFAULT_ACTIVATE_WAIT_MS = 250;

const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !isArr(val);
}

function isValidTabId(tabId) {
  return typeof tabId === 'string' && VALID_TAB_RE.test(tabId);
}

function isAllowedTargetUrl(rawUrl, kind = 'any') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let u;
  try { u = new URL(rawUrl.trim()); } catch { return false; }
  if (u.username || u.password) return false;
  if (kind === 'index' || kind === 'any') {
    if (u.origin === INDEX_ORIGIN) return true;
  }
  if (kind === 'discord' || kind === 'any') {
    if (u.origin === DISCORD_ORIGIN) {
      const m = /^\/channels\/(\d{17,20})(?:\/|$)/.exec(u.pathname);
      if (m && ALLOWED_GUILDS.has(m[1])) return true;
    }
  }
  return false;
}

function extractTabsFromOutput(output) {
  const candidates = [
    output?.details?.response?.result?.tabs,
    output?.details?.response?.result?.targets,
    output?.result?.tabs,
    output?.result?.targets,
    output?.tabs,
    output?.targets
  ];
  for (const list of candidates) {
    if (isArr(list)) return list;
  }
  return null;
}

function normalizeTabEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const tabId = raw['targetId'] || raw['id'] || raw['tabId'];
  if (!isValidTabId(tabId)) return null;
  const assistance = isPlainObject(raw['assistance']) ? raw['assistance'] : null;
  const assistanceStatus = assistance
    ? String(assistance['status'] || '')
    : (typeof raw['assistanceStatus'] === 'string' ? raw['assistanceStatus'] : null);
  const lockedByAssistance = raw['lockedByAssistance'] === true || assistanceStatus === 'waiting';
  return {
    tabId,
    title: typeof raw['title'] === 'string' ? raw['title'] : '',
    url: typeof raw['url'] === 'string' ? raw['url'] : '',
    active: raw['active'] === true,
    loading: raw['loading'] === true,
    assistanceStatus,
    lockedByAssistance
  };
}

function selectReusableTab(tabs, kind, { preferredTabId = null, guildId = null } = {}) {
  const usable = [];
  for (const raw of (isArr(tabs) ? tabs : [])) {
    const t = normalizeTabEntry(raw);
    if (!t || t.lockedByAssistance) continue;
    usable.push(t);
  }

  const matchesKind = (t) => {
    if (kind === 'index') return isAllowedTargetUrl(t.url, 'index');
    if (kind === 'discord') {
      if (!isAllowedTargetUrl(t.url, 'discord')) return false;
      if (guildId && !t.url.includes('/channels/' + guildId + '/')) return false;
      return true;
    }
    return isAllowedTargetUrl(t.url, 'any');
  };

  if (preferredTabId && isValidTabId(preferredTabId)) {
    const exact = usable.find(t => t.tabId === preferredTabId && matchesKind(t));
    if (exact) return exact;
  }

  const matched = usable.filter(matchesKind);
  if (matched.length === 0) return null;
  const activeHit = matched.find(t => t.active);
  return activeHit || matched[0];
}

function createLoomBridge({
  controller,
  activateWaitMs = DEFAULT_ACTIVATE_WAIT_MS,
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  if (typeof controller?.processToolCall !== 'function') {
    throw new TypeError('Initialized Loom controller with processToolCall required');
  }
  const safeActivateWait = isSafeInt(activateWaitMs) && activateWaitMs >= 0 && activateWaitMs <= 5000
    ? activateWaitMs
    : DEFAULT_ACTIVATE_WAIT_MS;

  let lockTail = Promise.resolve();
  let lastActiveTabId = null;

  function withSerialLock(fn) {
    const run = lockTail.then(() => fn(), () => fn());
    lockTail = run.then(() => undefined, () => undefined);
    return run;
  }

  async function listTabsUnlocked() {
    const out = await controller.processToolCall({
      command: 'list_tabs',
      appId: APP
    });
    const rawList = extractTabsFromOutput(out);
    if (!rawList) {
      return { ok: false, status: 'invalid_tab_list', tabs: [] };
    }
    const tabs = [];
    for (const raw of rawList) {
      const norm = normalizeTabEntry(raw);
      if (norm) {
        if (norm.active) lastActiveTabId = norm.tabId;
        tabs.push(norm);
      }
    }
    return { ok: true, status: 'ok', tabs };
  }

  async function listTabs() {
    return withSerialLock(() => listTabsUnlocked());
  }

  async function resolveTab(kind, options = {}) {
    return withSerialLock(async () => {
      const listed = await listTabsUnlocked();
      if (!listed.ok) return { ok: false, status: listed.status, tab: null };
      const chosen = selectReusableTab(listed.tabs, kind, options);
      if (!chosen) return { ok: false, status: 'no_reusable_tab', tab: null };
      return { ok: true, status: 'ok', tab: chosen };
    });
  }

  async function ensureActiveUnlocked(tabId, { force = false } = {}) {
    if (!isValidTabId(tabId)) return { ok: false, status: 'invalid_tab', activated: false };
    if (!force && lastActiveTabId === tabId) {
      return { ok: true, status: 'already_active', activated: false };
    }
    const out = await controller.processToolCall({
      command: 'target_activate',
      appId: APP,
      targetId: tabId
    });
    const resp = out?.details?.response;
    if (resp && resp.status && resp.status !== 'success') {
      return { ok: false, status: 'activate_failed', activated: false };
    }
    lastActiveTabId = tabId;
    if (safeActivateWait > 0) await sleep(safeActivateWait);
    return { ok: true, status: 'activated', activated: true };
  }

  async function executeIsolated(tabId, code, { activateIfNeeded = false } = {}) {
    if (!isValidTabId(tabId)) return { ok: false, status: 'invalid_tab' };
    if (typeof code !== 'string' || !code.trim()) return { ok: false, status: 'invalid_code' };

    return withSerialLock(async () => {
      let activated = false;
      if (activateIfNeeded) {
        const act = await ensureActiveUnlocked(tabId);
        if (!act.ok) return { ok: false, status: act.status, activated: false };
        activated = act.activated;
      }
      try {
        const output = await controller.processToolCall({
          command: 'execute_script',
          appId: APP,
          targetId: tabId,
          executionWorld: 'ISOLATED',
          code
        });
        const unwrapped = unwrap(output, tabId);
        if (!unwrapped.ok) return { ...unwrapped, activated };
        return { ok: true, status: 'ok', value: unwrapped.value, activated };
      } catch {
        return { ok: false, status: 'transport_unconfirmed', activated };
      }
    });
  }

  async function navigateInTab(tabId, targetUrl, { kind = 'any', activateIfNeeded = true } = {}) {
    if (!isValidTabId(tabId)) return { ok: false, status: 'invalid_tab' };
    if (!isAllowedTargetUrl(targetUrl, kind)) return { ok: false, status: 'disallowed_navigation_url' };
    const navCode = `location.assign(${JSON.stringify(targetUrl.trim())}); return { navigated: true };`;
    const res = await executeIsolated(tabId, navCode, { activateIfNeeded });
    if (!res.ok) return res;
    return { ok: true, status: 'navigated', tabId, targetUrl: targetUrl.trim(), activated: res.activated };
  }

  function createBrowserFetchAdapter({ tabId = null, activateIfNeeded = false } = {}) {
    return async ({ code }) => {
      let resolvedTab = tabId;
      if (!resolvedTab) {
        const found = await resolveTab('index');
        if (!found.ok) return { ok: false, status: found.status };
        resolvedTab = found.tab.tabId;
      }
      const res = await executeIsolated(resolvedTab, code, { activateIfNeeded });
      if (!res.ok) return { ok: false, status: res.status };
      return res.value;
    };
  }

  async function runCompositeProbe({ tab = null, code, activateIfNeeded = true } = {}) {
    let resolvedTab = tab;
    if (!resolvedTab) {
      const found = await resolveTab('discord');
      if (!found.ok) return { status: found.status, actions: 0 };
      resolvedTab = found.tab.tabId;
    }
    const res = await executeIsolated(resolvedTab, code, { activateIfNeeded });
    if (!res.ok) return { status: res.status, actions: 0 };
    return res.value;
  }

  async function runAcquireObserver({ tab = null, code, activateIfNeeded = true } = {}) {
    let resolvedTab = tab;
    if (!resolvedTab) {
      const found = await resolveTab('discord');
      if (!found.ok) return { ok: false, status: found.status };
      resolvedTab = found.tab.tabId;
    }
    const res = await executeIsolated(resolvedTab, code, { activateIfNeeded });
    if (!res.ok) return { ok: false, status: res.status };
    return res.value;
  }

  async function runBotAction({ tab = null, code, activateIfNeeded = true } = {}) {
    let resolvedTab = tab;
    if (!resolvedTab) {
      const found = await resolveTab('discord');
      if (!found.ok) return { ok: false, status: found.status };
      resolvedTab = found.tab.tabId;
    }
    const res = await executeIsolated(resolvedTab, code, { activateIfNeeded });
    if (!res.ok) return { ok: false, status: res.status };
    return res.value;
  }

  return Object.freeze({
    listTabs,
    resolveTab,
    executeIsolated,
    navigateInTab,
    createBrowserFetchAdapter,
    runCompositeProbe,
    runAcquireObserver,
    runBotAction,
    resetActiveCache() { lastActiveTabId = null; }
  });
}

module.exports = {
  DISCORD_ORIGIN,
  INDEX_ORIGIN,
  ALLOWED_GUILDS,
  isValidTabId,
  isAllowedTargetUrl,
  normalizeTabEntry,
  selectReusableTab,
  createLoomBridge
};