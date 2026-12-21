'use strict';

const { route } = require('../v3/discovery.cjs');
const { classify, parseOption } = require('../v3/resources.cjs');

const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 60000;
const isSafeInt = Number['isSafeInteger'];

function evaluateObserverState(botPanels, config = {}) {
  const mode = config['mode'] === 'version_delivery' ? 'version_delivery' : 'any_ready';
  const prevMsgSet = new Set(Array.isArray(config['previousMessageIds']) ? config['previousMessageIds'] : []);
  const prevVersion = typeof config['previousVersion'] === 'string' && config['previousVersion'].trim()
    ? config['previousVersion'].trim()
    : null;
  const targetVersion = typeof config['targetVersion'] === 'string' && config['targetVersion'].trim()
    ? config['targetVersion'].trim()
    : null;

  const panels = Array.isArray(botPanels) ? botPanels : [];
  for (let i = panels.length - 1; i >= 0; i--) {
    const p = panels[i];
    if (!p || typeof p !== 'object') continue;
    const kind = p['kind'];
    if (kind === 'challenge') {
      return { done: true, ok: false, status: 'challenge_detected', matchedPanel: p };
    }
    if (kind === 'error') {
      return { done: true, ok: false, status: 'bot_error', matchedPanel: p };
    }
    if (kind === 'pending' || kind === 'manual') continue;

    const delivery = p['delivery'];
    const deliveryVer = delivery && delivery['status'] === 'panel_observed' ? delivery['version'] : null;

    if (mode === 'version_delivery') {
      if (delivery && delivery['status'] === 'ambiguous_panel') {
        return { done: true, ok: false, status: 'ambiguous_panel', matchedPanel: p };
      }
      if (deliveryVer) {
        if (targetVersion && deliveryVer === targetVersion) {
          return { done: true, ok: true, status: 'delivery_matched', matchedPanel: p };
        }
        if (!targetVersion && deliveryVer !== prevVersion) {
          return { done: true, ok: true, status: 'delivery_updated', matchedPanel: p };
        }
      }
      continue;
    }

    const isNewMessage = prevMsgSet.size === 0 || !prevMsgSet.has(p['messageId']);
    if (deliveryVer && (deliveryVer !== prevVersion || isNewMessage)) {
      return { done: true, ok: true, status: 'delivery_ready', matchedPanel: p };
    }
    if (kind === 'resource_list' && isNewMessage) {
      return { done: true, ok: true, status: 'resource_list_ready', matchedPanel: p };
    }
  }

  return { done: false, ok: false, status: 'waiting', matchedPanel: null };
}

function observerRunner(routeFn, classifyBotFn, parseOptionFn, evaluateFn, config) {
  const CDN_HOSTS = [
    'https' + '://' + ['cdn', 'discordapp', 'com'].join('.'),
    'https' + '://' + ['media', 'discordapp', 'net'].join('.')
  ];
  const getNow = () => Date['now']();
  const isFiniteNum = Number['isFinite'];
  const startHref = location.href;
  const source = routeFn(startHref);
  if (!source) {
    return Promise.resolve({ ok: false, status: 'out_of_scope', elapsedMs: 0, eventCount: 0, jumpedToPresent: false, actions: 0 });
  }

  const timeoutMs = config['timeoutMs'];
  const autoJump = config['autoJumpToPresent'] !== false;
  const all = (sel, rootNode = document) => Array.from(rootNode.querySelectorAll(sel));
  const visible = (el) => {
    const b = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return b['height'] > 0 && (b['width'] > 0 || (el['scrollWidth'] || 0) > 0) && st['visibility'] !== 'hidden' && st['display'] !== 'none';
  };
  const unsafeRe = /密码|口令|提取码|密钥|token|password|https?:|[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i;
  const isUnsafeText = (t) => {
    if (unsafeRe.test(t)) return true;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c < 0x20 || c === 0x7f) return true;
    }
    return false;
  };

  function scanBotPanels() {
    if (location.href !== startHref) return { status: 'route_changed', panels: [] };
    const dialogs = all('[role="dialog"]').filter(visible);
    if (dialogs.some(d => d.getAttribute('aria-label') !== 'APP 启动器')) {
      return { status: 'dialog_blocked', panels: [] };
    }
    const prefix = 'chat-messages-' + source.thread + '-';
    const rows = all('li[id^="' + prefix + '"]');
    const panels = [];
    for (const r of rows) {
      const msgId = r['id'].slice(prefix.length);
      if (!/^\d{17,20}$/.test(msgId)) continue;
      const uname = r.querySelector('[id="message-username-' + msgId + '"] span[role="button"]')?.innerText?.trim();
      if (uname !== 'odysseia-protect') continue;
      if (!all('img', r).some(img => /^https:\/\/cdn\.discordapp\.com\/(?:avatars|app-icons)\/1574945584211562577\//.test(img.src || ''))) {
        continue;
      }
      const text = r.innerText || '';
      const item = {
        messageId: msgId,
        kind: classifyBotFn(text),
        privateHint: /只有您才能看到|只有你才能看到|Only you can see/i.test(text) || /ephemeral/i.test(r.className || '')
      };
      const acc = r.querySelector('[id="message-accessories-' + msgId + '"]');
      if (acc && item.kind !== 'manual' && item.kind !== 'pending') {
        const articles = all('article', acc).filter(e => {
          const s = e.innerText || '';
          return /版本[：:]\s*\S/.test(s) && /下载链接|下载面板/.test(s);
        });
        if (articles.length === 1) {
          const panel = articles[0];
          const s = panel.innerText || '';
          const links = [];
          for (const a of all('a[href]', panel)) {
            try {
              const lu = new URL(a.href);
              if (lu.username || lu.password || !CDN_HOSTS.includes(lu.origin)) {
                links.push({ status: 'unverified' });
                continue;
              }
              const m = /^\/attachments\/(\d{17,20})\/(\d{17,20})\/[^/]+$/.exec(lu.pathname);
              if (!m) {
                links.push({ status: 'unverified' });
                continue;
              }
              const ext = /\.(json|png|zip|7z|txt|webp|rar)$/i.exec(lu.pathname);
              links.push({ status: 'discord_attachment_reference', ext: ext ? ext[1].toLowerCase() : 'other', hasQuery: !!lu['search'] });
            } catch {
              links.push({ status: 'invalid' });
            }
          }
          const header = s.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
          const versionLines = header.filter(x => /^版本[：:]/u.test(x));
          const fileLines = header.filter(x => /^文件[：:]/u.test(x));
          const boundary = header.findIndex(x => /^(?:作者备注|下载链接|打开下载链接|链接具有时效性|SillyTavern)/u.test(x));
          const versionIndex = header.findIndex(x => /^版本[：:]/u.test(x));
          const fileIndex = header.findIndex(x => /^文件[：:]/u.test(x));
          const hasVerifiedAttachment = links.some(l => l.status === 'discord_attachment_reference');
          let selectedVersion = null;
          if (versionLines.length === 1 && versionIndex >= 0 && versionIndex <= 2 &&
              (boundary < 0 || versionIndex < boundary) &&
              header.slice(0, versionIndex).every(x => /^(?:角色卡下载|资源下载|作品下载|文件下载|下载面板|资源下载面板|受保护资源)$/u.test(x))) {
            const rawVer = /^版本[：:]\s*(.{1,100})$/u.exec(versionLines[0])?.[1]?.trim() || null;
            if (rawVer && !isUnsafeText(rawVer)) {
              const dateHit = /(20\d{6})/.exec(rawVer);
              let dateOk = true;
              if (dateHit) {
                const d = dateHit[1];
                const iso = d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8);
                const stamp = Date.parse(iso + 'T00:00:00Z');
                dateOk = isFiniteNum(stamp) && new Date(stamp).toISOString().slice(0, 10) === iso;
              }
              const legacyKnown = /^20\d{6}-{1,2}(?:填表提示词|超极简表格模板V\d{1,2}\.\d{1,2})$/u.test(rawVer);
              const fileHeaderOk = hasVerifiedAttachment && fileLines.length === 1 &&
                fileIndex > versionIndex && fileIndex <= versionIndex + 2 &&
                (boundary < 0 || fileIndex < boundary) &&
                /^文件[：:]\s*([^/\\<>:"|?*]{1,150})$/u.test(fileLines[0]) &&
                !isUnsafeText(fileLines[0]);
              if (dateOk && (legacyKnown || fileHeaderOk)) selectedVersion = rawVer;
            }
          }
          item['delivery'] = {
            status: 'panel_observed',
            version: selectedVersion,
            timeLimited: /链接具有时效性|有效期|过期后/.test(s),
            passwordMention: /密码|口令|提取码/.test(s),
            reactionMention: /点赞|添加反应/.test(s),
            consentMention: /隐私协议|同意溯源|溯源告知/.test(s),
            inputCount: all('input,textarea', panel).length,
            links: links.slice(0, 5)
          };
        } else if (articles.length > 1) {
          item['delivery'] = { status: 'ambiguous_panel' };
        }
      }
      if (item.kind === 'resource_list') {
        const triggers = all('div[role="button"][aria-expanded]', acc || r).filter(b =>
          visible(b) && /请选择一个资源版本/.test(b.innerText || '') &&
          !b.closest('a[href]') && b.getAttribute('aria-disabled') !== 'true'
        );
        item.menuState = triggers.length === 1
          ? (triggers[0].getAttribute('aria-expanded') === 'true' ? 'open' : 'closed')
          : 'unavailable';
        if (item.menuState === 'open') {
          const binding = triggers[0].getAttribute('aria-controls');
          const controlled = binding ? document.getElementById(binding) : null;
          const boxes = all('[role="listbox"]').filter(x =>
            visible(x) && controlled && (x === controlled || controlled.contains(x) || x.contains(controlled))
          );
          if (boxes.length === 1) {
            const opts = all('[role="option"]', boxes[0]);
            const parsedOpts = [];
            for (const opt of opts.slice(0, 25)) parsedOpts.push(parseOptionFn(opt.innerText));
            item.options = parsedOpts;
            item.menuState = opts.length > 0 && opts.length <= 25 && parsedOpts.every(Boolean) ? 'parsed' : 'partial';
          }
        }
      }
      panels.push(item);
    }
    return { status: 'ok', panels: panels.slice(-20) };
  }

  function tryJumpToPresent() {
    if (!autoJump) return false;
    const isJumpCandidate = (el) => (
      visible(el) && !el['disabled'] && el.getAttribute('aria-disabled') !== 'true' &&
      /跳转至当前|Jump to Present/i.test(el['innerText'] || '')
    );
    const innerButtons = all('[class*="jumpToPresentBar"] button, [class*="jumpToPresentBar"] [role="button"], button[class*="jumpToPresentBar"]').filter(isJumpCandidate);
    const candidates = innerButtons.length > 0
      ? innerButtons
      : all('[class*="jumpToPresentBar"]').filter(isJumpCandidate);
    if (candidates.length === 1 && typeof candidates[0]['click'] === 'function') {
      candidates[0]['click']();
      return true;
    }
    return false;
  }

  const t0 = getNow();
  let actions = 0;
  let jumpedToPresent = false;
  let eventCount = 0;

  const initialScan = scanBotPanels();
  if (initialScan.status !== 'ok') {
    return Promise.resolve({
      ok: false,
      status: initialScan.status,
      elapsedMs: Math.round(getNow() - t0),
      eventCount: 0,
      jumpedToPresent: false,
      actions: 0,
      source,
      matchedPanel: null,
      botPanels: []
    });
  }

  const initialEval = evaluateFn(initialScan.panels, config);
  if (initialEval.done) {
    return Promise.resolve({
      ok: initialEval.ok,
      status: initialEval.status,
      elapsedMs: Math.round(getNow() - t0),
      eventCount: 0,
      jumpedToPresent: false,
      actions: 0,
      source,
      matchedPanel: initialEval.matchedPanel,
      botPanels: initialScan.panels
    });
  }

  if (tryJumpToPresent()) {
    jumpedToPresent = true;
    actions++;
  }

  return new Promise((resolve) => {
    let settled = false;
    let debounceTimer = null;
    let observer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      clearTimeout(hardTimer);
      try { if (observer) observer.disconnect(); } catch { /* ignore */ }
      resolve({
        ...payload,
        elapsedMs: Math.round(getNow() - t0),
        eventCount,
        jumpedToPresent,
        actions,
        source
      });
    };

    const checkNow = () => {
      if (settled) return;
      const snap = scanBotPanels();
      if (snap.status !== 'ok') {
        finish({ ok: false, status: snap.status, matchedPanel: null, botPanels: [] });
        return;
      }
      const ev = evaluateFn(snap.panels, config);
      if (ev.done) {
        finish({ ok: ev.ok, status: ev.status, matchedPanel: ev.matchedPanel, botPanels: snap.panels });
        return;
      }
      if (!jumpedToPresent && tryJumpToPresent()) {
        jumpedToPresent = true;
        actions++;
      }
    };

    const hardTimer = setTimeout(() => {
      const last = scanBotPanels();
      finish({
        ok: false,
        status: last.status === 'ok' ? 'observer_timeout' : last.status,
        matchedPanel: null,
        botPanels: last.panels
      });
    }, timeoutMs);

    const listRoot = document.querySelector('ol[data-list-id="chat-messages"]') ||
      document.querySelector('main') ||
      document.body;

    if (typeof MutationObserver === 'function' && listRoot) {
      observer = new MutationObserver(() => {
        eventCount++;
        if (debounceTimer) return;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          checkNow();
        }, 25);
      });
      observer.observe(listRoot, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-expanded', 'aria-controls', 'class']
      });
    } else {
      const pollTick = () => {
        if (settled) return;
        eventCount++;
        checkNow();
        if (!settled) debounceTimer = setTimeout(pollTick, 80);
      };
      debounceTimer = setTimeout(pollTick, 80);
    }

    if (jumpedToPresent) {
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        checkNow();
      }, 30);
    }
  });
}

function buildObserverCode({
  mode = 'any_ready',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  autoJumpToPresent = true,
  previousMessageIds = [],
  previousVersion = null,
  targetVersion = null
} = {}) {
  const safeTimeout = isSafeInt(timeoutMs) && timeoutMs >= MIN_TIMEOUT_MS && timeoutMs <= MAX_TIMEOUT_MS
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const safeConfig = {
    mode: mode === 'version_delivery' ? 'version_delivery' : 'any_ready',
    timeoutMs: safeTimeout,
    autoJumpToPresent: autoJumpToPresent !== false,
    previousMessageIds: Array.isArray(previousMessageIds)
      ? previousMessageIds.filter(x => typeof x === 'string' && /^\d{17,20}$/.test(x)).slice(0, 40)
      : [],
    previousVersion: typeof previousVersion === 'string' && previousVersion.trim() ? previousVersion.trim().slice(0, 120) : null,
    targetVersion: typeof targetVersion === 'string' && targetVersion.trim() ? targetVersion.trim().slice(0, 120) : null
  };
  return `return (${observerRunner.toString()})(${route.toString()},${classify.toString()},${parseOption.toString()},${evaluateObserverState.toString()},${JSON.stringify(safeConfig)});`;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  evaluateObserverState,
  buildObserverCode
};