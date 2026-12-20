'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { normalizeDecorative, normalizeForMatch } = require('../tools/odysseia/v2/normalize.cjs');
const channels = require('../tools/odysseia/v2/channels.cjs');

const DISCORD_ORIGIN = 'https://' + 'discord.com';
const FOREIGN_ORIGIN = 'https://' + 'evil-discord.example';

test('Unicode 装饰字归一化覆盖小型大写字母、数学粗体、上标与零宽控制符', () => {
  const cases = [
    ['📔︱ʀᴜʟᴇ', '📔|rule'],
    ['😸︱ᴡᴇʟᴄᴏᴍᴇ', '😸|welcome'],
    ['🤖︱卡区ʙᴏᴛ介绍', '🤖|卡区bot介绍'],
    ['🪓︱预设ᴾʳᵉˢᵉᵗ＆破限ᴶᴮ', '🪓|预设Preset&破限JB'],
    ['🐋︱𝗔𝗜𝗚𝗖资讯', '🐋|AIGC资讯'],
    ['♂️︱男性向-ɴꜱꜰᴡ', '♂️|男性向-nsfw'],
    ['🌱︱ꜱꜰᴡ-ᴀɪ绘图', '🌱|sfw-ai绘图'],
    ['  \u200Brule\u202E\uFEFF  test  ', 'rule test']
  ];
  for (const [raw, expected] of cases) {
    assert.equal(normalizeDecorative(raw), expected);
  }
  assert.equal(normalizeForMatch('📔︱ʀᴜʟᴇ'), '📔|rule');
  assert.equal(normalizeForMatch('🪓︱预设ᴾʳᵉˢᵉᵗ＆破限ᴶᴮ'), '🪓|预设preset&破限jb');
  assert.equal(normalizeDecorative(''), '');
  assert.equal(normalizeDecorative(null), '');
});

function createChannelDom(href, guild) {
  const categoryEl = {
    getAttribute(name) {
      if (name === 'aria-expanded') return 'true';
      if (name === 'aria-label') return '欢迎（类别）';
      return null;
    },
    getClientRects() { return [{ width: 180, height: 24 }]; },
    matches() { return false; },
    innerText: '欢迎'
  };

  const makeLink = (id, ariaLabel) => ({
    getAttribute(name) {
      if (name === 'href') return `/channels/${guild}/${id}`;
      if (name === 'aria-label') return ariaLabel;
      return null;
    },
    getClientRects() { return [{ width: 180, height: 32 }]; },
    matches(sel) { return sel === 'a[href]'; },
    innerText: ariaLabel
  });

  const links = [
    makeLink('1380075942356979843', '📔︱ʀᴜʟᴇ（文字频道）, 年龄限制'),
    makeLink('1234431470773338143', '🤖︱卡区ʙᴏᴛ介绍（文字频道）, 年龄限制, 私密频道（已锁）')
  ];

  const scroller = {
    clientHeight: 500,
    clientWidth: 240,
    scrollHeight: 500,
    scrollTop: 0,
    parentElement: null,
    getBoundingClientRect() { return { left: 0, right: 240, top: 0, bottom: 500 }; },
    querySelectorAll() { return [categoryEl, ...links]; },
    scrollBy() {}
  };

  const nav = {
    getClientRects() { return [{ width: 240, height: 500 }]; },
    querySelector(sel) {
      return sel.includes(`/channels/${guild}/`) ? { parentElement: scroller } : null;
    }
  };
  scroller.parentElement = nav;

  const u = new URL(href);
  return {
    location: { origin: u.origin, pathname: u.pathname, href: u.href },
    innerWidth: 600,
    getComputedStyle(el) {
      return el === scroller ? { overflowY: 'auto', visibility: 'visible' } : { visibility: 'visible' };
    },
    setTimeout(fn) { fn(); return 0; },
    document: {
      querySelectorAll(sel) {
        if (sel === 'nav') return [nav];
        return [];
      }
    }
  };
}

test('channels.cjs 兼容双社区 SPA 线程路由、频道直链并输出 normalizedName', async () => {
  const validRoutes = [
    [`${DISCORD_ORIGIN}/channels/1134557553011998840`, '1134557553011998840'],
    [`${DISCORD_ORIGIN}/channels/1134557553011998840/1240569535472472126`, '1134557553011998840'],
    [`${DISCORD_ORIGIN}/channels/1134557553011998840/1240569535472472126/1536619833750454322`, '1134557553011998840'],
    [`${DISCORD_ORIGIN}/channels/1134557553011998840/1240569535472472126/threads/1536619833750454322`, '1134557553011998840'],
    [`${DISCORD_ORIGIN}/channels/1380075940285124724/1478601254312874024/threads/1583218362769477702`, '1380075940285124724']
  ];

  for (const [href, guild] of validRoutes) {
    const sandbox = createChannelDom(href, guild);
    const result = structuredClone(await vm.runInNewContext(`(async () => { ${channels.code} })()`, sandbox));
    assert.equal(result.status, 'ok', href);
    assert.equal(result.guild, guild);
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].name, '📔︱ʀᴜʟᴇ');
    assert.equal(result.items[0].normalizedName, '📔|rule');
    assert.equal(result.items[0].normalizedCategory, '欢迎');
    assert.equal(result.items[1].normalizedName, '🤖|卡区bot介绍');
  }
});

test('channels.cjs 拒绝私信、非目标社区、伪造域名与畸形线程路径', async () => {
  const invalidRoutes = [
    `${DISCORD_ORIGIN}/channels/@me`,
    `${DISCORD_ORIGIN}/channels/999999999999999999/1240569535472472126/threads/1536619833750454322`,
    `${FOREIGN_ORIGIN}/channels/1134557553011998840/1240569535472472126/threads/1536619833750454322`,
    `${DISCORD_ORIGIN}/channels/1134557553011998840/1240569535472472126/threads/not-a-snowflake`,
    `${DISCORD_ORIGIN}/channels/1134557553011998840/1240569535472472126/threads/1536619833750454322/extra`
  ];

  for (const href of invalidRoutes) {
    const sandbox = createChannelDom(href, '1134557553011998840');
    const result = structuredClone(await vm.runInNewContext(`(async () => { ${channels.code} })()`, sandbox));
    assert.equal(result.status, 'out_of_scope', href);
  }
});