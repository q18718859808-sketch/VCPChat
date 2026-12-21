'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');

const { inspectResource } = require('../tools/odysseia/v3/static-assets.cjs');
const { buildManifestRecord, writeSidecar } = require('../tools/odysseia/v5/manifest.cjs');
const {
  MAX_STDIN_BYTES,
  normalizePluginArgs,
  handleToolRequest,
  runStdio
} = require('../VCPDistributedServer/Plugin/Odysseia/odysseia_plugin.js');

const isArr = Array['isArray'];
const PLUGIN_DIR = path.resolve(__dirname, '../VCPDistributedServer/Plugin/Odysseia');
const PLUGIN_ENTRY = path.join(PLUGIN_DIR, 'odysseia_plugin.js');
const MANIFEST_PATH = path.join(PLUGIN_DIR, 'plugin-manifest.json');
const CONFIG_ENV_PATH = path.join(PLUGIN_DIR, 'config.env');

const GUILD_ID = '1134557553011998840';
const THREAD_A = '1536619833750454322';
const AUTHOR_A = '1261765251267956776';

function seedAssetWithSidecar(dir, { fileName, contentObj, threadId, title, author, version, fetchedAt }) {
  const buf = Buffer.from(JSON.stringify(contentObj, null, 2), 'utf8');
  const inspection = inspectResource(buf);
  const assetPath = path.join(dir, fileName);
  fs.writeFileSync(assetPath, buf);
  const rec = buildManifestRecord({
    source: { guildId: GUILD_ID, threadId },
    work: { title, author, authorId: AUTHOR_A, version },
    file: { fileName, bytes: buf.byteLength, sha256: inspection['sha256'] },
    inspection,
    fetchedAt
  });
  writeSidecar(assetPath, rec);
  return { assetPath, record: rec, inspection };
}

function invokePluginStdio(inputText, extraEnv = {}) {
  const res = spawnSync(process['execPath'], [PLUGIN_ENTRY], {
    cwd: PLUGIN_DIR,
    input: inputText,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15000,
    env: { ...process['env'], ...extraEnv }
  });
  assert.equal(res['error'], undefined);
  assert.equal(res['status'], 0);
  const outLine = String(res['stdout'] || '').trim();
  assert.ok(outLine.startsWith('{') && outLine.endsWith('}'));
  return JSON.parse(outLine);
}

test('plugin-manifest.json 与 config.env 符合 VCP 同步插件加载契约且无凭据泄露', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest['name'], 'Odysseia');
  assert.equal(manifest['pluginType'], 'synchronous');
  assert.equal(manifest['communication']?.['protocol'], 'stdio');
  assert.equal(manifest['entryPoint']?.['type'], 'nodejs');
  assert.equal(manifest['entryPoint']?.['command'], 'node odysseia_plugin.js');

  const invList = manifest['capabilities']?.['invocationCommands'];
  assert.ok(isArr(invList));
  const cmdNames = Array.from(invList, item => item['command']).sort();
  assert.deepEqual(cmdNames, [
    'catalog',
    'check-updates',
    'help',
    'probe',
    'search',
    'thread',
    'verify'
  ]);
  for (const item of invList) {
    assert.equal(typeof item['description'], 'string');
    assert.ok(item['description'].includes('Odysseia'));
  }

  const envText = fs.readFileSync(CONFIG_ENV_PATH, 'utf8');
  assert.ok(envText.includes('ODYSSEIA_DEFAULT_MANIFEST_DIR='));
  assert.doesNotMatch(envText, /DISCORD_TOKEN|PASSWORD\s*=\s*\S+/i);
});

test('normalizePluginArgs 支持指令别名、参数同义词、大小写兼容、元字段剥离与默认台账目录回退', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v8-norm-'));
  try {
    const normSearch = normalizePluginArgs({
      maid: 'Nova',
      tool_name: 'Odysseia',
      ink: 'mark_history',
      COMMAND: 'Query',
      Q: '酒馆助手',
      Tag: '酒馆扩展',
      exclude_tags: '失效',
      Page_Size: '20',
      include_author: 'true',
      bypass_cache: '0'
    }, {});
    assert.equal(normSearch['ok'], true);
    assert.equal(normSearch['command'], 'search');
    assert.equal(normSearch['payload']['keyword'], '酒馆助手');
    assert.equal(normSearch['payload']['tags'], '酒馆扩展');
    assert.equal(normSearch['payload']['excludeTags'], '失效');
    assert.equal(normSearch['payload']['limit'], '20');
    assert.equal(normSearch['payload']['includeAuthor'], true);
    assert.equal(normSearch['payload']['bypassCache'], false);

    const normCatalog = normalizePluginArgs({ action: 'ListCatalog' }, {
      ODYSSEIA_DEFAULT_MANIFEST_DIR: tmpDir
    });
    assert.equal(normCatalog['ok'], true);
    assert.equal(normCatalog['command'], 'catalog');
    assert.equal(normCatalog['payload']['manifestDir'], tmpDir);

    const normRelEnv = normalizePluginArgs({ command: 'catalog' }, {
      ODYSSEIA_DEFAULT_MANIFEST_DIR: 'relative/path'
    });
    assert.equal(normRelEnv['ok'], true);
    assert.equal(normRelEnv['payload']['manifestDir'], undefined);

    const badCmd = normalizePluginArgs({ command: 'delete_everything' }, {});
    assert.equal(badCmd['ok'], false);
    assert.equal(badCmd['status'], 'unknown_command');

    const badObj = normalizePluginArgs(['not-an-object'], {});
    assert.equal(badObj['ok'], false);
    assert.equal(badObj['status'], 'invalid_request_object');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('handleToolRequest 覆盖全指令路由、AI 友好型 content 数组返回与安全边界字段', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v8-route-'));
  try {
    const seeded = seedAssetWithSidecar(tmpDir, {
      fileName: 'template-v25.json',
      contentObj: { columns: ['字段'], rows: [['V8测试']] },
      threadId: THREAD_A,
      title: '填表提示词 V2.5',
      author: 'Toshima',
      version: '20261217--填表提示词',
      fetchedAt: '2026-12-16T00:00:00.000Z'
    });

    const mockIndexApi = {
      async search() {
        return {
          ok: true,
          status: 'ok',
          transport: 'api_browser',
          cached: false,
          total: 1,
          items: [{ ['id']: THREAD_A, title: '填表提示词 V2.5', author: 'Toshima', likes: 353 }]
        };
      },
      async getThread(tid) {
        return {
          ok: true,
          status: 'ok',
          transport: 'api_browser',
          cached: false,
          ['data']: {
            ['id']: tid,
            guildId: GUILD_ID,
            title: '填表提示词 V2.5',
            author: 'Toshima',
            authorId: AUTHOR_A,
            likes: 353,
            replies: 737,
            lastActiveAt: '2026-12-21T09:28:44.964000Z',
            latestUpdate: { source_message_at: '2026-12-17T10:01:34.111000Z' }
          }
        };
      },
      async getSimilarThreads() {
        return { ok: true, status: 'ok', ['data']: { sourceThreadId: THREAD_A, items: [{ ['id']: '1429151492362862683' }] } };
      },
      async getAuthorProfile(aid) {
        return { ok: true, status: 'ok', ['data']: { ['id']: aid, displayName: 'Toshima' } };
      }
    };
    const mockOrchestrator = {
      indexApi: mockIndexApi,
      async discover() {
        return {
          ok: true,
          status: 'ok',
          transport: 'api_browser',
          cached: false,
          fallbackUsed: false,
          totalCount: 1,
          ranked: { uniqueCount: 1, items: [{ ['id']: THREAD_A, title: '填表提示词 V2.5', author: 'Toshima', likes: 353 }] },
          enrichments: []
        };
      },
      async inspectWork() {
        return {
          ok: true,
          status: 'ok',
          tabId: 'browser:3',
          probe: { status: 'ok', firstAuthor: 'Toshima', source: { guild: GUILD_ID, thread: THREAD_A } }
        };
      }
    };

    const assertContentEnvelope = (res, expectedCmd) => {
      assert.equal(res['status'], 'success');
      const content = res['result']?.['content'];
      assert.ok(isArr(content) && content.length === 1);
      assert.equal(content[0]['type'], 'text');
      assert.equal(typeof content[0]['text'], 'string');
      assert.ok(content[0]['text'].length > 10);
      const details = res['result']?.['details'];
      assert.equal(details['command'], expectedCmd);
      assert.equal(details['executed'], false);
      assert.equal(details['imported'], false);
      assert.equal(details['automaticImportAllowed'], false);
    };

    const searchRes = await handleToolRequest({ command: 'search', q: '填表', limit: 5 }, { orchestrator: mockOrchestrator });
    assertContentEnvelope(searchRes, 'search');
    assert.ok(searchRes['result']['content'][0]['text'].includes('填表提示词 V2.5'));

    const threadRes = await handleToolRequest({ command: 'get_thread', thread_id: THREAD_A, similar: 'true', include_author: 'true' }, { indexApi: mockIndexApi });
    assertContentEnvelope(threadRes, 'thread');
    assert.equal(threadRes['result']['details']['authorProfile']['displayName'], 'Toshima');

    const probeRes = await handleToolRequest({ command: 'inspect', guild_id: GUILD_ID, thread_id: THREAD_A, no_navigate: 'true' }, { orchestrator: mockOrchestrator });
    assertContentEnvelope(probeRes, 'probe');
    assert.equal(probeRes['result']['details']['tabId'], 'browser:3');

    const updRes = await handleToolRequest({ command: 'check_updates', dir: tmpDir }, { indexApi: mockIndexApi });
    assertContentEnvelope(updRes, 'check-updates');
    assert.equal(updRes['result']['details']['updatesAvailable'], 1);

    const verRes = await handleToolRequest({ command: 'verify', filePath: seeded['assetPath'], dir: tmpDir }, {});
    assertContentEnvelope(verRes, 'verify');
    assert.equal(verRes['result']['details']['riskLevel'], 'low');
    assert.equal(verRes['result']['details']['catalogCheck']['status'], 'duplicate_sha256');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('错误与越界拦截：独立进程拒绝无桥接 probe、无传输 search/thread、非法 threadId 与超限 stdin', async () => {
  const probeErr = await handleToolRequest({ command: 'probe', guildId: GUILD_ID, threadId: THREAD_A }, {});
  assert.equal(probeErr['status'], 'error');
  assert.equal(probeErr['details']['status'], 'bridge_unavailable');
  assert.ok(probeErr['error'].includes('LoomControllerService'));

  const searchErr = await handleToolRequest({ command: 'search', keyword: '酒馆' }, {});
  assert.equal(searchErr['status'], 'error');
  assert.equal(searchErr['details']['status'], 'index_transport_required');

  const badThreadErr = await handleToolRequest({ command: 'thread', threadId: 'not-a-snowflake' }, {});
  assert.equal(badThreadErr['status'], 'error');
  assert.equal(badThreadErr['details']['status'], 'invalid_thread_id');

  const fakeIn = new EventEmitter();
  let captured = '';
  const runPromise = runStdio({
    stdin: fakeIn,
    stdout: { write(chunk) { captured += chunk; } }
  });
  fakeIn.emit('data', Buffer.alloc(MAX_STDIN_BYTES + 16, 0x61));
  fakeIn.emit('end');
  const oversizeRes = await runPromise;
  assert.equal(oversizeRes['status'], 'error');
  assert.equal(oversizeRes['details']['status'], 'stdin_size_limit_exceeded');
  assert.equal(JSON.parse(captured)['details']['status'], 'stdin_size_limit_exceeded');
});

test('真实 stdio 子进程端到端验收：help / catalog / verify / 错误处理均返回标准 VCP JSON', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v8-stdio-'));
  try {
    const seeded = seedAssetWithSidecar(tmpDir, {
      fileName: 'stdio-sample.json',
      contentObj: { columns: ['A'], rows: [['1']] },
      threadId: THREAD_A,
      title: 'Stdio 样本',
      author: 'Toshima',
      version: 'V1.0',
      fetchedAt: '2026-12-20T00:00:00.000Z'
    });

    const emptyHelp = invokePluginStdio('');
    assert.equal(emptyHelp['status'], 'success');
    assert.equal(emptyHelp['result']['details']['command'], 'help');
    assert.equal(emptyHelp['result']['content'][0]['type'], 'text');

    const catByEnv = invokePluginStdio(JSON.stringify({ command: 'catalog' }), {
      ODYSSEIA_DEFAULT_MANIFEST_DIR: tmpDir
    });
    assert.equal(catByEnv['status'], 'success');
    assert.equal(catByEnv['result']['details']['uniqueWorks'], 1);
    assert.equal(catByEnv['result']['details']['missingAssets'], 0);
    assert.equal(catByEnv['result']['details']['executed'], false);
    assert.equal(catByEnv['result']['details']['imported'], false);

    const verFile = invokePluginStdio(JSON.stringify({
      command: 'verify',
      filePath: seeded['assetPath'],
      manifestDir: tmpDir
    }));
    assert.equal(verFile['status'], 'success');
    assert.equal(verFile['result']['details']['status'], 'verified');
    assert.equal(verFile['result']['details']['riskLevel'], 'low');
    assert.equal(verFile['result']['details']['catalogCheck']['status'], 'duplicate_sha256');

    const probeBlocked = invokePluginStdio(JSON.stringify({
      command: 'probe',
      guildId: GUILD_ID,
      threadId: THREAD_A
    }));
    assert.equal(probeBlocked['status'], 'error');
    assert.equal(probeBlocked['details']['status'], 'bridge_unavailable');

    const badJson = invokePluginStdio('{broken-json');
    assert.equal(badJson['status'], 'error');
    assert.equal(badJson['details']['status'], 'invalid_json_input');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});