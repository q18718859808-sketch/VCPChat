'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { inspectResource } = require('../tools/odysseia/v3/static-assets.cjs');
const { buildManifestRecord, writeSidecar } = require('../tools/odysseia/v5/manifest.cjs');
const {
  buildLocalCatalog,
  evaluateCandidateAgainstCatalog,
  checkCatalogUpdates
} = require('../tools/odysseia/v7/catalog.cjs');
const {
  loadSyncCheckpoint,
  createBatchSyncRunner
} = require('../tools/odysseia/v7/sync.cjs');
const {
  parseCliArgs,
  runCliCommand,
  runVcpPayload,
  main
} = require('../tools/odysseia/v7/cli.cjs');

const GUILD_ID = '1134557553011998840';
const THREAD_A = '1536619833750454322';
const THREAD_B = '1429151492362862683';
const AUTHOR_A = '881156777108983858';

function seedAssetWithSidecar(dir, { fileName, contentObj, threadId, title, author, version, fetchedAt, writeAsset = true }) {
  const buf = Buffer.from(JSON.stringify(contentObj, null, 2), 'utf8');
  const inspection = inspectResource(buf);
  const assetPath = path.join(dir, fileName);
  if (writeAsset) {
    fs.writeFileSync(assetPath, buf);
  }
  const rec = buildManifestRecord({
    source: { guildId: GUILD_ID, threadId },
    work: { title, author, authorId: AUTHOR_A, version },
    file: { fileName, bytes: buf.length, sha256: inspection['sha256'] },
    inspection,
    fetchedAt
  });
  writeSidecar(assetPath, rec);
  return { assetPath, record: rec, inspection };
}

test('catalog.cjs 构建本地台账、支持 SHA-256 跳过与跨版本风险升级拦截，并执行零 DOM 批量巡检', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v7-cat-'));
  try {
    const aV1 = seedAssetWithSidecar(tmpDir, {
      fileName: 'workA-v1.json',
      contentObj: { columns: ['A'], rows: [['1']] },
      threadId: THREAD_A,
      title: '填表提示词 V1',
      author: 'Toshima',
      version: 'V1.0',
      fetchedAt: '2026-12-10T00:00:00.000Z'
    });
    const aV2 = seedAssetWithSidecar(tmpDir, {
      fileName: 'workA-v2.json',
      contentObj: { columns: ['A', 'B'], rows: [['1', '2']] },
      threadId: THREAD_A,
      title: '填表提示词 V2',
      author: 'Toshima',
      version: 'V2.0',
      fetchedAt: '2026-12-15T00:00:00.000Z'
    });
    seedAssetWithSidecar(tmpDir, {
      fileName: 'workB-missing.json',
      contentObj: { columns: ['X'], rows: [['9']] },
      threadId: THREAD_B,
      title: '龙血玄黄',
      author: 'XXX',
      version: 'V1.0',
      fetchedAt: '2026-12-12T00:00:00.000Z',
      writeAsset: false
    });

    const cat = buildLocalCatalog(tmpDir);
    assert.equal(cat.totalRecords, 3);
    assert.equal(cat.uniqueWorks, 2);
    assert.equal(cat.missingAssets, 1);
    assert.equal(cat.hasSha256(aV2.record['file']['sha256']), true);

    const workA = cat.getWork(`${GUILD_ID}:${THREAD_A}`);
    assert.equal(workA.historyCount, 2);
    assert.equal(workA.version, 'V2.0');
    assert.ok(workA.latestDiff);
    assert.equal(workA.latestDiff.riskEscalated, false);

    // SHA-256 重复直接跳过下载
    const dupEval = evaluateCandidateAgainstCatalog(cat, aV1.record);
    assert.equal(dupEval.status, 'duplicate_sha256');
    assert.equal(dupEval.skipDownload, true);
    assert.equal(dupEval.blocked, false);

    // 跨版本新增高危标记拦截
    const riskyBuf = Buffer.from(JSON.stringify({ columns: ['A'], rows: [['<script>alert(1)</script>']] }), 'utf8');
    const riskyInsp = inspectResource(riskyBuf);
    const riskyCand = buildManifestRecord({
      source: { guildId: GUILD_ID, threadId: THREAD_A },
      work: { title: '填表提示词 V3', author: 'Toshima', version: 'V3.0' },
      file: { fileName: 'workA-v3.json', bytes: riskyBuf.length, sha256: riskyInsp['sha256'] },
      inspection: riskyInsp
    });
    const riskEval = evaluateCandidateAgainstCatalog(cat, riskyCand);
    assert.equal(riskEval.status, 'risk_escalated');
    assert.equal(riskEval.blocked, true);

    // 零 DOM 更新巡检：A 有更新、B 无更新
    const fakeIndexApi = {
      async getThread(tid) {
        if (tid === THREAD_A) {
          return {
            ok: true,
            transport: 'api_browser',
            cached: false,
            ['data']: {
              ['id']: THREAD_A,
              guildId: GUILD_ID,
              title: '填表提示词 V2.5',
              author: 'Toshima',
              authorId: AUTHOR_A,
              lastActiveAt: '2026-12-21T09:28:44.964000Z',
              latestUpdate: {
                source_message_at: '2026-12-17T10:01:34.111000Z',
                published_at: '2026-12-17T10:01:43.540531Z'
              }
            }
          };
        }
        return {
          ok: true,
          transport: 'api_browser',
          cached: true,
          ['data']: {
            ['id']: THREAD_B,
            guildId: GUILD_ID,
            title: '龙血玄黄',
            author: 'XXX',
            lastActiveAt: '2026-12-11T00:00:00.000Z'
          }
        };
      }
    };

    const report = await checkCatalogUpdates({ manifestDir: tmpDir, indexApi: fakeIndexApi });
    assert.equal(report.ok, true);
    assert.equal(report.checkedCount, 2);
    assert.equal(report.updatesAvailable, 1);
    assert.equal(report.upToDate, 1);
    const updatedItem = report.items.find(x => x.threadId === THREAD_A);
    assert.ok(updatedItem && updatedItem.reasons.includes('author_update_newer'));
    assert.equal(report.executed, false);
    assert.equal(report.imported, false);

    // 触发 429 冷却时自动跳过后续作品
    const rlApi = {
      async getThread() {
        return { ok: false, status: 'rate_limited', retryAfterSeconds: 12 };
      }
    };
    const rlReport = await checkCatalogUpdates({ manifestDir: tmpDir, indexApi: rlApi });
    assert.equal(rlReport.ok, false);
    assert.equal(rlReport.rateLimited, true);
    assert.equal(rlReport.skippedRateLimit, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sync.cjs 支持单条密码/挑战/风控阻断不中断队列、断点续传与限流预算控制', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v7-sync-'));
  const ckptPath = path.join(tmpDir, 'sync-checkpoint.json');
  try {
    const executedKeys = [];
    const runner = createBatchSyncRunner({
      checkpointPath: ckptPath,
      delayBetweenWorksMs: 0,
      sleep: async () => {}
    });

    const queue = [
      { guildId: GUILD_ID, threadId: '1000000000000000001', title: '作品1' },
      { guildId: GUILD_ID, threadId: '1000000000000000002', title: '密码作品2', passwordMention: true },
      { guildId: GUILD_ID, threadId: '1000000000000000003', title: '挑战作品3' },
      { guildId: GUILD_ID, threadId: '1000000000000000004', title: '作品4' }
    ];

    const pass1 = await runner.runBatch({
      works: queue,
      resume: true,
      processWork: async (item) => {
        executedKeys.push(item.workKey);
        if (item.threadId === '1000000000000000003') {
          return { ok: false, status: 'challenge_detected', needsUserAction: true };
        }
        return { ok: true, status: 'verified', sha256: 'a'.repeat(64) };
      }
    });

    assert.equal(pass1.ok, true);
    assert.equal(pass1.succeededCount, 2);
    assert.equal(pass1.blockedCount, 2);
    assert.equal(pass1.failedCount, 0);
    assert.equal(pass1.executed, false);
    assert.equal(pass1.imported, false);
    assert.equal(pass1.automaticImportAllowed, false);
    assert.deepEqual(executedKeys, [
      `${GUILD_ID}:1000000000000000001`,
      `${GUILD_ID}:1000000000000000003`,
      `${GUILD_ID}:1000000000000000004`
    ]);

    const saved = loadSyncCheckpoint(ckptPath);
    assert.ok(saved['completed'][`${GUILD_ID}:1000000000000000001`]);
    assert.ok(saved['blocked'][`${GUILD_ID}:1000000000000000002`]);
    assert.ok(saved['blocked'][`${GUILD_ID}:1000000000000000003`]);

    // 二次断点续传应跳过已完成的 1 和 4
    const executedPass2 = [];
    const pass2 = await runner.runBatch({
      works: queue,
      resume: true,
      limit: 1,
      processWork: async (item) => {
        executedPass2.push(item.workKey);
        return { ok: true, status: 'verified' };
      }
    });
    assert.equal(pass2.checkpointSkippedCount, 2);
    assert.equal(pass2.blockedCount, 1);
    assert.equal(pass2.deferredCount, 1);
    assert.equal(executedPass2.length, 0);

    // 遇 429 立即让步延迟后续任务
    const rlPass = await runner.runBatch({
      works: [
        { guildId: GUILD_ID, threadId: '2000000000000000001' },
        { guildId: GUILD_ID, threadId: '2000000000000000002' }
      ],
      resume: false,
      processWork: async () => ({ ok: false, status: 'rate_limited' })
    });
    assert.equal(rlPass.rateLimited, true);
    assert.equal(rlPass.deferredCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cli.cjs 覆盖参数解析、catalog/verify/search/thread/probe/check-updates 与 VCP 封装调用', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v7-cli-'));
  try {
    const seeded = seedAssetWithSidecar(tmpDir, {
      fileName: 'sample-card.json',
      contentObj: { columns: ['键'], rows: [['值']] },
      threadId: THREAD_A,
      title: 'CLI 样本',
      author: 'Toshima',
      version: 'V1.0',
      fetchedAt: '2026-12-18T00:00:00.000Z'
    });

    const parsed = parseCliArgs(['search', '-q', '酒馆', '--tags', '扩展,表格', '--limit', '12', '--pretty']);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, 'search');
    assert.equal(parsed.flags['keyword'], '酒馆');
    assert.equal(parsed.flags['tags'], '扩展,表格');
    assert.equal(parsed.flags['pretty'], true);

    const badCmd = parseCliArgs(['nonexistent']);
    assert.equal(badCmd.ok, false);
    assert.equal(badCmd.status, 'unknown_command');

    const helpRes = await runCliCommand(['help']);
    assert.equal(helpRes.ok, true);
    assert.equal(helpRes.command, 'help');

    const catRes = await runCliCommand(['catalog', '--manifest-dir', tmpDir]);
    assert.equal(catRes.ok, true);
    assert.equal(catRes.uniqueWorks, 1);

    const verFileRes = await runCliCommand(['verify', '--file', seeded.assetPath, '--manifest-dir', tmpDir]);
    assert.equal(verFileRes.ok, true);
    assert.equal(verFileRes.status, 'verified');
    assert.equal(verFileRes.riskLevel, 'low');
    assert.equal(verFileRes.catalogCheck.status, 'duplicate_sha256');
    assert.equal(verFileRes.catalogCheck.skipDownload, true);

    const verDirRes = await runCliCommand(['verify', '--manifest-dir', tmpDir]);
    assert.equal(verDirRes.ok, true);
    assert.equal(verDirRes.status, 'catalog_verified');

    const mockIndexApi = {
      async search() {
        return { ok: true, status: 'ok', transport: 'api_browser', total: 1, items: [{ ['id']: THREAD_A, title: 'CLI 样本' }] };
      },
      async getThread(tid) {
        return {
          ok: true,
          status: 'ok',
          transport: 'api_browser',
          ['data']: { ['id']: tid, guildId: GUILD_ID, title: 'CLI 样本 V2', authorId: AUTHOR_A, lastActiveAt: '2026-12-20T00:00:00.000Z' }
        };
      },
      async getSimilarThreads() {
        return { ok: true, status: 'ok', ['data']: { sourceThreadId: THREAD_A, items: [] } };
      },
      async getAuthorProfile(aid) {
        return { ok: true, status: 'ok', ['data']: { ['id']: aid, displayName: 'Toshima' } };
      }
    };
    const mockOrchestrator = {
      indexApi: mockIndexApi,
      async discover() {
        return { ok: true, status: 'ok', transport: 'api_browser', totalCount: 1, ranked: { uniqueCount: 1, items: [{ ['id']: THREAD_A }] }, enrichments: [] };
      },
      async inspectWork() {
        return { ok: true, status: 'ok', tabId: 'browser:3', probe: { status: 'ok', source: { guild: GUILD_ID, thread: THREAD_A } } };
      }
    };

    const searchRes = await runCliCommand(['search', '-q', '样本'], { orchestrator: mockOrchestrator });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.totalCount, 1);

    const threadRes = await runCliCommand(['thread', '--thread-id', THREAD_A, '--similar', '--include-author'], { indexApi: mockIndexApi });
    assert.equal(threadRes.ok, true);
    assert.ok(threadRes.similar);
    assert.equal(threadRes.authorProfile.displayName, 'Toshima');

    const probeRes = await runCliCommand(['probe', '--guild-id', GUILD_ID, '--thread-id', THREAD_A, '--no-navigate'], { orchestrator: mockOrchestrator });
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.tabId, 'browser:3');

    const vcpRes = await runVcpPayload({
      command: 'check-updates',
      manifestDir: tmpDir,
      maxWorks: 10
    }, { indexApi: mockIndexApi });
    assert.equal(vcpRes.status, 'success');
    assert.equal(vcpRes.result.updatesAvailable, 1);

    let captured = '';
    const mainRes = await main(['catalog', '--dir', tmpDir, '--vcp-envelope'], {
      stdout: { write(chunk) { captured += chunk; } }
    });
    assert.equal(mainRes.exitCode, 0);
    const parsedOut = JSON.parse(captured);
    assert.equal(parsedOut.status, 'success');
    assert.equal(parsedOut.result.uniqueWorks, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});