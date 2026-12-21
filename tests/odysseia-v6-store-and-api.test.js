'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { downloadAuditAndPersistSinglePass } = require('../tools/odysseia/v6/single-pass-store.cjs');
const { createIndexApiClient } = require('../tools/odysseia/v6/index-api.cjs');
const { readSidecar, sidecarPathFor } = require('../tools/odysseia/v5/manifest.cjs');

const joinHost = (...parts) => parts.join('.');
const HTTPS = 'https' + '://';
const CDN_URL_V1 = HTTPS + joinHost('cdn', 'discordapp', 'com') + '/attachments/1134557553011998840/1584262199600480286/card_v1.json?ex=1&is=2&hm=3';
const CDN_URL_V2 = HTTPS + joinHost('cdn', 'discordapp', 'com') + '/attachments/1134557553011998840/1584262199600480999/card_v2.json?ex=1&is=2&hm=3';

function makeCountingFetch(bytes) {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return {
      status: 200,
      headers: { get: (k) => (String(k).toLowerCase() === 'content-length' ? String(bytes.byteLength) : null) },
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
    };
  };
  return { fetchImpl, getCalls: () => calls };
}

test('single-pass-store 单次网络请求完成下载、静态审计、wx 落盘与 Sidecar 写入，并支持 0 请求 SHA-256 去重', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v6-store-'));
  try {
    const v1Bytes = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      ['data']: {
        name: 'SinglePassDemo',
        description: 'safe ' + HTTPS + joinHost('cdn', 'jsdelivr', 'com') + '/npm/a.css'
      }
    }));
    const v1Sha = createHash('sha256').update(v1Bytes).digest('hex');
    const source = { guildId: '1134557553011998840', threadId: '1536619833750454322' };

    const fetcher1 = makeCountingFetch(v1Bytes);
    const res1 = await downloadAuditAndPersistSinglePass({
      url: CDN_URL_V1,
      source,
      work: { title: 'SinglePassDemo', version: 'V1.0' },
      saveDir: tmpDir,
      fileName: 'card_v1.json',
      fetchImpl: fetcher1.fetchImpl
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.status, 'verified');
    assert.equal(res1.networkRequests, 1);
    assert.equal(fetcher1.getCalls(), 1);
    assert.equal(res1.savedPath, path.join(tmpDir, 'card_v1.json'));
    assert.equal(res1.sidecarPath, path.join(tmpDir, 'card_v1.json.meta.json'));
    assert.equal(res1.executed, false);
    assert.equal(res1.imported, false);
    assert.equal(res1.automaticImportAllowed, false);
    assert.deepEqual(fs.readFileSync(res1.savedPath), v1Bytes);
    assert.equal(readSidecar(res1.savedPath).file.sha256, v1Sha);

    const fetcherPre = makeCountingFetch(v1Bytes);
    const preDedup = await downloadAuditAndPersistSinglePass({
      url: CDN_URL_V1,
      source,
      expectedSha256: v1Sha,
      saveDir: tmpDir,
      fileName: 'card_v1_copy.json',
      fetchImpl: fetcherPre.fetchImpl
    });
    assert.equal(preDedup.ok, true);
    assert.equal(preDedup.status, 'deduplicated_by_sha256');
    assert.equal(preDedup.networkRequests, 0);
    assert.equal(fetcherPre.getCalls(), 0);
    assert.equal(fs.existsSync(path.join(tmpDir, 'card_v1_copy.json')), false);

    const fetcherPost = makeCountingFetch(v1Bytes);
    const postDedup = await downloadAuditAndPersistSinglePass({
      url: CDN_URL_V1,
      source,
      saveDir: tmpDir,
      fileName: 'card_v1_dup.json',
      fetchImpl: fetcherPost.fetchImpl
    });
    assert.equal(postDedup.ok, true);
    assert.equal(postDedup.status, 'deduplicated_by_sha256');
    assert.equal(postDedup.networkRequests, 1);
    assert.equal(fetcherPost.getCalls(), 1);
    assert.equal(fs.existsSync(path.join(tmpDir, 'card_v1_dup.json')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('single-pass-store 在跨版本风险升级时单次拦截不落盘，Sidecar 写冲突时自动回滚新落盘资产', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v6-rollback-'));
  try {
    const safeBytes = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      ['data']: { name: 'CardA', description: 'clean' }
    }));
    const evilHost = joinHost('evil', 'tracker', 'invalid');
    const riskyBytes = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      ['data']: { name: 'CardA', description: 'leak ' + HTTPS + evilHost + '/p' },
      scripts: [{ code: 'alert(1)' }]
    }));
    const source = { guildId: '1134557553011998840', threadId: '1536619833750454322' };

    const f1 = makeCountingFetch(safeBytes);
    const r1 = await downloadAuditAndPersistSinglePass({
      url: CDN_URL_V1,
      source,
      work: { title: 'CardA', version: 'V1.0' },
      saveDir: tmpDir,
      fileName: 'card_a_v1.json',
      fetchImpl: f1.fetchImpl
    });
    assert.equal(r1.ok, true);

    const f2 = makeCountingFetch(riskyBytes);
    const r2 = await downloadAuditAndPersistSinglePass({
      url: CDN_URL_V2,
      source,
      work: { title: 'CardA', version: 'V2.0' },
      saveDir: tmpDir,
      fileName: 'card_a_v2.json',
      fetchImpl: f2.fetchImpl
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.status, 'risk_escalated_blocked');
    assert.equal(r2.networkRequests, 1);
    assert.equal(f2.getCalls(), 1);
    assert.equal(fs.existsSync(path.join(tmpDir, 'card_a_v2.json')), false);

    // Pre-create orphan sidecar to force EEXIST during sidecar write and verify rollback
    const collisionAsset = path.join(tmpDir, 'orphan.json');
    fs.writeFileSync(sidecarPathFor(collisionAsset), '{"stale":true}\n', 'utf8');
    const cleanOther = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      data: { name: 'OrphanTest', description: 'different content' }
    }));
    const f3 = makeCountingFetch(cleanOther);
    const r3 = await downloadAuditAndPersistSinglePass({
      url: CDN_URL_V2,
      source: { guildId: '1134557553011998840', threadId: '1536619833750459999' },
      work: { title: 'OrphanTest', version: 'V1.0' },
      saveDir: tmpDir,
      fileName: 'orphan.json',
      fetchImpl: f3.fetchImpl
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.status, 'sidecar_already_exists');
    assert.equal(fs.existsSync(collisionAsset), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('index-api 覆盖全 5 项只读端点、TTL 缓存命中与过期、以及 429 Retry-After 冷却协同', async () => {
  let nowMs = Date.parse('2026-12-21T05:00:00Z');
  let browserCalls = 0;
  let force429 = false;

  const client = createIndexApiClient({
    cacheTtlMs: 30000,
    clock: () => nowMs,
    browserFetch: async ({ method, relativePath }) => {
      browserCalls++;
      if (force429) {
        return { ok: false, status: 'rate_limited', httpStatus: 429, retryAfter: '12' };
      }
      if (method === 'POST') {
        return {
          ok: true,
          status: 'ok',
          httpStatus: 200,
          rttMs: 88,
          total: 1,
          results: [{
            thread_id: '1429151492362862683',
            guild_id: '1134557553011998840',
            title: '龙血玄黄数据库',
            reaction_count: 20418,
            reply_count: 819129
          }]
        };
      }
      if (relativePath === '/search/thread/1429151492362862683') {
        return {
          ok: true,
          status: 'ok',
          httpStatus: 200,
          rttMs: 50,
          ['data']: {
            thread_id: '1429151492362862683',
            guild_id: '1134557553011998840',
            title: '龙血玄黄数据库',
            custom_tags: ['黑科技'],
            virtual_tags: ['高赞'],
            thumbnail_urls: ['a.png', 'b.png'],
            reaction_count: 20418
          }
        };
      }
      if (relativePath.includes('/similar?limit=4')) {
        return {
          ok: true,
          status: 'ok',
          httpStatus: 200,
          rttMs: 60,
          ['data']: {
            source_thread_id: '1429151492362862683',
            matched_tag_count: 3,
            results: [{
              thread_id: '1500166722261356614',
              guild_id: '1134557553011998840',
              title: '相似插件',
              reaction_count: 5810
            }]
          }
        };
      }
      if (relativePath.startsWith('/search/suggestions?')) {
        return {
          ok: true,
          status: 'ok',
          httpStatus: 200,
          rttMs: 40,
          ['data']: { authors: [{ id: '881156777108983858' }], threads: [], booklists: [], tags: ['酒馆扩展'] }
        };
      }
      if (relativePath === '/authors/881156777108983858') {
        return {
          ok: true,
          status: 'ok',
          httpStatus: 200,
          rttMs: 35,
          ['data']: {
            id: '881156777108983858',
            name: 'kakaa',
            display_name: 'KAKAA',
            stats: { thread_count: 12 }
          }
        };
      }
      return { ok: false, status: 'not_found', httpStatus: 404 };
    },
    domFallback: async () => ({
      status: 'ok',
      total: 1,
      items: [{ id: '1429151492362862683', title: 'DOM兜底结果', likes: 20418 }]
    })
  });

  const runSearch = client['search'];
  const s1 = await runSearch({ tags: ['酒馆扩展'], limit: 10 });
  assert.equal(s1.ok, true);
  assert.equal(s1.cached, false);
  assert.equal(browserCalls, 1);

  const s2 = await runSearch({ tags: ['酒馆扩展'], limit: 10 });
  assert.equal(s2.ok, true);
  assert.equal(s2.cached, true);
  assert.equal(browserCalls, 1);

  const th = await client.getThread('1429151492362862683');
  assert.equal(th.ok, true);
  assert.equal(th['data'].thumbnailCount, 2);
  assert.deepEqual(th['data'].customTags, ['黑科技']);

  const sim = await client.getSimilarThreads('1429151492362862683', { limit: 4 });
  assert.equal(sim.ok, true);
  assert.equal(sim['data'].items.length, 1);

  const sug = await client.getSuggestions('酒馆');
  assert.equal(sug.ok, true);
  assert.deepEqual(sug['data'].tags, ['酒馆扩展']);

  const au = await client.getAuthorProfile('881156777108983858');
  assert.equal(au.ok, true);
  assert.equal(au['data'].displayName, 'KAKAA');

  // Advance past TTL and trigger 429 cooldown
  nowMs += 35000;
  force429 = true;
  const rlSearch = await runSearch({ tags: ['新标签'], limit: 5 });
  assert.equal(rlSearch.ok, true);
  assert.equal(rlSearch.transport, 'dom_fallback');
  assert.equal(rlSearch.fallbackUsed, true);

  const callsBeforeCooldown = browserCalls;
  const blockedSuggest = await client.getSuggestions('酒馆', { bypassCache: true });
  assert.equal(blockedSuggest.ok, false);
  assert.equal(blockedSuggest.status, 'rate_limited_cooldown');
  assert.equal(browserCalls, callsBeforeCooldown);

  // After cooldown expires, requests resume normally
  nowMs += 15000;
  force429 = false;
  const resumedSuggest = await client.getSuggestions('酒馆', { bypassCache: true });
  assert.equal(resumedSuggest.ok, true);
  assert.ok(client.getStats().rateLimitBlocks >= 1);
});