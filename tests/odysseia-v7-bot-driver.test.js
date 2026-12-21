'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  BOT_APP_NAME,
  BOT_APP_ID,
  reserveDriverOperation,
  buildInvokeBotCommandScript,
  buildOpenAndSelectVersionScript,
  buildExtractDeliveryUrlScript,
  createOdysseiaBotDriver
} = require('../tools/odysseia/v7/bot-driver.cjs');
const { createOdysseiaV6Orchestrator } = require('../tools/odysseia/v6/orchestrator.cjs');

const DISCORD_BASE = 'https' + '://' + ['discord', 'com'].join('.');
const CDN_BASE = 'https' + '://' + ['cdn', 'discordapp', 'com'].join('.');
const GUILD_ID = '1134557553011998840';
const THREAD_ID = '1536619833750454322';
const MSG_ID = '1584445123306061957';
const THREAD_URL = `${DISCORD_BASE}/channels/${GUILD_ID}/${THREAD_ID}`;

function makeEl({
  tag = 'div',
  attrs = {},
  innerText = '',
  className = '',
  src = '',
  href = '',
  top = 100,
  width = 120,
  height = 32,
  visible = true,
  onClick = null,
  children = []
} = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    innerText,
    className,
    src,
    href,
    disabled: false,
    parentElement: null,
    previousElementSibling: null,
    children: [],
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getBoundingClientRect() {
      return visible
        ? { top, left: 10, width, height, bottom: top + height, right: 10 + width }
        : { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 };
    },
    click() {
      if (typeof onClick === 'function') onClick(this);
    },
    contains(target) {
      if (target === this) return true;
      for (const c of this.children) {
        if (c.contains(target)) return true;
      }
      return false;
    },
    closest(selector) {
      const parts = selector.split(',').map(s => s.trim());
      let cur = this;
      while (cur) {
        for (const p of parts) {
          if (matchesSimpleSelector(cur, p)) return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (parts.some(p => matchesSimpleSelector(child, p))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  };
  el.appendChild = (child) => {
    if (el.children.length > 0) {
      child.previousElementSibling = el.children[el.children.length - 1];
    }
    child.parentElement = el;
    el.children.push(child);
    return child;
  };
  for (const c of children) el.appendChild(c);
  return el;
}

function matchesSimpleSelector(el, sel) {
  if (!el || !sel) return false;
  if (sel.includes(' ')) {
    const tokens = sel.split(/\s+/).filter(Boolean);
    const tail = tokens[tokens.length - 1];
    if (!matchesSimpleSelector(el, tail)) return false;
    const ancestorSel = tokens.slice(0, -1).join(' ');
    let cur = el.parentElement;
    while (cur) {
      if (matchesSimpleSelector(cur, ancestorSel)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  const tagMatch = /^[a-z0-9]+/i.exec(sel);
  if (tagMatch && el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
  const attrRe = /\[([^\]=^]+)(?:(\^?=)"([^"]*)")?\]/g;
  let m;
  while ((m = attrRe.exec(sel)) !== null) {
    const attrName = m[1];
    const op = m[2];
    const expected = m[3];
    const actual = attrName === 'href' ? (el.href || el.getAttribute('href')) : el.getAttribute(attrName);
    if (!op) {
      if (actual === null || actual === undefined || actual === '') return false;
    } else if (op === '=') {
      if (actual !== expected) return false;
    } else if (op === '^=') {
      if (typeof actual !== 'string' || !actual.startsWith(expected)) return false;
    }
  }
  return true;
}

function makeFakeDocument(root) {
  const byId = new Map();
  const register = (node) => {
    const nodeId = node.getAttribute('id');
    if (nodeId) byId.set(nodeId, node);
    for (const c of node.children) register(c);
  };
  register(root);
  return {
    root,
    refreshIds() {
      byId.clear();
      register(root);
    },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
    querySelector(sel) { return root.querySelector(sel); },
    getElementById(key) {
      byId.clear();
      register(root);
      return byId.get(key) || null;
    }
  };
}

function runInDomSandbox(code, fakeDoc, href = THREAD_URL) {
  const sandbox = {
    location: { href },
    document: fakeDoc,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    URL,
    Date,
    RegExp,
    Set,
    Array,
    Number,
    String,
    JSON,
    Math,
    Promise,
    setTimeout,
    clearTimeout
  };
  const wrapped = `(function(){\n${code}\n})()`;
  return vm.runInNewContext(wrapped, sandbox, { timeout: 5000 });
}

test('reserveDriverOperation 独占预留防重放且拒绝非法 operationId 与不存在目录', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v7-res-'));
  try {
    const first = reserveDriverOperation(tmpDir, {
      operationId: 'op_v7_download_cmd_0001',
      guild: GUILD_ID,
      thread: THREAD_ID,
      action: 'command:下载',
      now: 1700000000000
    });
    assert.equal(first.dispatchAllowed, true);
    assert.equal(first.status, 'reserved');
    assert.equal(first.reconcileOnly, false);

    const replay = reserveDriverOperation(tmpDir, {
      operationId: 'op_v7_download_cmd_0001',
      guild: GUILD_ID,
      thread: THREAD_ID,
      action: 'command:下载',
      now: 1700000001000
    });
    assert.equal(replay.dispatchAllowed, false);
    assert.equal(replay.status, 'operation_already_reserved');
    assert.equal(replay.reconcileOnly, true);

    assert.throws(() => reserveDriverOperation(tmpDir, { operationId: 'short' }), /invalid operationId/);
    assert.throws(() => reserveDriverOperation('relative/dir', { operationId: 'op_v7_download_cmd_0002' }), /absolute storeRoot/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('invokeBotCommandInDom 兼容 role=button、隔离最近与使用此APP、防视图切换竞态', async () => {
  assert.throws(() => buildInvokeBotCommandScript({ command: '管理' }), /disallowed bot command/);

  const clickedLog = [];
  const root = makeEl({ tag: 'body' });
  const fakeDoc = makeFakeDocument(root);

  const launcherDialog = makeEl({
    tag: 'div',
    attrs: { role: 'dialog', 'aria-label': 'APP 启动器' },
    visible: false
  });
  const recentSection = makeEl({
    tag: 'div',
    attrs: { 'aria-label': '最近' },
    children: [
      makeEl({
        tag: 'button',
        attrs: { 'aria-label': '发送 下载' },
        innerText: '发送 下载',
        onClick: () => clickedLog.push('recent_download_wrong')
      })
    ]
  });
  const appCard = makeEl({
    tag: 'div',
    attrs: { role: 'button' },
    innerText: BOT_APP_NAME + ' 下载喵',
    children: [
      makeEl({ tag: 'img', src: `${CDN_BASE}/app-icons/${BOT_APP_ID}/icon.png` })
    ],
    onClick: () => {
      clickedLog.push('app_card');
      setTimeout(() => {
        const useAppHeader = makeEl({
          tag: 'div',
          children: [
            makeEl({ tag: 'h3', innerText: '使用此 APP', top: 120 }),
            makeEl({
              tag: 'button',
              attrs: { role: 'button', 'aria-label': '排序' },
              innerText: '热门',
              top: 114,
              onClick: () => clickedLog.push('sort_button_wrong')
            })
          ]
        });
        const useAppList = makeEl({
          tag: 'div',
          children: [
            makeEl({
              tag: 'div',
              attrs: { role: 'button' },
              innerText: '下载 获取本帖资源的下载列表。 发送',
              top: 152,
              children: [
                makeEl({
                  tag: 'button',
                  attrs: { role: 'button', 'aria-label': '发送 下载' },
                  innerText: '发送',
                  top: 160,
                  onClick: () => clickedLog.push('use_this_app_download')
                })
              ]
            })
          ]
        });
        launcherDialog.appendChild(useAppHeader);
        launcherDialog.appendChild(useAppList);
      }, 30);
    }
  });
  const recentAppsWrap = makeEl({
    tag: 'div',
    children: [
      makeEl({ tag: 'div', innerText: '最近\n显示更多' }),
      makeEl({
        tag: 'div',
        children: [
          makeEl({
            tag: 'div',
            attrs: { role: 'button', 'aria-label': BOT_APP_NAME + ' 下载喵' },
            innerText: BOT_APP_NAME,
            onClick: () => clickedLog.push('recent_app_wrong')
          })
        ]
      })
    ]
  });
  const serverAppsWrap = makeEl({
    tag: 'div',
    children: [
      makeEl({ tag: 'div', innerText: '该服务器中的 APP\n显示更多' }),
      makeEl({ tag: 'div', children: [appCard] })
    ]
  });
  launcherDialog.appendChild(recentSection);
  launcherDialog.appendChild(recentAppsWrap);
  launcherDialog.appendChild(serverAppsWrap);
  root.appendChild(launcherDialog);

  const appEntryBtn = makeEl({
    tag: 'div',
    attrs: { role: 'button', 'aria-label': '应用程序' },
    innerText: 'APP',
    onClick: () => {
      clickedLog.push('open_launcher');
      setTimeout(() => {
        launcherDialog.getBoundingClientRect = () => ({ top: 50, left: 50, width: 400, height: 500, bottom: 550, right: 450 });
      }, 20);
    }
  });
  root.appendChild(appEntryBtn);

  const script = buildInvokeBotCommandScript({
    guild: GUILD_ID,
    thread: THREAD_ID,
    command: '下载',
    launcherTimeoutMs: 2000
  });
  const res = structuredClone(await runInDomSandbox(script, fakeDoc));

  assert.equal(res.ok, true);
  assert.equal(res.dispatched, true);
  assert.equal(res.status, 'command_submitted');
  assert.equal(res.openedLauncher, true);
  assert.equal(res.switchedView, true);
  assert.equal(res.actions, 3);
  assert.deepEqual(clickedLog, ['open_launcher', 'app_card', 'use_this_app_download']);
});

test('openAndSelectVersionInDom 自动展开菜单并按四元组精确选版，extractDeliveryUrlsInDom 仅放行官方 CDN 附件', async () => {
  const clicked = [];
  const root = makeEl({ tag: 'body' });
  const fakeDoc = makeFakeDocument(root);

  const optionText = '版本: 20261217--填表提示词 2026/12/17 · 文件名: DeepSeek-Flash_SQLite_V2.5.json';
  const listbox = makeEl({
    tag: 'div',
    attrs: { id: 'listbox-v7-1', role: 'listbox' },
    visible: false,
    children: [
      makeEl({
        tag: 'div',
        attrs: { role: 'option' },
        innerText: optionText,
        onClick: () => clicked.push('option_clicked')
      })
    ]
  });

  const trigger = makeEl({
    tag: 'div',
    attrs: { role: 'button', 'aria-expanded': 'false' },
    innerText: '请选择一个资源版本',
    onClick: () => {
      clicked.push('trigger_open');
      setTimeout(() => {
        trigger.setAttribute('aria-expanded', 'true');
        trigger.setAttribute('aria-controls', 'listbox-v7-1');
        listbox.getBoundingClientRect = () => ({ top: 200, left: 20, width: 300, height: 120, bottom: 320, right: 320 });
      }, 25);
    }
  });

  const deliveryUrl = `${CDN_BASE}/attachments/1547669559882944536/1583059016307712171/DeepSeek-Flash_SQLite_V2.5.json?ex=1&hm=2`;
  const evilUrl = 'https' + '://' + ['evil', 'example'].join('.') + '/attachments/1/2/x.json';
  const article = makeEl({
    tag: 'article',
    innerText: '受保护资源\n版本：20261217--填表提示词\n文件：DeepSeek-Flash_SQLite_V2.5.json\n下载链接\n链接具有时效性',
    children: [
      makeEl({ tag: 'a', href: deliveryUrl, innerText: '打开下载链接' }),
      makeEl({ tag: 'a', href: evilUrl, innerText: '仿冒链接' })
    ]
  });

  const msgRow = makeEl({
    tag: 'li',
    attrs: { id: `chat-messages-${THREAD_ID}-${MSG_ID}` },
    className: 'ephemeral-row',
    innerText: '只有您才能看到这条消息\n版本选择\n请选择下面的资源版本\n第 1 / 1 页 · 共 1 个版本\n请选择一个资源版本',
    children: [
      makeEl({
        tag: 'span',
        attrs: { id: `message-username-${MSG_ID}` },
        children: [makeEl({ tag: 'span', attrs: { role: 'button' }, innerText: BOT_APP_NAME })]
      }),
      makeEl({ tag: 'img', src: `${CDN_BASE}/avatars/${BOT_APP_ID}/bot.png` }),
      makeEl({
        tag: 'div',
        attrs: { id: `message-accessories-${MSG_ID}` },
        children: [trigger, article]
      })
    ]
  });

  root.appendChild(msgRow);
  root.appendChild(listbox);

  const selectScript = buildOpenAndSelectVersionScript({
    guild: GUILD_ID,
    thread: THREAD_ID,
    message: MSG_ID,
    app: BOT_APP_ID,
    action: 'select_version',
    option: {
      locked: false,
      version: '20261217--填表提示词',
      displayDate: '2026/12/17',
      fileName: 'DeepSeek-Flash_SQLite_V2.5.json'
    }
  }, { openMenuIfClosed: true, menuTimeoutMs: 1500 });

  const selectRes = structuredClone(await runInDomSandbox(selectScript, fakeDoc));
  assert.equal(selectRes.ok, true);
  assert.equal(selectRes.dispatched, true);
  assert.equal(selectRes.menuOpened, true);
  assert.equal(selectRes.actions, 2);
  assert.deepEqual(clicked, ['trigger_open', 'option_clicked']);

  const extractScript = buildExtractDeliveryUrlScript({
    guild: GUILD_ID,
    thread: THREAD_ID,
    message: MSG_ID
  });
  const extractRes = structuredClone(runInDomSandbox(extractScript, fakeDoc));
  assert.equal(extractRes.ok, true);
  assert.equal(extractRes.urls.length, 1);
  assert.equal(extractRes.urls[0], deliveryUrl);
});

test('createOdysseiaBotDriver 防重放并接入 V6 orchestrator 跑通 Bot 捕获到单次下载落盘闭环', async () => {
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v7-drv-'));
  const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v7-save-'));
  try {
    const cdnUrl = `${CDN_BASE}/attachments/1547669559882944536/1583059016307712171/template.json`;
    const sampleBody = JSON.stringify({ columns: ['角色', '数值'], rows: [['Nova', '100']] });
    let execCount = 0;
    let observerCount = 0;
    let fetchCalls = 0;

    const fakeBridge = {
      async resolveTab() {
        return { ok: true, status: 'ok', tab: { tabId: 'browser:3' } };
      },
      async navigateInTab() {
        return { ok: true, status: 'navigated', tabId: 'browser:3' };
      },
      async runCompositeProbe() {
        return {
          status: 'ok',
          source: { guild: GUILD_ID, thread: THREAD_ID },
          firstAuthor: 'Toshima'
        };
      },
      async executeIsolated(tabId, code) {
        execCount++;
        if (code.includes('invokeBotCommandInDom')) {
          return { ok: true, value: { ok: true, dispatched: true, status: 'command_submitted', actions: 3 } };
        }
        if (code.includes('openAndSelectVersionInDom')) {
          return { ok: true, value: { ok: true, dispatched: true, status: 'option_clicked', actions: 2 } };
        }
        if (code.includes('extractDeliveryUrlsInDom')) {
          return { ok: true, value: { ok: true, status: 'ok', urls: [cdnUrl], actions: 0 } };
        }
        return { ok: false, status: 'unexpected_script' };
      },
      async runAcquireObserver() {
        observerCount++;
        if (observerCount === 1) {
          return {
            ok: true,
            status: 'resource_list_ready',
            source: { guild: GUILD_ID, thread: THREAD_ID },
            matchedPanel: {
              messageId: MSG_ID,
              kind: 'resource_list',
              options: [
                {
                  locked: false,
                  version: '20261217--填表提示词',
                  displayDate: '2026/12/17',
                  fileName: 'template.json'
                }
              ]
            }
          };
        }
        return {
          ok: true,
          status: 'delivery_matched',
          source: { guild: GUILD_ID, thread: THREAD_ID },
          matchedPanel: {
            messageId: MSG_ID,
            kind: 'resource_list',
            ['delivery']: { status: 'panel_observed', version: '20261217--填表提示词' }
          }
        };
      },
      createBrowserFetchAdapter() {
        return async () => ({ ok: false, status: 'unused' });
      }
    };

    const sampleBuf = Buffer.from(sampleBody, 'utf8');
    const fakeFetch = async () => {
      fetchCalls++;
      return {
        status: 200,
        headers: { get: () => String(sampleBuf.byteLength) },
        async arrayBuffer() {
          return sampleBuf.buffer.slice(sampleBuf.byteOffset, sampleBuf.byteOffset + sampleBuf.byteLength);
        }
      };
    };

    const orchestrator = createOdysseiaV6Orchestrator({
      bridge: fakeBridge,
      storeRoot,
      manifestDir: saveDir,
      fetchImpl: fakeFetch
    });

    const wfRes = await orchestrator.runWorkflow({
      guildId: GUILD_ID,
      threadId: THREAD_ID,
      tabId: 'browser:3',
      navigate: false,
      botOptions: {
        invokeOperationId: 'op_v7_wf_invoke_0001',
        selectOperationId: 'op_v7_wf_select_0001',
        selectOption: (opts) => opts[0]
      },
      downloadOptions: {
        saveDir,
        fileName: 'template.json'
      }
    });

    assert.equal(wfRes.ok, true);
    assert.equal(wfRes.status, 'verified');
    assert.equal(fetchCalls, 1);
    assert.equal(execCount, 3);
    assert.equal(wfRes.executed, false);
    assert.equal(wfRes.imported, false);
    assert.equal(wfRes.automaticImportAllowed, false);

    // 验证相同 invokeOperationId 重放时不再触发 DOM 派发，仅进入只读对账
    const driver = createOdysseiaBotDriver({ bridge: fakeBridge, storeRoot });
    const execBeforeReplay = execCount;
    const replayRes = await driver.invokeDownloadCommand({
      tabId: 'browser:3',
      guildId: GUILD_ID,
      threadId: THREAD_ID,
      operationId: 'op_v7_wf_invoke_0001'
    });
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.reconcileOnly, true);
    assert.equal(execCount, execBeforeReplay);
  } finally {
    fs.rmSync(storeRoot, { recursive: true, force: true });
    fs.rmSync(saveDir, { recursive: true, force: true });
  }
});