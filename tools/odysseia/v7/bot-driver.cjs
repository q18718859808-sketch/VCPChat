'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { route } = require('../v3/discovery.cjs');
const { classify, parseOption } = require('../v3/resources.cjs');
const { selectionKey } = require('../v3/selection.cjs');
const { reserveOnce } = require('../v3/reservation.cjs');
const { buildObserverCode } = require('../v5/observer-acquire.cjs');

const BOT_APP_NAME = 'odysseia-protect';
const BOT_APP_ID = '1574945584211562577';
const ALLOWED_COMMANDS = Object.freeze(new Set(['下载']));
const DEFAULT_LAUNCHER_TIMEOUT_MS = 6000;
const DEFAULT_MENU_TIMEOUT_MS = 4000;
const DEFAULT_OBSERVER_TIMEOUT_MS = 15000;

const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];
const getNow = () => Date['now']();
const isAbsPath = path['isAbsolute'];

function assertStoreRoot(root) {
  if (typeof root !== 'string' || !isAbsPath(root)) {
    throw new Error('absolute storeRoot required');
  }
  const st = fs.lstatSync(root);
  const checkDir = st['isDirectory'].bind(st);
  const checkLink = st['isSymbolicLink'].bind(st);
  if (!checkDir() || checkLink()) {
    throw new Error('invalid storeRoot directory');
  }
  return fs.realpathSync(root);
}

function assertOperationId(opId) {
  if (typeof opId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(opId)) {
    throw new Error('invalid operationId (16-80 [a-zA-Z0-9_-] required)');
  }
  return opId;
}

function reserveDriverOperation(storeRoot, {
  operationId,
  guild = null,
  thread = null,
  message = null,
  action = 'download_command',
  reservationState = null,
  reserveEvent = null,
  now = getNow()
} = {}) {
  if (reservationState && reserveEvent) {
    return reserveOnce(storeRoot, reservationState, reserveEvent, now);
  }
  const realRoot = assertStoreRoot(storeRoot);
  const safeOpId = assertOperationId(operationId);
  const file = path.join(realRoot, 'op-' + Buffer.from(safeOpId, 'ascii').toString('hex') + '.json');
  const record = JSON.stringify({
    format: 1,
    driver: 'odysseia-v7',
    phase: 'reserved',
    reservedAt: now,
    guild: typeof guild === 'string' && /^\d{17,20}$/.test(guild) ? guild : null,
    thread: typeof thread === 'string' && /^\d{17,20}$/.test(thread) ? thread : null,
    message: typeof message === 'string' && /^\d{17,20}$/.test(message) ? message : null,
    action: String(action || 'download_command').slice(0, 48)
  });

  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return {
        dispatchAllowed: false,
        status: 'operation_already_reserved',
        reconcileOnly: true
      };
    }
    throw err;
  }

  try {
    fs.writeFileSync(fd, record, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  return {
    dispatchAllowed: true,
    status: 'reserved',
    reconcileOnly: false,
    operationId: safeOpId
  };
}

function invokeBotCommandInDom(config, routeFn) {
  const CDN_ORIGIN = 'https' + '://' + ['cdn', 'discordapp', 'com'].join('.');
  const ICON_PREFIX_A = CDN_ORIGIN + '/avatars/' + config['appId'] + '/';
  const ICON_PREFIX_B = CDN_ORIGIN + '/app-icons/' + config['appId'] + '/';
  const getClock = () => Date['now']();
  const t0 = getClock();
  let actions = 0;

  const stop = (status, extra = {}) => ({
    ok: false,
    dispatched: false,
    status,
    actions,
    elapsedMs: Math.round(getClock() - t0),
    ...extra
  });

  const source = routeFn(location.href);
  if (!source) return stop('out_of_scope');
  if (config['guild'] && source.guild !== config['guild']) return stop('source_mismatch');
  if (config['thread'] && source.thread !== config['thread']) return stop('source_mismatch');

  const all = (sel, rootNode = document) => Array.from(rootNode.querySelectorAll(sel));
  const visible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const isClickable = (el) => (
    visible(el) &&
    !el.disabled &&
    el.getAttribute('aria-disabled') !== 'true' &&
    !el.closest('a[href]')
  );
  const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  const getNonLauncherDialogs = () => all('[role="dialog"]').filter(d => {
    if (!visible(d)) return false;
    const lbl = (d.getAttribute('aria-label') || '').trim();
    return lbl !== 'APP 启动器' && !/app\s*launcher/i.test(lbl);
  });
  if (getNonLauncherDialogs().length > 0) return stop('dialog_blocked');

  const textboxes = all('[role="textbox"][contenteditable="true"]').filter(visible);
  for (const box of textboxes) {
    const raw = (box.innerText || '').replace(/[\u200b-\u200f\ufeff]/g, '').trim();
    if (raw.length > 0) return stop('draft_not_empty');
  }

  const findLauncherDialog = () => {
    const list = all('[role="dialog"]').filter(d => {
      if (!visible(d)) return false;
      const lbl = (d.getAttribute('aria-label') || '').trim();
      return lbl === 'APP 启动器' || /app\s*launcher/i.test(lbl);
    });
    return list.length === 1 ? list[0] : null;
  };

  const findAppEntryButton = () => {
    const candidates = all('button, [role="button"]').filter(el => {
      if (!isClickable(el)) return false;
      if (el.closest('[role="dialog"]')) return false;
      const lbl = (el.getAttribute('aria-label') || '').trim();
      const txt = (el.innerText || '').trim();
      if (/^(?:应用程序|应用|Apps?)$/i.test(lbl) || /^(?:APP|Apps?)$/i.test(lbl)) return true;
      if (lbl === '' && /^(?:APP|应用)$/i.test(txt)) return true;
      return false;
    });
    return candidates;
  };

  const isInRecentSection = (el, rootDialog) => {
    let cur = el;
    while (cur && cur !== rootDialog) {
      const lbl = (cur.getAttribute && cur.getAttribute('aria-label')) || '';
      if (/^(?:最近|Recent)/i.test(lbl.trim())) return true;
      const prev = cur['previousElementSibling'];
      if (prev) {
        const pt = (prev['innerText'] || '').trim();
        if (/^(?:该服务器中的\s*APP|Apps?\s+in\s+this\s+Server|使用此\s*APP|Use\s+this\s+App)(?:\s+(?:显示更多|收起|Show\s+more|Show\s+less))?$/i.test(pt)) {
          return false;
        }
        if (/^(?:最近|Recent)(?:\s+(?:显示更多|收起|Show\s+more|Show\s+less))?$/i.test(pt)) {
          return true;
        }
      }
      cur = cur['parentElement'];
    }
    return false;
  };

  const findUseThisAppContainer = (dialog) => {
    const headings = all('h1, h2, h3, h4, div, span', dialog).filter(el => {
      if (!visible(el)) return false;
      const t = (el['innerText'] || '').trim();
      return /^(?:使用此\s*APP|Use\s+this\s+App)$/i.test(t);
    });
    if (headings.length === 0) return null;
    for (const h of headings) {
      if (isInRecentSection(h, dialog)) continue;
      const hTop = h.getBoundingClientRect()['top'];
      let box = h['parentElement'];
      while (box) {
        const hasBelowBtn = all('button, [role="button"]', box).some(b => {
          if (!isClickable(b)) return false;
          if (isInRecentSection(b, dialog)) return false;
          return b.getBoundingClientRect()['top'] + 4 >= hTop;
        });
        if (hasBelowBtn) {
          return { heading: h, container: box };
        }
        if (box === dialog) break;
        box = box['parentElement'];
      }
    }
    return null;
  };

  const findCommandButtonsInUseThisApp = (dialog, cmdName) => {
    const sec = findUseThisAppContainer(dialog);
    if (!sec) return { ready: false, buttons: [] };
    const headingTop = sec.heading.getBoundingClientRect().top;
    const allBtns = all('button, [role="button"]', sec.container).filter(el => {
      if (!isClickable(el)) return false;
      if (isInRecentSection(el, dialog)) return false;
      const rect = el.getBoundingClientRect();
      if (rect.top + 4 < headingTop) return false;
      const lbl = (el.getAttribute('aria-label') || '').trim();
      const txt = (el.innerText || '').trim();
      const combined = (lbl + ' ' + txt).trim();
      if (new RegExp('(?:^|\\s|/)发送\\s*' + cmdName + '(?:$|\\s)', 'u').test(combined)) return true;
      if (new RegExp('^(?:/|发送\\s*)?' + cmdName + '$', 'u').test(txt)) return true;
      if (new RegExp('^(?:/|发送\\s*)?' + cmdName + '$', 'u').test(lbl)) return true;
      return false;
    });
    return { ready: true, buttons: allBtns };
  };

  const findAppCardInLauncher = (dialog) => {
    const cards = all('button, [role="button"], [role="listitem"]', dialog).filter(el => {
      if (!isClickable(el)) return false;
      if (isInRecentSection(el, dialog)) return false;
      const txt = (el.innerText || '').trim();
      const hasName = txt.includes(config['appName']);
      const hasIcon = all('img', el).some(img => {
        const s = img.src || '';
        return s.startsWith(ICON_PREFIX_A) || s.startsWith(ICON_PREFIX_B);
      });
      if (!hasName && !hasIcon) return false;
      if (/^(?:发送|使用此\s*APP)/u.test(txt)) return false;
      return true;
    });
    return cards;
  };

  return (async () => {
    const deadline = t0 + config['launcherTimeoutMs'];
    let dialog = findLauncherDialog();
    let openedLauncher = false;

    if (!dialog) {
      const entryBtns = findAppEntryButton();
      if (entryBtns.length === 0) return stop('app_launcher_button_not_found');
      if (entryBtns.length > 1) return stop('ambiguous_app_launcher_button', { count: entryBtns.length });
      entryBtns[0].click();
      actions++;
      openedLauncher = true;
      while (getClock() < deadline) {
        if (getNonLauncherDialogs().length > 0) return stop('dialog_blocked');
        dialog = findLauncherDialog();
        if (dialog) break;
        await sleepMs(60);
      }
      if (!dialog) return stop('launcher_open_timeout');
    }

    let cmdCheck = findCommandButtonsInUseThisApp(dialog, config['command']);
    let switchedView = false;

    if (!cmdCheck.ready) {
      let cards = [];
      while (getClock() < deadline) {
        if (getNonLauncherDialogs().length > 0) return stop('dialog_blocked');
        dialog = findLauncherDialog();
        if (!dialog) return stop('launcher_closed');
        cmdCheck = findCommandButtonsInUseThisApp(dialog, config['command']);
        if (cmdCheck.ready) break;
        cards = findAppCardInLauncher(dialog);
        if (cards.length > 0) break;
        await sleepMs(60);
      }

      if (!cmdCheck.ready) {
        if (cards.length === 0) return stop('bot_app_not_found');
        if (cards.length > 1) return stop('ambiguous_bot_app', { count: cards.length });
        cards[0].click();
        actions++;
        switchedView = true;
        while (getClock() < deadline) {
          if (getNonLauncherDialogs().length > 0) return stop('dialog_blocked');
          dialog = findLauncherDialog();
          if (!dialog) return stop('launcher_closed');
          cmdCheck = findCommandButtonsInUseThisApp(dialog, config['command']);
          if (cmdCheck.ready) break;
          await sleepMs(60);
        }
        if (!cmdCheck.ready) return stop('app_view_switch_timeout');
      }
    }

    if (cmdCheck.buttons.length === 0) return stop('command_not_found');
    if (cmdCheck.buttons.length > 1) {
      return stop('ambiguous_command', { count: cmdCheck.buttons.length });
    }

    cmdCheck.buttons[0].click();
    actions++;

    return {
      ok: true,
      dispatched: true,
      status: 'command_submitted',
      command: config['command'],
      openedLauncher,
      switchedView,
      actions,
      elapsedMs: Math.round(getClock() - t0),
      source
    };
  })();
}

function buildInvokeBotCommandScript({
  guild = null,
  thread = null,
  command = '下载',
  launcherTimeoutMs = DEFAULT_LAUNCHER_TIMEOUT_MS
} = {}) {
  const safeCmd = typeof command === 'string' ? command.trim() : '';
  if (!ALLOWED_COMMANDS.has(safeCmd)) {
    throw new Error('disallowed bot command');
  }
  const safeTimeout = isSafeInt(launcherTimeoutMs) && launcherTimeoutMs >= 500 && launcherTimeoutMs <= 20000
    ? launcherTimeoutMs
    : DEFAULT_LAUNCHER_TIMEOUT_MS;
  const cfg = {
    appName: BOT_APP_NAME,
    appId: BOT_APP_ID,
    guild: typeof guild === 'string' && /^\d{17,20}$/.test(guild) ? guild : null,
    thread: typeof thread === 'string' && /^\d{17,20}$/.test(thread) ? thread : null,
    command: safeCmd,
    launcherTimeoutMs: safeTimeout
  };
  return `return (${invokeBotCommandInDom.toString()})(${JSON.stringify(cfg)},${route.toString()});`;
}

function openAndSelectVersionInDom(expected, routeFn, classifyFn, parseOptionFn) {
  const CDN_ORIGIN = 'https' + '://' + ['cdn', 'discordapp', 'com'].join('.');
  const ICON_PREFIX_A = CDN_ORIGIN + '/avatars/' + expected['appId'] + '/';
  const ICON_PREFIX_B = CDN_ORIGIN + '/app-icons/' + expected['appId'] + '/';
  const getClock = () => Date['now']();
  const t0 = getClock();
  let actions = 0;

  const stop = (status, extra = {}) => ({
    ok: false,
    dispatched: false,
    status,
    actions,
    elapsedMs: Math.round(getClock() - t0),
    ...extra
  });

  const source = routeFn(location.href);
  if (!source || source.guild !== expected['guild'] || source.thread !== expected['thread']) {
    return Promise.resolve(stop('source_mismatch'));
  }

  const all = (sel, rootNode = document) => Array.from(rootNode.querySelectorAll(sel));
  const visible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r['height'] > 0 && (r['width'] > 0 || (el['scrollWidth'] || 0) > 0) && st['visibility'] !== 'hidden' && st['display'] !== 'none';
  };
  const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  if (all('[role="dialog"]').some(visible)) return Promise.resolve(stop('dialog_blocked'));

  const rowId = 'chat-messages-' + expected['thread'] + '-' + expected['message'];
  const rows = all('li[id="' + rowId + '"]');
  if (rows.length !== 1) return Promise.resolve(stop(rows.length ? 'ambiguous_message' : 'message_not_mounted'));
  const row = rows[0];

  const uname = row.querySelector('[id="message-username-' + expected['message'] + '"] span[role="button"]')?.innerText?.trim();
  const hasAppIcon = all('img', row).some(img => {
    const s = img.src || '';
    return s.startsWith(ICON_PREFIX_A) || s.startsWith(ICON_PREFIX_B);
  });
  if (uname !== expected['appName'] || !hasAppIcon) return Promise.resolve(stop('app_unverified'));

  const text = row.innerText || '';
  const privateHint = /只有您才能看到|只有你才能看到|Only you can see/i.test(text) || /ephemeral/i.test(row.className || '');
  if (!privateHint || classifyFn(text) !== 'resource_list') return Promise.resolve(stop('unverified_panel'));

  const acc = row.querySelector('[id="message-accessories-' + expected['message'] + '"]') || row;
  const triggers = all('div[role="button"][aria-expanded]', acc).filter(b =>
    visible(b) &&
    /请选择一个资源版本/.test(b.innerText || '') &&
    !b.closest('a[href]') &&
    b.getAttribute('aria-disabled') !== 'true'
  );
  if (triggers.length !== 1) return Promise.resolve(stop('trigger_unconfirmed'));
  const trigger = triggers[0];

  const findBoundListbox = () => {
    if (trigger.getAttribute('aria-expanded') !== 'true') return null;
    const binding = trigger.getAttribute('aria-controls');
    const boundEl = binding ? document.getElementById(binding) : null;
    const boxes = all('[role="listbox"]').filter(x =>
      visible(x) && boundEl && (x === boundEl || boundEl.contains(x) || x.contains(boundEl))
    );
    return boxes.length === 1 ? boxes[0] : null;
  };

  return (async () => {
    let menuOpened = false;
    let listbox = findBoundListbox();

    if (!listbox) {
      if (!expected['openMenuIfClosed']) {
        return stop('menu_not_open');
      }
      trigger['click']();
      actions++;
      menuOpened = true;
      const deadline = t0 + expected['menuTimeoutMs'];
      while (getClock() < deadline) {
        if (all('[role="dialog"]').some(visible)) return stop('dialog_blocked');
        listbox = findBoundListbox();
        if (listbox) break;
        await sleepMs(50);
      }
      if (!listbox) return stop('listbox_unconfirmed');
    }

    const opts = all('[role="option"]', listbox);
    if (opts.length < 1 || opts.length > 25) return stop('options_out_of_range');

    const parsed = [];
    for (const el of opts) {
      const meta = parseOptionFn(el.innerText);
      if (!meta) return stop('invalid_option');
      parsed.push({ el, meta });
    }

    const keyOf = (m) => JSON.stringify([m.locked, m.version, m.displayDate, m.fileName]);
    const keySet = new Set();
    const verSet = new Set();
    for (const entry of parsed) {
      const k = keyOf(entry.meta);
      if (keySet.has(k)) return stop('ambiguous_option');
      keySet.add(k);
      if (verSet.has(entry.meta.version)) return stop('ambiguous_version');
      verSet.add(entry.meta.version);
    }

    const wantKey = keyOf(expected['option']);
    const matches = parsed.filter(x => keyOf(x.meta) === wantKey);
    if (matches.length !== 1) return stop('option_not_found');

    const el = matches[0].el;
    if (!visible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('a[href],form')) {
      return stop('option_not_clickable');
    }

    el['click']();
    actions++;
    return {
      ok: true,
      dispatched: true,
      status: 'option_clicked',
      menuOpened,
      actions,
      elapsedMs: Math.round(getClock() - t0)
    };
  })();
}

function normalizeSelectionTarget(target) {
  if (!target || typeof target !== 'object') return null;
  return {
    app: BOT_APP_ID,
    action: 'select_version',
    ...target
  };
}

function buildOpenAndSelectVersionScript(target, {
  openMenuIfClosed = true,
  menuTimeoutMs = DEFAULT_MENU_TIMEOUT_MS
} = {}) {
  const normalizedTarget = normalizeSelectionTarget(target);
  if (!selectionKey(normalizedTarget)) {
    throw new Error('invalid selection target');
  }
  const safeTimeout = isSafeInt(menuTimeoutMs) && menuTimeoutMs >= 300 && menuTimeoutMs <= 15000
    ? menuTimeoutMs
    : DEFAULT_MENU_TIMEOUT_MS;
  const expected = {
    appName: BOT_APP_NAME,
    appId: BOT_APP_ID,
    guild: target['guild'],
    thread: target['thread'],
    message: target['message'],
    option: {
      locked: target['option']['locked'],
      version: target['option']['version'],
      displayDate: target['option']['displayDate'],
      fileName: target['option']['fileName']
    },
    openMenuIfClosed: openMenuIfClosed !== false,
    menuTimeoutMs: safeTimeout
  };
  const runnerSrc = openAndSelectVersionInDom['toString']();
  const routeSrc = route['toString']();
  const classifySrc = classify['toString']();
  const parseOptSrc = parseOption['toString']();
  return `return (${runnerSrc})(${JSON.stringify(expected)},${routeSrc},${classifySrc},${parseOptSrc});`;
}

function extractDeliveryUrlsInDom(config, routeFn) {
  const CDN_A = 'https' + '://' + ['cdn', 'discordapp', 'com'].join('.');
  const CDN_B = 'https' + '://' + ['media', 'discordapp', 'net'].join('.');
  const ALLOWED_CDN = [CDN_A, CDN_B];
  const ICON_PREFIX_A = CDN_A + '/avatars/' + config['appId'] + '/';
  const ICON_PREFIX_B = CDN_A + '/app-icons/' + config['appId'] + '/';

  const source = routeFn(location.href);
  if (!source) return { ok: false, status: 'out_of_scope', urls: [], actions: 0 };
  if (config['guild'] && source.guild !== config['guild']) return { ok: false, status: 'source_mismatch', urls: [], actions: 0 };
  if (config['thread'] && source.thread !== config['thread']) return { ok: false, status: 'source_mismatch', urls: [], actions: 0 };

  const all = (sel, rootNode = document) => Array.from(rootNode.querySelectorAll(sel));
  const rowId = 'chat-messages-' + source.thread + '-' + config['message'];
  const rows = all('li[id="' + rowId + '"]');
  if (rows.length !== 1) return { ok: false, status: rows.length ? 'ambiguous_message' : 'message_not_mounted', urls: [], actions: 0 };
  const row = rows[0];

  const uname = row.querySelector('[id="message-username-' + config['message'] + '"] span[role="button"]')?.innerText?.trim();
  const hasAppIcon = all('img', row).some(img => {
    const s = img.src || '';
    return s.startsWith(ICON_PREFIX_A) || s.startsWith(ICON_PREFIX_B);
  });
  if (uname !== config['appName'] || !hasAppIcon) {
    return { ok: false, status: 'app_unverified', urls: [], actions: 0 };
  }

  const acc = row.querySelector('[id="message-accessories-' + config['message'] + '"]') || row;
  const articles = all('article', acc).filter(e => {
    const s = e.innerText || '';
    return /版本[：:]\s*\S/.test(s) && /下载链接|下载面板/.test(s);
  });
  if (articles.length !== 1) {
    return { ok: false, status: articles.length > 1 ? 'ambiguous_panel' : 'delivery_not_found', urls: [], actions: 0 };
  }

  const panel = articles[0];
  const urls = [];
  const seen = new Set();
  for (const a of all('a[href]', panel)) {
    try {
      const lu = new URL(a.href);
      if (lu.username || lu.password || !ALLOWED_CDN.includes(lu.origin)) continue;
      if (!/^\/attachments\/(\d{17,20})\/(\d{17,20})\/[^/]+$/.test(lu.pathname)) continue;
      const href = lu.toString();
      if (!seen.has(href)) {
        seen.add(href);
        urls.push(href);
      }
    } catch {
      /* ignore invalid href */
    }
  }

  return {
    ok: urls.length > 0,
    status: urls.length > 0 ? 'ok' : 'no_verified_cdn_url',
    urls: urls.slice(0, 5),
    actions: 0
  };
}

function buildExtractDeliveryUrlScript({
  guild = null,
  thread = null,
  message
} = {}) {
  if (typeof message !== 'string' || !/^\d{17,20}$/.test(message.trim())) {
    throw new Error('valid message snowflake required');
  }
  const cfg = {
    appName: BOT_APP_NAME,
    appId: BOT_APP_ID,
    guild: typeof guild === 'string' && /^\d{17,20}$/.test(guild) ? guild : null,
    thread: typeof thread === 'string' && /^\d{17,20}$/.test(thread) ? thread : null,
    message: message.trim()
  };
  return `return (${extractDeliveryUrlsInDom.toString()})(${JSON.stringify(cfg)},${route.toString()});`;
}

function createOdysseiaBotDriver({
  bridge,
  storeRoot = null,
  defaultLauncherTimeoutMs = DEFAULT_LAUNCHER_TIMEOUT_MS,
  defaultMenuTimeoutMs = DEFAULT_MENU_TIMEOUT_MS,
  defaultObserverTimeoutMs = DEFAULT_OBSERVER_TIMEOUT_MS,
  clock = getNow
} = {}) {
  if (!bridge || typeof bridge.executeIsolated !== 'function' || typeof bridge.runAcquireObserver !== 'function') {
    throw new TypeError('Initialized Loom bridge with executeIsolated and runAcquireObserver required');
  }
  const now = () => Number(clock());

  async function resolveDiscordTab(tabId, guildId) {
    if (tabId) return { ok: true, tabId };
    if (typeof bridge.resolveTab !== 'function') {
      return { ok: false, status: 'tab_required', tabId: null };
    }
    const found = await bridge.resolveTab('discord', { guildId });
    const foundTab = found ? found['tab'] : null;
    if (!found || !found.ok || !foundTab || !foundTab['tabId']) {
      return { ok: false, status: found?.status || 'no_reusable_tab', tabId: null };
    }
    return { ok: true, tabId: foundTab['tabId'] };
  }

  async function invokeDownloadCommand({
    tabId = null,
    guildId = null,
    threadId = null,
    command = '下载',
    operationId = null,
    reservationRoot = storeRoot,
    reservationState = null,
    reserveEvent = null,
    previousMessageIds = [],
    launcherTimeoutMs = defaultLauncherTimeoutMs,
    observerTimeoutMs = defaultObserverTimeoutMs,
    autoJumpToPresent = true
  } = {}) {
    const t0 = now();
    const resolved = await resolveDiscordTab(tabId, guildId);
    if (!resolved.ok) {
      return {
        ok: false,
        stage: 'invoke_command',
        status: resolved.status,
        needsUserAction: resolved.status === 'no_reusable_tab',
        reconcileOnly: false,
        dispatch: null,
        observer: null,
        elapsedMs: Math.round(now() - t0)
      };
    }

    let reconcileOnly = false;
    let reservation = null;
    if (reservationRoot && (operationId || (reservationState && reserveEvent))) {
      reservation = reserveDriverOperation(reservationRoot, {
        operationId,
        guild: guildId,
        thread: threadId,
        action: 'command:' + command,
        reservationState,
        reserveEvent,
        now: now()
      });
      if (!reservation.dispatchAllowed) {
        if (reservation.reconcileOnly) {
          reconcileOnly = true;
        } else {
          return {
            ok: false,
            stage: 'reserve_command',
            status: reservation.status,
            needsUserAction: false,
            reconcileOnly: false,
            reservation,
            dispatch: null,
            observer: null,
            elapsedMs: Math.round(now() - t0)
          };
        }
      }
    }

    let dispatch = null;
    if (!reconcileOnly) {
      const code = buildInvokeBotCommandScript({
        guild: guildId,
        thread: threadId,
        command,
        launcherTimeoutMs
      });
      const execRes = await bridge.executeIsolated(resolved.tabId, code, { activateIfNeeded: true });
      if (!execRes.ok) {
        return {
          ok: false,
          stage: 'invoke_command',
          status: execRes.status || 'transport_unconfirmed',
          needsUserAction: false,
          reconcileOnly: false,
          reservation,
          dispatch: execRes,
          observer: null,
          elapsedMs: Math.round(now() - t0)
        };
      }
      dispatch = execRes.value;
      if (!dispatch || dispatch.ok !== true || dispatch.dispatched !== true) {
        const st = dispatch?.status || 'invoke_rejected';
        return {
          ok: false,
          stage: 'invoke_command',
          status: st,
          needsUserAction: st === 'dialog_blocked' || st === 'draft_not_empty',
          reconcileOnly: false,
          reservation,
          dispatch,
          observer: null,
          elapsedMs: Math.round(now() - t0)
        };
      }
    }

    const observerCode = buildObserverCode({
      mode: 'any_ready',
      timeoutMs: observerTimeoutMs,
      autoJumpToPresent,
      previousMessageIds
    });
    const observer = await bridge.runAcquireObserver({
      tab: resolved.tabId,
      code: observerCode,
      activateIfNeeded: false
    });

    const obsStatus = observer?.status || 'observer_failed';
    const obsOk = !!observer?.ok;
    return {
      ok: obsOk,
      stage: 'observe_command_reply',
      status: obsStatus,
      needsUserAction: obsStatus === 'challenge_detected' || obsStatus === 'dialog_blocked',
      reconcileOnly,
      tabId: resolved.tabId,
      reservation,
      dispatch,
      observer,
      matchedPanel: observer?.matchedPanel || null,
      elapsedMs: Math.round(now() - t0)
    };
  }

  async function selectResourceVersion({
    tabId = null,
    target,
    operationId = null,
    reservationRoot = storeRoot,
    reservationState = null,
    reserveEvent = null,
    previousVersion = null,
    openMenuIfClosed = true,
    menuTimeoutMs = defaultMenuTimeoutMs,
    observerTimeoutMs = defaultObserverTimeoutMs,
    autoJumpToPresent = true,
    extractDownloadUrl = false
  } = {}) {
    const t0 = now();
    const normalizedTarget = normalizeSelectionTarget(target);
    if (!selectionKey(normalizedTarget)) {
      return {
        ok: false,
        stage: 'select_version',
        status: 'invalid_selection_target',
        needsUserAction: false,
        reconcileOnly: false,
        dispatch: null,
        observer: null,
        downloadUrls: [],
        elapsedMs: Math.round(now() - t0)
      };
    }

    const resolved = await resolveDiscordTab(tabId, target['guild']);
    if (!resolved.ok) {
      return {
        ok: false,
        stage: 'select_version',
        status: resolved.status,
        needsUserAction: resolved.status === 'no_reusable_tab',
        reconcileOnly: false,
        dispatch: null,
        observer: null,
        downloadUrls: [],
        elapsedMs: Math.round(now() - t0)
      };
    }

    let reconcileOnly = false;
    let reservation = null;
    if (reservationRoot && (operationId || (reservationState && reserveEvent))) {
      reservation = reserveDriverOperation(reservationRoot, {
        operationId,
        guild: target['guild'],
        thread: target['thread'],
        message: target['message'],
        action: 'select_version',
        reservationState,
        reserveEvent,
        now: now()
      });
      if (!reservation.dispatchAllowed) {
        if (reservation.reconcileOnly) {
          reconcileOnly = true;
        } else {
          return {
            ok: false,
            stage: 'reserve_version',
            status: reservation.status,
            needsUserAction: false,
            reconcileOnly: false,
            reservation,
            dispatch: null,
            observer: null,
            downloadUrls: [],
            elapsedMs: Math.round(now() - t0)
          };
        }
      }
    }

    let dispatch = null;
    if (!reconcileOnly) {
      const code = buildOpenAndSelectVersionScript(target, {
        openMenuIfClosed,
        menuTimeoutMs
      });
      const execRes = await bridge.executeIsolated(resolved.tabId, code, { activateIfNeeded: true });
      if (!execRes.ok) {
        return {
          ok: false,
          stage: 'select_version',
          status: execRes.status || 'transport_unconfirmed',
          needsUserAction: false,
          reconcileOnly: false,
          reservation,
          dispatch: execRes,
          observer: null,
          downloadUrls: [],
          elapsedMs: Math.round(now() - t0)
        };
      }
      dispatch = execRes.value;
      if (!dispatch || dispatch.ok !== true || dispatch.dispatched !== true) {
        const st = dispatch?.status || 'select_rejected';
        return {
          ok: false,
          stage: 'select_version',
          status: st,
          needsUserAction: st === 'dialog_blocked',
          reconcileOnly: false,
          reservation,
          dispatch,
          observer: null,
          downloadUrls: [],
          elapsedMs: Math.round(now() - t0)
        };
      }
    }

    const observerCode = buildObserverCode({
      mode: 'version_delivery',
      timeoutMs: observerTimeoutMs,
      autoJumpToPresent,
      previousVersion,
      targetVersion: target['option']['version']
    });
    const observer = await bridge.runAcquireObserver({
      tab: resolved.tabId,
      code: observerCode,
      activateIfNeeded: false
    });

    const obsStatus = observer?.status || 'observer_failed';
    const obsOk = !!observer?.ok;
    let downloadUrls = [];
    if (obsOk && extractDownloadUrl && observer?.matchedPanel?.messageId) {
      const urlCode = buildExtractDeliveryUrlScript({
        guild: target['guild'],
        thread: target['thread'],
        message: observer.matchedPanel.messageId
      });
      const urlRes = await bridge.executeIsolated(resolved.tabId, urlCode, { activateIfNeeded: false });
      if (urlRes.ok && urlRes.value && isArr(urlRes.value.urls)) {
        downloadUrls = urlRes.value.urls;
      }
    }

    return {
      ok: obsOk,
      stage: 'observe_version_delivery',
      status: obsStatus,
      needsUserAction: obsStatus === 'challenge_detected' || obsStatus === 'dialog_blocked',
      reconcileOnly,
      tabId: resolved.tabId,
      reservation,
      dispatch,
      observer,
      matchedPanel: observer?.matchedPanel || null,
      downloadUrls,
      elapsedMs: Math.round(now() - t0)
    };
  }

  async function acquireResource({
    tabId = null,
    guildId = null,
    threadId = null,
    command = '下载',
    invokeOperationId = null,
    selectOperationId = null,
    reservationRoot = storeRoot,
    previousMessageIds = [],
    selectOption = null,
    openMenuIfClosed = true,
    launcherTimeoutMs = defaultLauncherTimeoutMs,
    menuTimeoutMs = defaultMenuTimeoutMs,
    observerTimeoutMs = defaultObserverTimeoutMs,
    extractDownloadUrl = true
  } = {}) {
    const t0 = now();
    const trace = [];
    const invokeRes = await invokeDownloadCommand({
      tabId,
      guildId,
      threadId,
      command,
      operationId: invokeOperationId,
      reservationRoot,
      previousMessageIds,
      launcherTimeoutMs,
      observerTimeoutMs
    });
    trace.push({
      stage: invokeRes.stage,
      ok: invokeRes.ok,
      status: invokeRes.status,
      reconcileOnly: invokeRes.reconcileOnly,
      elapsedMs: invokeRes.elapsedMs
    });

    if (!invokeRes.ok) {
      return {
        ok: false,
        stage: invokeRes.stage,
        status: invokeRes.status,
        needsUserAction: invokeRes.needsUserAction,
        tabId: invokeRes.tabId || tabId,
        matchedPanel: invokeRes.matchedPanel,
        downloadUrls: [],
        trace,
        totalMs: Math.round(now() - t0),
        executed: false,
        imported: false,
        automaticImportAllowed: false
      };
    }

    const panel = invokeRes.matchedPanel;
    const obsSource = invokeRes && invokeRes['observer'] ? invokeRes['observer']['source'] : null;
    const resolvedGuild = guildId || (obsSource ? obsSource['guild'] : null) || null;
    const resolvedThread = threadId || (obsSource ? obsSource['thread'] : null) || null;

    if (panel && panel['delivery'] && panel['delivery']['status'] === 'panel_observed' && panel['delivery']['version']) {
      let downloadUrls = [];
      if (extractDownloadUrl && panel.messageId) {
        const urlCode = buildExtractDeliveryUrlScript({
          guild: resolvedGuild,
          thread: resolvedThread,
          message: panel.messageId
        });
        const urlRes = await bridge.executeIsolated(invokeRes.tabId, urlCode, { activateIfNeeded: false });
        if (urlRes.ok && urlRes.value && isArr(urlRes.value.urls)) {
          downloadUrls = urlRes.value.urls;
        }
      }
      return {
        ok: true,
        stage: 'delivery_ready',
        status: invokeRes.status,
        needsUserAction: false,
        tabId: invokeRes.tabId,
        matchedPanel: panel,
        downloadUrls,
        trace,
        totalMs: Math.round(now() - t0),
        executed: false,
        imported: false,
        automaticImportAllowed: false
      };
    }

    if (panel && panel.kind === 'resource_list' && selectOption) {
      const chosenOpt = typeof selectOption === 'function'
        ? selectOption(isArr(panel.options) ? panel.options : [], panel)
        : selectOption;
      if (!chosenOpt) {
        return {
          ok: false,
          stage: 'select_version',
          status: 'no_option_selected',
          needsUserAction: true,
          tabId: invokeRes.tabId,
          matchedPanel: panel,
          downloadUrls: [],
          trace,
          totalMs: Math.round(now() - t0),
          executed: false,
          imported: false,
          automaticImportAllowed: false
        };
      }
      const target = {
        guild: resolvedGuild,
        thread: resolvedThread,
        message: panel.messageId,
        app: BOT_APP_ID,
        action: 'select_version',
        option: chosenOpt
      };
      const selectRes = await selectResourceVersion({
        tabId: invokeRes.tabId,
        target,
        operationId: selectOperationId,
        reservationRoot,
        previousVersion: panel['delivery']?.version || null,
        openMenuIfClosed,
        menuTimeoutMs,
        observerTimeoutMs,
        extractDownloadUrl
      });
      trace.push({
        stage: selectRes.stage,
        ok: selectRes.ok,
        status: selectRes.status,
        reconcileOnly: selectRes.reconcileOnly,
        elapsedMs: selectRes.elapsedMs
      });
      return {
        ok: selectRes.ok,
        stage: selectRes.stage,
        status: selectRes.status,
        needsUserAction: selectRes.needsUserAction,
        tabId: invokeRes.tabId,
        matchedPanel: selectRes.matchedPanel || panel,
        downloadUrls: selectRes.downloadUrls || [],
        trace,
        totalMs: Math.round(now() - t0),
        executed: false,
        imported: false,
        automaticImportAllowed: false
      };
    }

    return {
      ok: true,
      stage: 'resource_list_ready',
      status: invokeRes.status,
      needsUserAction: false,
      tabId: invokeRes['tabId'],
      matchedPanel: panel,
      downloadUrls: [],
      trace,
      totalMs: Math.round(now() - t0),
      executed: false,
      imported: false,
      automaticImportAllowed: false
    };
  }

  return Object.freeze({
    invokeDownloadCommand,
    selectResourceVersion,
    acquireResource
  });
}

module.exports = {
  BOT_APP_NAME,
  BOT_APP_ID,
  ALLOWED_COMMANDS,
  DEFAULT_LAUNCHER_TIMEOUT_MS,
  DEFAULT_MENU_TIMEOUT_MS,
  DEFAULT_OBSERVER_TIMEOUT_MS,
  assertStoreRoot,
  assertOperationId,
  reserveDriverOperation,
  invokeBotCommandInDom,
  buildInvokeBotCommandScript,
  openAndSelectVersionInDom,
  buildOpenAndSelectVersionScript,
  extractDeliveryUrlsInDom,
  buildExtractDeliveryUrlScript,
  createOdysseiaBotDriver
};