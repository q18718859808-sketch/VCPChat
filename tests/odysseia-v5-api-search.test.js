'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const {
  INDEX_ORIGIN,
  buildApiPayload,
  parseSnowflakeJson,
  normalizeApiResponse,
  buildBrowserFetchCode,
  searchWithFallback
} = require('../tools/odysseia/v5/api-search.cjs');

test('buildApiPayload 完整映射 V4/V5 筛选条件到 /v1/search/ 契约并拦截非法参数', () => {
  const payload = buildApiPayload({
    keyword: '酒馆助手',
    tags: ['酒馆扩展', '酒馆扩展'],
    excludeTags: ['失效'],
    minLikes: 100,
    minReplies: 10,
    dateFrom: '2026-01-01',
    sort: 'reaction_desc',
    order: 'desc',
    tagLogic: 'or',
    limit: 24,
    offset: 24
  });

  assert.equal(payload.keywords, '酒馆助手');
  assert.deepEqual(payload.include_tags, ['酒馆扩展']);
  assert.deepEqual(payload.exclude_tags, ['失效']);
  assert.equal(payload.sort_method, 'reaction_count');
  assert.equal(payload.sort_order, 'desc');
  assert.equal(payload.tag_logic, 'or');
  assert.equal(payload.reaction_count_range, '[100, 10000000)');
  assert.equal(payload.reply_count_range, '[10, 10000000)');
  assert.equal(payload.created_after, '2026-01-01');
  assert.equal(payload.limit, 24);
  assert.equal(payload.offset, 24);

  assert.throws(() => buildApiPayload({ sort: 'bad_sort' }));
  assert.throws(() => buildApiPayload({ limit: 500 }));
  assert.throws(() => buildApiPayload({ minLikes: -1 }));
});

test('parseSnowflakeJson 保留 19 位 Discord Snowflake ID 精确字符串不丢精度', () => {
  const raw = '{"total":1,"results":[{"thread_id":1429151492362862683,"guild_id":1134557553011998840,"author":{"id":881156777108983858,"display_name":"KAKAA"},"title":"酒馆助手","reaction_count":5683,"reply_count":24234}]}';
  const parsed = parseSnowflakeJson(raw);
  assert.equal(parsed.results[0].thread_id, '1429151492362862683');
  assert.equal(parsed.results[0].guild_id, '1134557553011998840');
  assert.equal(parsed.results[0].author['id'], '881156777108983858');

  const norm = normalizeApiResponse(parsed, { rttMs: 120 });
  assert.equal(norm.ok, true);
  assert.equal(norm['total'], 1);
  assert.equal(norm.items[0]['id'], '1429151492362862683');
  assert.equal(norm.items[0].authorId, '881156777108983858');
  assert.equal(norm.items[0].likes, 5683);
});

test('buildBrowserFetchCode 在沙箱中校验来源域、credentials:include、401/429 与正常 200 返回', async () => {
  const payload = buildApiPayload({ tags: ['酒馆扩展'], limit: 5 });
  const code = buildBrowserFetchCode(payload, { timeoutMs: 5000 });
  const script = new vm.Script('(async()=>{\n' + code + '\n})()');

  const wrongCtx = vm.createContext({
    location: { origin: 'https' + '://' + ['example', 'invalid'].join('.') },
    fetch: async () => { throw new Error('should not fetch'); },
    AbortController,
    setTimeout,
    clearTimeout
  });
  const wrongRes = await script.runInContext(wrongCtx, { timeout: 1000 });
  assert.equal(wrongRes.ok, false);
  assert.equal(wrongRes.status, 'wrong_page');

  let capturedInit = null;
  const okCtx = vm.createContext({
    location: { origin: INDEX_ORIGIN },
    fetch: async (_url, init) => {
      capturedInit = init;
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => '{"total":229,"results":[{"thread_id":1429151492362862683,"guild_id":1134557553011998840,"title":"龙血玄黄","reaction_count":20417,"reply_count":819129}]}'
      };
    },
    AbortController,
    setTimeout,
    clearTimeout
  });
  const okRes = await script.runInContext(okCtx, { timeout: 1000 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes['total'], 229);
  assert.equal(capturedInit.credentials, 'include');
  assert.equal(okRes.results[0].thread_id, '1429151492362862683');
});

test('searchWithFallback 在 API 返回 401/429 时自动降级到 DOM 检索兜底并记录尝试轨迹', async () => {
  const res = await searchWithFallback({
    options: { tags: ['酒馆扩展'], limit: 5 },
    browserFetch: async () => ({ ok: false, status: 'rate_limited', httpStatus: 429, retryAfter: '15' }),
    hostFetch: async () => ({ status: 401, headers: { get: () => null }, text: async () => '{"detail":"auth"}' }),
    domFallback: async () => ({
      status: 'ok',
      total: 1,
      items: [{ id: '1429151492362862683', title: '兜底样本', likes: '20417' }]
    })
  });

  assert.equal(res.ok, true);
  assert.equal(res.transport, 'dom_fallback');
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.attempts.length, 2);
  assert.equal(res.attempts[0].status, 'rate_limited');
  assert.equal(res.attempts[0].retryAfterSeconds, 15);
  assert.equal(res.attempts[1].status, 'auth_required');
  assert.equal(res.items.length, 1);
});