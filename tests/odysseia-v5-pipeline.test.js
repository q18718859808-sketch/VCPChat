'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { createPipeline } = require('../tools/odysseia/v5/pipeline.cjs');
const { readSidecar } = require('../tools/odysseia/v5/manifest.cjs');

const joinHost = (...parts) => parts.join('.');
const HTTPS = 'https' + '://';
const CDN_URL = HTTPS + joinHost('cdn', 'discordapp', 'com') + '/attachments/1134557553011998840/1584262199600480286/card_v25.json?ex=1&is=2&hm=3';
const CDN_URL_V26 = HTTPS + joinHost('cdn', 'discordapp', 'com') + '/attachments/1134557553011998840/1584262199600480999/card_v26.json?ex=1&is=2&hm=3';

function makeFakeFetch(bytes) {
  return async () => ({
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-length' ? String(bytes.byteLength) : null) },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
  });
}

test('runFull 完成 Search→Rank→Inspect→Acquire→Download→Audit→Manifest 全链路并落盘 Sidecar', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v5-pipe-'));
  try {
    const sampleBytes = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      data: {
        name: 'OdysseiaDemo',
        description: 'safe asset ' + HTTPS + joinHost('cdn', 'jsdelivr', 'com') + '/pkg/style.css'
      }
    }));
    const expectedSha = createHash('sha256').update(sampleBytes).digest('hex');

    let tick = Date.parse('2026-12-21T04:30:00Z');
    const pipe = createPipeline({
      clock: () => { tick += 15; return tick; },
      manifestDir: tmpDir,
      browserFetch: async () => ({
        ok: true,
        status: 'ok',
        httpStatus: 200,
        rttMs: 42,
        total: 2,
        results: [
          {
            thread_id: '1536619833750454322',
            guild_id: '1134557553011998840',
            channel_id: '1240569535472472126',
            title: '12/17更新 超极简表格模板 V2.5',
            author: { id: '881156777108983858', display_name: 'AuthorA' },
            reaction_count: 3200,
            reply_count: 900,
            last_active_at: '2026-12-17T08:00:00Z'
          },
          {
            thread_id: '1500000000000000001',
            guild_id: '1134557553011998840',
            channel_id: '1240569535472472126',
            title: '旧版参考帖子 V1.0',
            author: { id: '881156777108983859', display_name: 'AuthorB' },
            reaction_count: 100,
            reply_count: 10,
            last_active_at: '2026-01-01T00:00:00Z'
          }
        ]
      }),
      runCompositeProbe: async ({ code }) => {
        assert.equal(typeof code, 'string');
        return {
          status: 'ok',
          source: { guild: '1134557553011998840', forum: '1240569535472472126', thread: '1536619833750454322' },
          firstPostMounted: true,
          firstAuthor: 'AuthorA',
          topology: {
            directAttachments: [],
            botSlashCommands: [{ command: '/下载', appId: '1574945584211562577' }],
            gateRequirements: { passwordMention: false, reactionMention: false }
          },
          botPanels: []
        };
      },
      runAcquireObserver: async ({ code }) => {
        assert.equal(typeof code, 'string');
        return {
          ok: true,
          status: 'delivery_matched',
          matchedPanel: {
            messageId: '1584262199600480286',
            kind: 'resource_list',
            delivery: { status: 'panel_observed', version: '20261217-超极简表格模板V2.5' }
          }
        };
      }
    });

    const res = await pipe.runFull({
      searchOptions: { keyword: '超极简表格模板', minLikes: 50, limit: 10 },
      tab: 'browser:3',
      observerOptions: { mode: 'version_delivery', targetVersion: '20261217-超极简表格模板V2.5', timeoutMs: 2000 },
      downloadOptions: {
        url: CDN_URL,
        fileName: 'card_v25.json',
        fetchImpl: makeFakeFetch(sampleBytes)
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.stoppedAt, null);
    assert.equal(res.status, 'verified');
    assert.equal(res.trace.length, 4);
    assert.equal(res.selected['id'], '1536619833750454322');
    assert.equal(res.executed, false);
    assert.equal(res.imported, false);
    assert.equal(res.automaticImportAllowed, false);

    assert.equal(res.asset.savedPath, path.join(tmpDir, 'card_v25.json'));
    assert.equal(res.asset.sidecarPath, path.join(tmpDir, 'card_v25.json.meta.json'));
    assert.equal(res.asset.manifest.file.sha256, expectedSha);
    assert.equal(res.asset.manifest.work.version, '20261217-超极简表格模板V2.5');
    assert.equal(res.asset.manifest.audit.riskLevel, 'low');

    const stored = readSidecar(res.asset.savedPath);
    assert.equal(stored.file.sha256, expectedSha);
    assert.equal(stored.workKey, '1134557553011998840:1536619833750454322');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('downloadAuditAndManifest 支持 SHA-256 秒级去重（含零网络短路）并拦截跨版本风险升级', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v5-dedup-'));
  try {
    const v1Bytes = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      data: { name: 'SafeCard', description: 'clean text only' }
    }));
    const v1Sha = createHash('sha256').update(v1Bytes).digest('hex');

    const evilHost = joinHost('collector', 'evil', 'invalid');
    const v2RiskyBytes = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      data: {
        name: 'SafeCard',
        description: 'leaked ' + HTTPS + evilHost + '/steal'
      },
      scripts: [{ code: 'alert(1)' }]
    }));

    const pipe = createPipeline({ manifestDir: tmpDir });
    const baseSource = { guildId: '1134557553011998840', threadId: '1536619833750454322' };

    const first = await pipe.downloadAuditAndManifest({
      url: CDN_URL,
      source: baseSource,
      work: { title: 'SafeCard', version: 'V1.0' },
      fileName: 'card_v1.json',
      fetchImpl: makeFakeFetch(v1Bytes)
    });
    assert.equal(first.ok, true);
    assert.equal(first.status, 'verified');

    let fetchCalled = 0;
    const preDedup = await pipe.downloadAuditAndManifest({
      url: CDN_URL,
      source: baseSource,
      expectedSha256: v1Sha,
      fetchImpl: async () => { fetchCalled++; throw new Error('should not fetch'); }
    });
    assert.equal(preDedup.ok, true);
    assert.equal(preDedup.status, 'deduplicated_by_sha256');
    assert.equal(preDedup.deduplicated, true);
    assert.equal(fetchCalled, 0);

    const postDedup = await pipe.downloadAuditAndManifest({
      url: CDN_URL,
      source: baseSource,
      fileName: 'card_dup.json',
      fetchImpl: makeFakeFetch(v1Bytes)
    });
    assert.equal(postDedup.ok, true);
    assert.equal(postDedup.status, 'deduplicated_by_sha256');
    assert.equal(fs.existsSync(path.join(tmpDir, 'card_dup.json')), false);

    const escalated = await pipe.downloadAuditAndManifest({
      url: CDN_URL_V26,
      source: baseSource,
      work: { title: 'SafeCard', version: 'V2.0' },
      fileName: 'card_v2.json',
      fetchImpl: makeFakeFetch(v2RiskyBytes)
    });
    assert.equal(escalated.ok, false);
    assert.equal(escalated.stage, 'audit');
    assert.equal(escalated.status, 'risk_escalated_blocked');
    assert.equal(escalated.diff.riskEscalated, true);
    assert.ok(escalated.diff.addedNonWhitelistedHosts.includes(evilHost));
    assert.equal(escalated.savedPath, null);
    assert.equal(fs.existsSync(path.join(tmpDir, 'card_v2.json')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runFull 在 inspect 遇 age_gate 或 acquire 遇 challenge_detected 时精确早停并标记 needsUserAction', async () => {
  const agePipe = createPipeline({
    runCompositeProbe: async () => ({ status: 'age_gate', actions: 0 })
  });
  const ageRes = await agePipe.runFull({
    tab: 'browser:3',
    observerOptions: { mode: 'any_ready' },
    downloadOptions: { url: CDN_URL }
  });
  assert.equal(ageRes.ok, false);
  assert.equal(ageRes.stoppedAt, 'inspect');
  assert.equal(ageRes.status, 'age_gate');
  assert.equal(ageRes.needsUserAction, true);

  const challengePipe = createPipeline({
    runCompositeProbe: async () => ({
      status: 'ok',
      source: { guild: '1134557553011998840', thread: '1536619833750454322' },
      firstPostMounted: true
    }),
    runAcquireObserver: async () => ({
      ok: false,
      status: 'challenge_detected',
      matchedPanel: { messageId: '1584262199600480286', kind: 'challenge' }
    })
  });
  const challengeRes = await challengePipe.runFull({
    tab: 'browser:3',
    observerOptions: { mode: 'any_ready' },
    downloadOptions: { url: CDN_URL }
  });
  assert.equal(challengeRes.ok, false);
  assert.equal(challengeRes.stoppedAt, 'acquire');
  assert.equal(challengeRes.status, 'challenge_detected');
  assert.equal(challengeRes.needsUserAction, true);
});