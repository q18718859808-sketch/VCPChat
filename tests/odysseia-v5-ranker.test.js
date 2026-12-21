'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseCount,
  extractVersion,
  rankItems
} = require('../tools/odysseia/v5/ranker.cjs');

const NOW_MS = Date.parse('2026-12-21T12:00:00Z');

test('parseCount 支持逗号、k 与 w/万 计数格式', () => {
  assert.equal(parseCount(20411), 20411);
  assert.equal(parseCount('5,810'), 5810);
  assert.equal(parseCount('1.2k'), 1200);
  assert.equal(parseCount('2.5万'), 25000);
  assert.equal(parseCount(''), 0);
});

test('extractVersion 正确提取语义版本号与全/短更新日期', () => {
  const a = extractVersion('12/15更新【@naiv2.1.8】龙血玄黄·数据库', NOW_MS);
  assert.deepEqual(a.semver, [2, 1, 8]);
  assert.equal(a.rawDate, '2026-12-15');

  const b = extractVersion('2026.01.16更新1.3.3 聊天记录超级管理器', NOW_MS);
  assert.deepEqual(b.semver, [1, 3, 3]);
  assert.equal(b.rawDate, '2026-01-16');

  const c = extractVersion('【柚月の手机 V1.7.2】【更新12/6】', NOW_MS);
  assert.deepEqual(c.semver, [1, 7, 2]);
  assert.equal(c.rawDate, '2026-12-06');
});

test('rankItems 支持装饰字归一化匹配、同作者多版本去重并保留更高版本', () => {
  const raw = [
    {
      thread_id: '1500166722261356614',
      title: '【10.10更新】柏宝书 v1.0.0 - 轻量记忆插件',
      author: { id: '881156777108983858', display_name: '柏柏' },
      guild_id: '1134557553011998840',
      reaction_count: 1800,
      reply_count: 500,
      last_active_at: '2026-10-10T10:00:00Z'
    },
    {
      thread_id: '1521199799980920832',
      title: '【12.15更新】柏宝书 v2.1.0 - 轻量记忆插件',
      author: { id: '881156777108983858', display_name: '柏柏' },
      guild_id: '1134557553011998840',
      reaction_count: 1500,
      reply_count: 600,
      last_active_at: '2026-12-15T10:00:00Z'
    },
    {
      id: '1429151492362862683',
      title: '📔︱ʀᴜʟᴇ 轻量记忆插件说明',
      author: 'OtherAuthor',
      guild_id: '1380075940285124724',
      likes: '120',
      replies: '10',
      last_active_at: '2026-03-01T00:00:00Z'
    }
  ];

  const ranked = rankItems(raw, { query: 'rule 轻量记忆', nowMs: NOW_MS });
  assert.equal(ranked.inputCount, 3);
  assert.equal(ranked.uniqueCount, 2);
  assert.equal(ranked.collapsedCount, 1);

  const baibao = ranked.items.find(x => x['id'] === '1521199799980920832');
  assert.ok(baibao);
  assert.equal(baibao.duplicateCount, 1);
  assert.deepEqual(baibao.mergedIds, ['1500166722261356614']);

  const ruleDoc = ranked.items.find(x => x['id'] === '1429151492362862683');
  assert.ok(ruleDoc);
  assert.equal(ruleDoc.scoreBreakdown.relevance, 1);
});

test('rankItems 排序结果完全确定，不受输入顺序影响', () => {
  const items = [
    {
      id: '1429151492362862683',
      title: '12/15更新 v2.1.8 龙血玄黄数据库',
      author: 'XXX',
      likes: 20411,
      replies: 819108,
      last_active_at: '2026-12-15T00:00:00Z'
    },
    {
      id: '1296494001406345318',
      title: '酒馆助手',
      author: 'KAKAA',
      likes: 5683,
      replies: 24234,
      last_active_at: '2026-11-01T00:00:00Z'
    },
    {
      id: '1500166722261356614',
      title: '6/22 更新 v4.05 世界书缓存优化器',
      author: 'kousakayou',
      likes: 5810,
      replies: 6099,
      last_active_at: '2026-06-22T00:00:00Z'
    }
  ];

  const a = rankItems(items, { query: '数据库', nowMs: NOW_MS });
  const b = rankItems([...items].reverse(), { query: '数据库', nowMs: NOW_MS });
  assert.deepEqual(
    Array.from(a.items, x => x['id']),
    Array.from(b.items, x => x['id'])
  );
  assert.equal(a.items[0]['id'], '1429151492362862683');
});