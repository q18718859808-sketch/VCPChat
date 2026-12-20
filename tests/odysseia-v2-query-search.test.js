'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { build, check } = require('../tools/odysseia/v2/query.cjs');
const { code } = require('../tools/odysseia/v2/search.cjs');

const DISCORD_BASE = 'https' + '://' + ['discord', 'com'].join('.') + '/channels/1134557553011998840/';
const id = n => (1584174445671481425n + BigInt(n)).toString();

test('query.cjs 支持多标签、排除标签/作者、tagId、回复阈值、日期区间与 5 种排序参数', () => {
  const opts = {
    keyword: '角色卡',
    minLikes: 500,
    minReplies: 20,
    tags: ['奇幻', '长篇', '奇幻'],
    excludeTags: ['机翻'],
    tagIds: ['12', '34'],
    excludeTagIds: ['99'],
    authorIds: ['881156777108983858'],
    excludeAuthorIds: ['1134557553011998840'],
    dateFrom: '2026-01-01',
    dateTo: '2026-12-20',
    sort: 'reaction_desc',
    order: 'asc',
    tagLogic: 'or',
    type: 'booklist',
    channel: '1380075942356979843'
  };
  const built = build(opts);
  assert.equal(
    built.q,
    '$likes:500+$ $replies:20+$ $tag:奇幻$ $tag:长篇$ -$tag:机翻$ $tagid:12$ $tagid:34$ -$tagid:99$ $author:881156777108983858$ -$author:1134557553011998840$ $date:2026-01-01..2026-12-20$ 角色卡'
  );
  const u = new URL(built.url);
  assert.equal(u.searchParams.get('sort'), 'reaction_desc');
  assert.equal(u.searchParams.get('order'), 'asc');
  assert.equal(u.searchParams.get('tag_logic'), 'or');
  assert.equal(u.searchParams.get('type'), 'booklist');
  assert.equal(u.searchParams.get('channel'), '1380075942356979843');
  assert.equal(check(opts, built.url, '角色卡'), 'matched');
  assert.equal(check(opts, built.url.replace('tag_logic=or', 'tag_logic=and'), '角色卡'), 'wrong_query');
});

test('query.cjs 支持无关键词纯筛选检索并自动默认 last_active_desc，同时拦截非法日期与注入', () => {
  const filterOnly = build({ tags: ['酒馆扩展'], excludeTags: ['失效'], dateFrom: '2026-10-01' });
  assert.equal(filterOnly.keyword, '');
  assert.equal(filterOnly.sort, 'last_active_desc');
  assert.equal(filterOnly.q, '$tag:酒馆扩展$ -$tag:失效$ $date:2026-10-01..$');
  assert.equal(check({ tags: ['酒馆扩展'], excludeTags: ['失效'], dateFrom: '2026-10-01' }, filterOnly.url, ''), 'matched');

  assert.throws(() => build({}));
  assert.throws(() => build({ keyword: 'a', sort: 'unknown_sort' }));
  assert.throws(() => build({ keyword: 'a', tagLogic: 'xor' }));
  assert.throws(() => build({ keyword: 'a', dateFrom: '2026-02-30' }));
  assert.throws(() => build({ keyword: 'a', dateFrom: '2026-12-20', dateTo: '2026-12-01' }));
  assert.throws(() => build({ keyword: 'a', excludeTags: ['x$ $likes:1+'] }));
  assert.throws(() => build({ keyword: 'a', tagIds: ['0'] }));
});

test('search.cjs 沙箱支持多标签、排除条件、自定义排序与无关键词纯筛选续读', async () => {
  const script = new vm.Script('(async()=>{\n' + code + '\n})()');
  const built = build({
    tags: ['酒馆扩展', '正则'],
    excludeTags: ['失效'],
    minLikes: 100,
    sort: 'created_desc',
    tagLogic: 'or'
  });
  const sc = { clientWidth: 480, clientHeight: 640, scrollTop: 0, scrollHeight: 640, scrollTo() {} };
  const card = i => ({
    closest: () => sc,
    getAttribute: () => '1',
    querySelectorAll: () => [{ href: DISCORD_BASE + id(i) }],
    querySelector: s => s.includes('aria-label')
      ? { getAttribute: () => s.includes('查看作者') ? '查看作者：Bob' : '预览帖子：扩展样本' + i }
      : null
  });
  const document = {
    body: { innerText: '找到 2 条结果' },
    querySelector: () => ({ value: '' }),
    querySelectorAll: s => s.startsWith('article') ? [card(0), card(1)] : []
  };
  const ctx = vm.createContext({
    location: new URL(built.url),
    document,
    URL,
    setTimeout: fn => fn()
  });
  const res = await script.runInContext(ctx, { timeout: 1000 });
  assert.equal(res.status, 'ok');
  assert.equal(res.unique, 2);
  assert.equal(res.complete, true);
  assert.equal(res.sort, 'created_desc');
  assert.equal(res.tagLogic, 'or');
  assert.deepEqual(structuredClone(res.tokens), ['likes:100+', 'tag:酒馆扩展', 'tag:正则', '-tag:失效']);
});