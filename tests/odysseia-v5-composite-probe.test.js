'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { code } = require('../tools/odysseia/v5/composite-probe.cjs');

const DISCORD_BASE = 'https' + '://' + ['discord', 'com'].join('.');
const CDN_BASE = 'https' + '://' + ['cdn', 'discordapp', 'com'].join('.');
const THREAD_URL = DISCORD_BASE + '/channels/1134557553011998840/1240569535472472126/threads/1536619833750454322';
const THREAD_ID = '1536619833750454322';
const BOT_ICON = CDN_BASE + '/app-icons/1574945584211562577/icon.png';

function makeEl({
  id = '',
  tag = 'div',
  innerText = '',
  className = '',
  href = '',
  src = '',
  dateTime = '',
  attrs = {},
  visible = true,
  children = []
} = {}) {
  const el = {
    id,
    tag,
    innerText,
    className,
    href,
    src,
    dateTime,
    disabled: false,
    _attrs: { ...attrs },
    _children: children,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    getBoundingClientRect() { return visible ? { width: 400, height: 40 } : { width: 0, height: 0 }; },
    closest() { return null; },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
      const matchOne = (node, p) => {
        if (p.startsWith('li[id^="') && p.endsWith('"]')) {
          const pref = p.slice(8, -2);
          return node.tag === 'li' && String(node['id'] || '').startsWith(pref);
        }
        if (p.startsWith('[id="') && p.endsWith('"] span[role="button"]')) {
          return false;
        }
        if (p.startsWith('[id="') && p.endsWith('"]')) {
          return node['id'] === p.slice(5, -2);
        }
        if (p === 'span[role="button"]') return node.tag === 'span' && node.getAttribute('role') === 'button';
        if (p === 'a[href]') return node.tag === 'a' && !!node.href;
        if (p === 'img[src]') return node.tag === 'img' && !!node.src;
        if (p === 'img') return node.tag === 'img';
        if (p === 'article') return node.tag === 'article';
        if (p === 'nav') return node.tag === 'nav';
        if (p === '[role="dialog"]') return node.getAttribute('role') === 'dialog';
        if (p === 'input[type="password"]') return node.tag === 'input' && node.getAttribute('type') === 'password';
        if (p === 'input' || p === 'textarea') return node.tag === p;
        if (p === 'div[role="button"][aria-expanded]') {
          return node.tag === 'div' && node.getAttribute('role') === 'button' && node.getAttribute('aria-expanded') !== null;
        }
        if (p === '[role="listbox"]') return node.getAttribute('role') === 'listbox';
        if (p === '[role="option"]') return node.getAttribute('role') === 'option';
        if (p === 'h1' || p === 'h2' || p === 'h3' || p === '[role="heading"]') {
          return node.tag === p || node.getAttribute('role') === 'heading';
        }
        if (p === '[class*="jumpToPresentBar"]' || p === 'button') {
          return (p === 'button' && node.tag === 'button') || String(node.className || '').includes('jumpToPresentBar');
        }
        if (p.startsWith('#message-timestamp-') && p.endsWith(' time[datetime]')) {
          return node.tag === 'time' && !!node.dateTime;
        }
        if (p.startsWith('time#message-timestamp-')) {
          const targetId = p.slice('time#'.length).replace('[datetime]', '');
          return node.tag === 'time' && node['id'] === targetId && !!node.dateTime;
        }
        return false;
      };
      const walk = (node) => {
        for (const child of node._children || []) {
          for (const p of parts) {
            if (p.endsWith(' span[role="button"]') && p.startsWith('[id="')) {
              const targetId = p.slice(5, p.indexOf('"]'));
              if (child['id'] === targetId) {
                for (const g of child._children || []) {
                  if (g.tag === 'span' && g.getAttribute('role') === 'button') out.push(g);
                }
              }
            } else if (matchOne(child, p)) {
              out.push(child);
              break;
            }
          }
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  };
  return el;
}

function runProbe({ href, root, visibilityState = 'visible', elementById = {} }) {
  const script = new vm.Script('(() => {\n' + code + '\n})()');
  const doc = {
    readyState: 'complete',
    visibilityState,
    body: { innerText: root.innerText || '' },
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    querySelector: (sel) => root.querySelector(sel),
    getElementById: (eid) => elementById[eid] || null
  };
  const ctx = vm.createContext({
    location: { href },
    document: doc,
    URL,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' })
  });
  return structuredClone(script.runInContext(ctx, { timeout: 1000 }));
}

test('composite-probe 源码静态安全边界：不含任何点击、发网或持久化调用', () => {
  assert.doesNotMatch(code, /\.click\s*\(|dispatchEvent\s*\(|fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|\.submit\s*\(/);
});

test('composite-probe 拦截越界路由、登录页与弹窗阻塞且零动作', () => {
  const emptyRoot = makeEl({ children: [] });
  const outScope = runProbe({ href: 'https' + '://' + ['example', 'invalid'].join('.') + '/x', root: emptyRoot });
  assert.equal(outScope.status, 'out_of_scope');
  assert.equal(outScope.actions, 0);

  const loginRes = runProbe({ href: DISCORD_BASE + '/login', root: emptyRoot });
  assert.equal(loginRes.status, 'login_route');
  assert.equal(loginRes.actions, 0);

  const dialogRoot = makeEl({
    children: [makeEl({ tag: 'div', attrs: { role: 'dialog', 'aria-label': '确认弹窗' } })]
  });
  const blocked = runProbe({ href: THREAD_URL, root: dialogRoot });
  assert.equal(blocked.status, 'dialog_blocked');
  assert.equal(blocked.actions, 0);
});

test('composite-probe 单跳提取首楼、同作者更新楼层、四类获取入口拓扑与 odysseia-protect 面板', () => {
  const safeCdn = 'https' + '://' + ['cdn', 'jsdelivr', 'com'].join('.') + '/npm/pkg/a.css';
  const evilUrl = 'https' + '://' + ['collector', 'evil', 'invalid'].join('.') + '/track';
  const directFile = CDN_BASE + '/attachments/' + THREAD_ID + '/1584262199600480999/card_v2.json';
  const deliveryFile = CDN_BASE + '/attachments/1134557553011998840/1584262199600480888/template_v25.json?ex=1&is=2&hm=3';

  const firstRow = makeEl({
    tag: 'li',
    id: 'chat-messages-' + THREAD_ID + '-' + THREAD_ID,
    children: [
      makeEl({
        id: 'message-username-' + THREAD_ID,
        children: [makeEl({ tag: 'span', innerText: 'AuthorA', attrs: { role: 'button' } })]
      }),
      makeEl({
        id: 'message-content-' + THREAD_ID,
        innerText: '请使用 /下载 获取最新作品，点赞后领取，无需密码。'
      }),
      makeEl({ tag: 'a', href: directFile }),
      makeEl({ tag: 'a', href: safeCdn }),
      makeEl({ tag: 'a', href: evilUrl })
    ]
  });

  const authorUpdateId = '1536619833750454999';
  const authorUpdateRow = makeEl({
    tag: 'li',
    id: 'chat-messages-' + THREAD_ID + '-' + authorUpdateId,
    children: [
      makeEl({
        id: 'message-username-' + authorUpdateId,
        children: [makeEl({ tag: 'span', innerText: 'AuthorA', attrs: { role: 'button' } })]
      }),
      makeEl({
        tag: 'time',
        id: 'message-timestamp-' + authorUpdateId,
        dateTime: '2026-12-20T10:00:00.000Z'
      }),
      makeEl({
        id: 'message-content-' + authorUpdateId,
        innerText: '12/20 补丁更新，直接 /下载 即可'
      })
    ]
  });

  const otherReplyId = '1536619833750455111';
  const otherReplyRow = makeEl({
    tag: 'li',
    id: 'chat-messages-' + THREAD_ID + '-' + otherReplyId,
    children: [
      makeEl({
        id: 'message-username-' + otherReplyId,
        children: [makeEl({ tag: 'span', innerText: 'RandomUser', attrs: { role: 'button' } })]
      }),
      makeEl({
        id: 'message-content-' + otherReplyId,
        innerText: '路人回复：感谢分享，顺便问下密码是什么'
      })
    ]
  });

  const botMsgId = '1584262199600480286';
  const listboxEl = makeEl({
    id: 'popout_658',
    attrs: { role: 'listbox' },
    children: [
      makeEl({ attrs: { role: 'option' }, innerText: '版本: 20261217-超极简表格模板V2.5 2026/12/17 · 文件名: template_v25.json' })
    ]
  });
  const botRow = makeEl({
    tag: 'li',
    id: 'chat-messages-' + THREAD_ID + '-' + botMsgId,
    className: 'ephemeralMessage',
    innerText: '只有您才能看到\n版本选择\n请选择下面的资源版本\n第 1 / 1 页 · 共 1 个版本',
    children: [
      makeEl({
        id: 'message-username-' + botMsgId,
        children: [makeEl({ tag: 'span', innerText: 'odysseia-protect', attrs: { role: 'button' } })]
      }),
      makeEl({ tag: 'img', src: BOT_ICON }),
      makeEl({
        id: 'message-accessories-' + botMsgId,
        children: [
          makeEl({
            tag: 'article',
            innerText: '角色卡下载\n版本：20261217-超极简表格模板V2.5\n文件：template_v25.json\n下载链接\n链接具有时效性',
            children: [makeEl({ tag: 'a', href: deliveryFile })]
          }),
          makeEl({
            tag: 'div',
            innerText: '请选择一个资源版本',
            attrs: { role: 'button', 'aria-expanded': 'true', 'aria-controls': 'popout_658' }
          })
        ]
      })
    ]
  });

  const root = makeEl({
    children: [
      makeEl({ tag: 'nav' }),
      firstRow,
      authorUpdateRow,
      otherReplyRow,
      botRow,
      listboxEl
    ]
  });

  const res = runProbe({
    href: THREAD_URL,
    root,
    elementById: { popout_658: listboxEl }
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.actions, 0);
  assert.equal(res.submitted, false);
  assert.equal(res.firstPostMounted, true);
  assert.equal(res.firstAuthor, 'AuthorA');
  assert.equal(res.authorUpdates.length, 1);
  assert.equal(res.authorUpdates[0].messageId, authorUpdateId);

  assert.equal(res.topology.directAttachments.length, 1);
  assert.equal(res.topology.directAttachments[0].attachmentId, '1584262199600480999');
  assert.equal(res.topology.botSlashCommands.length, 1);
  assert.equal(res.topology.botSlashCommands[0].command, '/下载');
  assert.equal(res.topology.gateRequirements.reactionMention, true);
  assert.equal(res.topology.gateRequirements.explicitNoPassword, true);
  assert.equal(res.topology.whitelistedExternalLinks.whitelistedCount, 1);
  assert.equal(res.topology.whitelistedExternalLinks.nonWhitelistedCount, 1);
  assert.deepEqual(res.topology.whitelistedExternalLinks.whitelistedHosts, [['cdn', 'jsdelivr', 'com'].join('.')]);
  assert.deepEqual(res.topology.whitelistedExternalLinks.nonWhitelistedHosts, [['collector', 'evil', 'invalid'].join('.')]);

  assert.equal(res.botPanels.length, 1);
  assert.equal(res.botPanels[0].kind, 'resource_list');
  assert.equal(res.botPanels[0].menuState, 'parsed');
  assert.equal(res.botPanels[0].options.length, 1);
  assert.equal(res.botPanels[0].delivery.status, 'panel_observed');
  assert.equal(res.botPanels[0].delivery.version, '20261217-超极简表格模板V2.5');
});

test('discovery.hints 准确识别“使用/下载命令”等中文后缀写法并维持负向拦截', () => {
  const { hints } = require('../tools/odysseia/v3/discovery.cjs');
  const a = hints('使用/下载命令下载填表提示词和表格模板，没有密码');
  assert.deepEqual(a.commands, ['下载']);
  assert.equal(a.explicitNone, true);

  const b = hints('发送/获取作品指令即可领取');
  assert.deepEqual(b.commands, ['获取作品']);

  const c = hints('已废弃，不要使用/下载命令');
  assert.deepEqual(c.commands, []);
});