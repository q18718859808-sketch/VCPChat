'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const {
  selectReusableTab,
  createLoomBridge,
  DISCORD_ORIGIN,
  INDEX_ORIGIN
} = require('../tools/odysseia/v6/loom-bridge.cjs');
const { createOdysseiaV6Orchestrator } = require('../tools/odysseia/v6/orchestrator.cjs');
const { readSidecar } = require('../tools/odysseia/v5/manifest.cjs');

const joinHost = (...parts) => parts.join('.');
const HTTPS = 'https' + '://';
const CDN_URL = HTTPS + joinHost('cdn', 'discordapp', 'com') + '/attachments/1134557553011998840/1584262199600480286/orch_v6.json?ex=1&is=2&hm=3';

function wrapIsolatedResult(tabId, value) {
  return {
    details: {
      command: 'ExecuteAction',
      appId: 'vcpchat-browser',
      targetId: tabId,
      actionId: 'execute_script',
      response: {
        status: 'success',
        code: 'SCRIPT_RESULT_RETURNED',
        result: {
          code: 'SCRIPT_RESULT_RETURNED',
          details: {
            executionWorld: 'ISOLATED',
            resultPresent: true,
            resultType: 'object'
          },
          result: value
        }
      }
    }
  };
}

test('selectReusableTab 强制跳过 waiting 人工协助锁标签（如 browser:10），优先复用匹配域的活跃标签', () => {
  const tabs = [
    {
      id: 'browser:10',
      url: DISCORD_ORIGIN + '/channels/1134557553011998840/1240569535472472126',
      active: true,
      assistance: { status: 'waiting', requestId: 'lock-1' }
    },
    {
      id: 'browser:3',
      url: DISCORD_ORIGIN + '/channels/1380075940285124724/1380075942356979843',
      active: false,
      assistance: null
    },
    {
      id: 'browser:5',
      url: INDEX_ORIGIN + '/search?q=test',
      active: false,
      assistance: null
    }
  ];

  const disc = selectReusableTab(tabs, 'discord');
  assert.ok(disc);
  assert.equal(disc.tabId, 'browser:3');

  const idx = selectReusableTab(tabs, 'index');
  assert.ok(idx);
  assert.equal(idx.tabId, 'browser:5');

  const lockedOnly = selectReusableTab([tabs[0]], 'discord');
  assert.equal(lockedOnly, null);
});

test('loom-bridge 串行锁防止并发竞态、条件激活消除重复 target_activate 且拦截越界导航', async () => {
  let inFlight = 0;
  let maxConcurrent = 0;
  let activateCalls = 0;
  const order = [];

  const controller = {
    async processToolCall(req) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      order.push(req.command + ':' + (req.targetId || ''));
      await new Promise(r => setTimeout(r, 10));
      inFlight--;

      if (req.command === 'target_activate') {
        activateCalls++;
        return { details: { response: { status: 'success' } } };
      }
      if (req.command === 'execute_script') {
        return wrapIsolatedResult(req.targetId, { ok: true, echo: req.code.slice(0, 12) });
      }
      return { details: { response: { result: { tabs: [] } } } };
    }
  };

  const bridge = createLoomBridge({ controller, activateWaitMs: 0, sleep: async () => {} });

  const [r1, r2] = await Promise.all([
    bridge.executeIsolated('browser:3', 'return { a: 1 };', { activateIfNeeded: true }),
    bridge.executeIsolated('browser:3', 'return { b: 2 };', { activateIfNeeded: true })
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r1.activated, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.activated, false);
  assert.equal(maxConcurrent, 1);
  assert.equal(activateCalls, 1);

  const badNav = await bridge.navigateInTab('browser:3', HTTPS + joinHost('evil', 'example', 'invalid') + '/x', { kind: 'discord' });
  assert.equal(badNav.ok, false);
  assert.equal(badNav.status, 'disallowed_navigation_url');
});

test('orchestrator 跑通 discover(含详情预检) → navigate+早退重试 → single-hop probe → observer → 单次零重下落盘全链路', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v6-orch-'));
  try {
    const assetBytes = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      ['data']: { name: 'OrchV6', description: 'verified asset' }
    }));
    const expectedSha = createHash('sha256').update(assetBytes).digest('hex');

    let probeAttempts = 0;
    let downloadFetchCalls = 0;
    let navCount = 0;

    const controller = {
      async processToolCall(req) {
        if (req.command === 'list_tabs') {
          return {
            details: {
              response: {
                result: {
                  tabs: [
                    { id: 'browser:5', url: INDEX_ORIGIN + '/search', active: false, assistance: null },
                    { id: 'browser:3', url: DISCORD_ORIGIN + '/channels/1134557553011998840/1240569535472472126', active: true, assistance: null },
                    { id: 'browser:10', url: DISCORD_ORIGIN + '/channels/1134557553011998840/1240569535472472126', active: false, assistance: { status: 'waiting' } }
                  ]
                }
              }
            }
          };
        }
        if (req.command === 'target_activate') {
          return { details: { response: { status: 'success' } } };
        }
        if (req.command === 'execute_script') {
          if (req.targetId === 'browser:5') {
            if (req.code.includes('/v1/search/thread/')) {
              return wrapIsolatedResult('browser:5', {
                ok: true,
                status: 'ok',
                httpStatus: 200,
                rttMs: 42,
                ['data']: {
                  thread_id: '1536619833750454322',
                  guild_id: '1134557553011998840',
                  title: '12/17更新 超极简表格模板 V2.5',
                  reaction_count: 3500
                }
              });
            }
            return wrapIsolatedResult('browser:5', {
              ok: true,
              status: 'ok',
              httpStatus: 200,
              rttMs: 85,
              total: 1,
              results: [{
                thread_id: '1536619833750454322',
                guild_id: '1134557553011998840',
                channel_id: '1240569535472472126',
                title: '12/17更新 超极简表格模板 V2.5',
                author: { id: '881156777108983858', display_name: 'AuthorA' },
                reaction_count: 3500,
                reply_count: 900,
                last_active_at: '2026-12-17T08:00:00Z'
              }]
            });
          }
          if (req.targetId === 'browser:3') {
            if (req.code.startsWith('location.assign(')) {
              navCount++;
              return wrapIsolatedResult('browser:3', { navigated: true });
            }
            if (req.code.includes('MutationObserver')) {
              return wrapIsolatedResult('browser:3', {
                ok: true,
                status: 'delivery_matched',
                matchedPanel: {
                  messageId: '1584262199600480286',
                  kind: 'resource_list',
                  ['delivery']: { status: 'panel_observed', version: '20261217-超极简表格模板V2.5' }
                }
              });
            }
            probeAttempts++;
            if (probeAttempts === 1) {
              return wrapIsolatedResult('browser:3', { status: 'loading', actions: 0 });
            }
            return wrapIsolatedResult('browser:3', {
              status: 'ok',
              source: { guild: '1134557553011998840', forum: null, thread: '1536619833750454322' },
              firstPostMounted: true,
              firstAuthor: 'AuthorA',
              actions: 0
            });
          }
        }
        throw new Error('unexpected call: ' + req.command);
      }
    };

    const orch = createOdysseiaV6Orchestrator({
      controller,
      manifestDir: tmpDir,
      activateWaitMs: 0,
      sleep: async () => {},
      fetchImpl: async () => {
        downloadFetchCalls++;
        return {
          status: 200,
          headers: { get: () => String(assetBytes.byteLength) },
          async arrayBuffer() {
            return assetBytes.buffer.slice(assetBytes.byteOffset, assetBytes.byteOffset + assetBytes.byteLength);
          }
        };
      }
    });

    const wf = await orch.runWorkflow({
      searchOptions: { keyword: '超极简表格模板', limit: 5 },
      enrichTopK: 1,
      waitAfterNavigateMs: 0,
      retryDelayMs: 0,
      observerOptions: { mode: 'version_delivery', targetVersion: '20261217-超极简表格模板V2.5', timeoutMs: 1000 },
      downloadOptions: { url: CDN_URL, fileName: 'orch_v6.json' }
    });

    assert.equal(wf.ok, true);
    assert.equal(wf.status, 'verified');
    assert.equal(navCount, 1);
    assert.equal(probeAttempts, 2);
    assert.equal(downloadFetchCalls, 1);
    assert.equal(wf.discovery.enrichments.length, 1);
    assert.equal(wf.asset.networkRequests, 1);
    assert.equal(wf.asset.savedPath, path.join(tmpDir, 'orch_v6.json'));
    assert.equal(readSidecar(wf.asset.savedPath).file.sha256, expectedSha);
    assert.equal(wf.executed, false);
    assert.equal(wf.imported, false);
    assert.equal(wf.automaticImportAllowed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});