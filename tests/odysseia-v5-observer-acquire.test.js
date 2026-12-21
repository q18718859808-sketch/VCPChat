'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const {
  evaluateObserverState,
  buildObserverCode
} = require('../tools/odysseia/v5/observer-acquire.cjs');

const DISCORD_BASE = 'https' + '://' + ['discord', 'com'].join('.');
const CDN_BASE = 'https' + '://' + ['cdn', 'discordapp', 'com'].join('.');
const THREAD_ID = '1536619833750454322';
const THREAD_URL = DISCORD_BASE + '/channels/1134557553011998840/1240569535472472126/threads/' + THREAD_ID;
const BOT_ICON = CDN_BASE + '/app-icons/1574945584211562577/icon.png';
const DELIVERY_FILE = CDN_BASE + '/attachments/1134557553011998840/1584262199600480888/template_v25.json?ex=1&is=2&hm=3';

function makeEl({
  id = '',
  tag = 'div',
  innerText = '',
  className = '',
  href = '',
  src = '',
  attrs = {},
  visible = true,
  children = [],
  onClick = null
} = {}) {
  return {
    id,
    tag,
    innerText,
    className,
    href,
    src,
    disabled: false,
    _attrs: { ...attrs },
    _children: children,
    click() { if (typeof onClick === 'function') onClick(); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    getBoundingClientRect() { return visible ? { width: 400, height: 40 } : { width: 0, height: 0 }; },
    closest() { return null; },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
      const matchOne = (node, p) => {
        if (p.startsWith('li[id^="') && p.endsWith('"]')) {
          return node.tag === 'li' && String(node['id'] || '').startsWith(p.slice(8, -2));
        }
        if (p.startsWith('[id="') && p.endsWith('"]')) {
          return node['id'] === p.slice(5, -2);
        }
        if (p === 'a[href]') return node.tag === 'a' && !!node.href;
        if (p === 'img') return node.tag === 'img';
        if (p === 'article') return node.tag === 'article';
        if (p === '[role="dialog"]') return node.getAttribute('role') === 'dialog';
        if (p === 'input' || p === 'textarea') return node.tag === p;
        if (p === 'div[role="button"][aria-expanded]') {
          return node.tag === 'div' && node.getAttribute('role') === 'button' && node.getAttribute('aria-expanded') !== null;
        }
        if (p === '[role="listbox"]') return node.getAttribute('role') === 'listbox';
        if (p === '[role="option"]') return node.getAttribute('role') === 'option';
        if (p === 'ol[data-list-id="chat-messages"]') return node.tag === 'ol' && node.getAttribute('data-list-id') === 'chat-messages';
        if (p === 'main') return node.tag === 'main';
        if (p === 'button[class*="jumpToPresentBar"]') {
          return node.tag === 'button' && String(node.className || '').includes('jumpToPresentBar');
        }
        if (p === '[class*="jumpToPresentBar"]') {
          return String(node.className || '').includes('jumpToPresentBar');
        }
        return false;
      };
      const pushUnique = (el) => { if (!out.includes(el)) out.push(el); };
      const walkDescendants = (node, pred) => {
        for (const g of node._children || []) {
          if (pred(g)) pushUnique(g);
          walkDescendants(g, pred);
        }
      };
      const walk = (node) => {
        for (const child of node._children || []) {
          for (const p of parts) {
            if (p.endsWith(' span[role="button"]') && p.startsWith('[id="')) {
              const targetId = p.slice(5, p.indexOf('"]'));
              if (child['id'] === targetId) {
                for (const g of child._children || []) {
                  if (g.tag === 'span' && g.getAttribute('role') === 'button') pushUnique(g);
                }
              }
            } else if (p === '[class*="jumpToPresentBar"] button') {
              if (String(child.className || '').includes('jumpToPresentBar')) {
                walkDescendants(child, g => g.tag === 'button');
              }
            } else if (p === '[class*="jumpToPresentBar"] [role="button"]') {
              if (String(child.className || '').includes('jumpToPresentBar')) {
                walkDescendants(child, g => g.getAttribute('role') === 'button');
              }
            } else if (matchOne(child, p)) {
              pushUnique(child);
            }
          }
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  };
}

function makeBotDeliveryRow(msgId, version) {
  return makeEl({
    tag: 'li',
    id: 'chat-messages-' + THREAD_ID + '-' + msgId,
    className: 'ephemeralMessage',
    innerText: '只有您才能看到\n版本选择\n请选择下面的资源版本\n第 1 / 1 页 · 共 1 个版本',
    children: [
      makeEl({
        id: 'message-username-' + msgId,
        children: [makeEl({ tag: 'span', innerText: 'odysseia-protect', attrs: { role: 'button' } })]
      }),
      makeEl({ tag: 'img', src: BOT_ICON }),
      makeEl({
        id: 'message-accessories-' + msgId,
        children: [
          makeEl({
            tag: 'article',
            innerText: '角色卡下载\n版本：' + version + '\n文件：template_v25.json\n下载链接\n链接具有时效性',
            children: [makeEl({ tag: 'a', href: DELIVERY_FILE })]
          })
        ]
      })
    ]
  });
}

test('evaluateObserverState 准确处理交付匹配、挑战拦截、Bot 报错与等待态', () => {
  const challenge = evaluateObserverState([
    { messageId: '1584262199600480286', kind: 'challenge' }
  ], { mode: 'any_ready' });
  assert.equal(challenge.done, true);
  assert.equal(challenge.ok, false);
  assert.equal(challenge.status, 'challenge_detected');

  const pending = evaluateObserverState([
    { messageId: '1584262199600480286', kind: 'pending' }
  ], { mode: 'any_ready' });
  assert.equal(pending.done, false);
  assert.equal(pending.status, 'waiting');

  const matched = evaluateObserverState([
    {
      messageId: '1584262199600480286',
      kind: 'resource_list',
      delivery: { status: 'panel_observed', version: '20261217-超极简表格模板V2.5' }
    }
  ], {
    mode: 'version_delivery',
    previousVersion: '20261201-填表提示词',
    targetVersion: '20261217-超极简表格模板V2.5'
  });
  assert.equal(matched.done, true);
  assert.equal(matched.ok, true);
  assert.equal(matched.status, 'delivery_matched');
});

test('buildObserverCode 通过 MutationObserver 毫秒级捕获自动触底后挂载的交付面板', async () => {
  const listEl = makeEl({
    tag: 'ol',
    attrs: { 'data-list-id': 'chat-messages' },
    children: []
  });
  let observerCb = null;
  let disconnected = false;
  let jumpClicked = 0;

  const jumpInnerBtn = makeEl({
    tag: 'button',
    attrs: { role: 'button' },
    innerText: '跳转至当前',
    onClick: () => {
      jumpClicked++;
      setTimeout(() => {
        listEl._children.push(makeBotDeliveryRow('1584262199600480286', '20261217-超极简表格模板V2.5'));
        if (observerCb) observerCb([{ type: 'childList' }]);
      }, 20);
    }
  });
  const jumpBar = makeEl({
    tag: 'div',
    className: 'jumpToPresentBar_abc',
    innerText: '您正在查看历史消息 跳转至当前',
    children: [jumpInnerBtn]
  });

  const root = makeEl({ children: [listEl, jumpBar] });
  const doc = {
    body: root,
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    querySelector: (sel) => root.querySelector(sel),
    getElementById: () => null
  };

  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  }

  const code = buildObserverCode({
    mode: 'version_delivery',
    timeoutMs: 2000,
    autoJumpToPresent: true,
    targetVersion: '20261217-超极简表格模板V2.5'
  });
  const script = new vm.Script('(async () => {\n' + code + '\n})()');
  const ctx = vm.createContext({
    location: { href: THREAD_URL },
    document: doc,
    URL,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    setTimeout,
    clearTimeout
  });

  const res = structuredClone(await script.runInContext(ctx, { timeout: 3000 }));
  assert.equal(res.ok, true);
  assert.equal(res.status, 'delivery_matched');
  assert.equal(res.jumpedToPresent, true);
  assert.equal(res.actions, 1);
  assert.equal(jumpClicked, 1);
  assert.equal(disconnected, true);
  assert.equal(res.matchedPanel['delivery'].version, '20261217-超极简表格模板V2.5');
});

test('buildObserverCode 在无新回执时于硬超时后干净退出并断开观察器', async () => {
  let disconnected = false;
  const listEl = makeEl({ tag: 'ol', attrs: { 'data-list-id': 'chat-messages' }, children: [] });
  const root = makeEl({ children: [listEl] });
  const doc = {
    body: root,
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    querySelector: (sel) => root.querySelector(sel),
    getElementById: () => null
  };

  class FakeMutationObserver {
    constructor() {}
    observe() {}
    disconnect() { disconnected = true; }
  }

  const code = buildObserverCode({
    mode: 'any_ready',
    timeoutMs: 500,
    autoJumpToPresent: false
  });
  const script = new vm.Script('(async () => {\n' + code + '\n})()');
  const ctx = vm.createContext({
    location: { href: THREAD_URL },
    document: doc,
    URL,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    setTimeout,
    clearTimeout
  });

  const res = structuredClone(await script.runInContext(ctx, { timeout: 2000 }));
  assert.equal(res.ok, false);
  assert.equal(res.status, 'observer_timeout');
  assert.equal(disconnected, true);
});