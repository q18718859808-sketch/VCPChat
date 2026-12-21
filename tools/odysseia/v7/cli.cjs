'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { inspectResource } = require('../v3/static-assets.cjs');
const { classifyRisk, buildManifestRecord } = require('../v5/manifest.cjs');
const { createIndexApiClient } = require('../v6/index-api.cjs');
const { createOdysseiaV6Orchestrator } = require('../v6/orchestrator.cjs');
const {
  buildLocalCatalog,
  evaluateCandidateAgainstCatalog,
  checkCatalogUpdates
} = require('./catalog.cjs');

const ALLOWED_CLI_COMMANDS = Object.freeze([
  'search',
  'thread',
  'probe',
  'catalog',
  'check-updates',
  'verify',
  'help'
]);

const ALLOWED_COMMAND_SET = Object.freeze(new Set(ALLOWED_CLI_COMMANDS));
const MAX_VERIFY_FILE_BYTES = 64 * 1024 * 1024;
const SNOWFLAKE_RE = /^\d{17,20}$/;

const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];
const isAbsPath = path['isAbsolute'];
const getNow = () => Date['now']();

const BOOLEAN_FLAGS = Object.freeze(new Set([
  'pretty',
  'bypass-cache',
  'include-author',
  'similar',
  'no-navigate',
  'help',
  'vcp-envelope'
]));

function parseCsvList(val) {
  if (typeof val !== 'string' || !val.trim()) return [];
  return val.split(',').map(s => s.trim()).filter(Boolean);
}

function parsePositiveInt(val, fallback = null, max = 500) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!isSafeInt(n) || n <= 0) return null;
  return Math.min(n, max);
}

function parseNonNegativeInt(val, fallback = null, max = 10000) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!isSafeInt(n) || n < 0) return null;
  return Math.min(n, max);
}

function parseCliArgs(argv) {
  const tokens = isArr(argv) ? Array.from(argv, x => String(x)) : [];
  if (tokens.length === 0) {
    return { ok: true, command: 'help', flags: {}, positional: [] };
  }

  let command = null;
  const flags = {};
  const positional = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '-h' || tok === '--help') {
      flags['help'] = true;
      continue;
    }
    if (tok === '-q') {
      const next = tokens[i + 1];
      if (next === undefined || next.startsWith('--')) {
        return { ok: false, status: 'missing_flag_value', flag: '-q' };
      }
      flags['keyword'] = next;
      i++;
      continue;
    }
    if (tok.startsWith('--')) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 2) {
        const key = tok.slice(2, eqIdx).trim();
        const val = tok.slice(eqIdx + 1);
        flags[key] = BOOLEAN_FLAGS.has(key) ? (val !== 'false' && val !== '0') : val;
        continue;
      }
      const key = tok.slice(2).trim();
      if (!key) return { ok: false, status: 'invalid_flag', flag: tok };
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = tokens[i + 1];
      if (next === undefined || next.startsWith('--')) {
        return { ok: false, status: 'missing_flag_value', flag: '--' + key };
      }
      flags[key] = next;
      i++;
      continue;
    }
    if (!command) {
      command = tok.trim().toLowerCase();
    } else {
      positional.push(tok);
    }
  }

  if (flags['help'] && !command) {
    return { ok: true, command: 'help', flags, positional };
  }
  if (!command || !ALLOWED_COMMAND_SET.has(command)) {
    return { ok: false, status: 'unknown_command', command: command || null, allowed: ALLOWED_CLI_COMMANDS };
  }
  return { ok: true, command, flags, positional };
}

function buildSafetyFooter() {
  return {
    executed: false,
    imported: false,
    automaticImportAllowed: false
  };
}

function buildHelpPayload() {
  return {
    ok: true,
    command: 'help',
    commands: {
      search: '检索并重排索引站作品（--keyword/-q, --tags, --exclude-tags, --author, --sort, --limit, --offset, --enrich-top-k, --include-author, --bypass-cache）',
      thread: '读取单个作品详情与相似/作者信息（--thread-id, --similar, --limit, --include-author, --bypass-cache）',
      probe: '单跳只读探测 Discord 作品帖（--thread-url 或 --guild-id + --thread-id, --tab, --no-navigate）',
      catalog: '扫描本地 Sidecar .meta.json 构建作品台账摘要（--manifest-dir / --dir）',
      'check-updates': '基于本地台账复用索引站只读端点零 DOM 批量检测更新（--manifest-dir / --dir, --work-keys, --max-works, --include-author, --bypass-cache）',
      verify: '离线静态安全校验单个资产文件或校验台账目录完整性（--file, --manifest-dir / --dir）'
    },
    globalFlags: ['--pretty', '--vcp-envelope', '--help'],
    ...buildSafetyFooter()
  };
}

function resolveRuntimeDeps(deps = {}) {
  const clock = typeof deps['clock'] === 'function' ? deps['clock'] : getNow;
  let orchestrator = deps['orchestrator'] || null;
  let indexApi = deps['indexApi'] || (orchestrator ? orchestrator['indexApi'] : null) || null;

  if (!orchestrator && (deps['controller'] || deps['bridge'])) {
    orchestrator = createOdysseiaV6Orchestrator({
      controller: deps['controller'] || null,
      bridge: deps['bridge'] || null,
      indexApi,
      hostFetch: deps['hostFetch'] || null,
      domFallback: deps['domFallback'] || null,
      manifestDir: deps['manifestDir'] || null,
      clock
    });
    indexApi = orchestrator['indexApi'];
  } else if (!indexApi && (deps['browserFetch'] || deps['hostFetch'] || deps['domFallback'])) {
    indexApi = createIndexApiClient({
      browserFetch: deps['browserFetch'] || null,
      hostFetch: deps['hostFetch'] || null,
      domFallback: deps['domFallback'] || null,
      clock
    });
  }

  return { orchestrator, indexApi, clock };
}

function summarizeCatalogWork(w) {
  return {
    workKey: w['workKey'],
    guildId: w['guildId'],
    threadId: w['threadId'],
    title: w['title'],
    author: w['author'],
    authorId: w['authorId'],
    version: w['version'],
    fetchedAt: w['fetchedAt'],
    sha256: w['sha256'],
    bytes: w['bytes'],
    fileName: w['fileName'],
    riskLevel: w['riskLevel'],
    reviewRequired: !!w['reviewRequired'],
    assetExists: !!w['assetExists'],
    historyCount: w['historyCount']
  };
}

function handleCatalog(flags, clock) {
  const t0 = Number(clock());
  const dir = flags['manifest-dir'] || flags['dir'];
  if (typeof dir !== 'string' || !dir.trim() || !isAbsPath(dir.trim())) {
    return { ok: false, command: 'catalog', status: 'absolute_manifest_dir_required', ...buildSafetyFooter() };
  }
  try {
    const cat = buildLocalCatalog(dir.trim());
    const workList = cat['works'].map(summarizeCatalogWork);
    return {
      ok: true,
      command: 'catalog',
      status: 'ok',
      manifestDir: cat['manifestDir'],
      totalRecords: cat['totalRecords'],
      uniqueWorks: cat['uniqueWorks'],
      uniqueSha256: cat['uniqueSha256'],
      missingAssets: cat['missingAssets'],
      riskBreakdown: cat['riskBreakdown'],
      works: workList,
      elapsedMs: Math.max(0, Math.round(Number(clock()) - t0)),
      ...buildSafetyFooter()
    };
  } catch (err) {
    return {
      ok: false,
      command: 'catalog',
      status: 'catalog_scan_failed',
      message: err && err['message'] ? String(err['message']) : 'scan_error',
      ...buildSafetyFooter()
    };
  }
}

function handleVerify(flags, clock) {
  const t0 = Number(clock());
  const filePath = flags['file'] ? String(flags['file']).trim() : null;
  const manifestDir = (flags['manifest-dir'] || flags['dir']) ? String(flags['manifest-dir'] || flags['dir']).trim() : null;

  if (!filePath && !manifestDir) {
    return { ok: false, command: 'verify', status: 'file_or_manifest_dir_required', ...buildSafetyFooter() };
  }

  if (filePath) {
    if (!isAbsPath(filePath)) {
      return { ok: false, command: 'verify', status: 'absolute_file_path_required', ...buildSafetyFooter() };
    }
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      return { ok: false, command: 'verify', status: 'file_not_found', ...buildSafetyFooter() };
    }
    if (!st['isFile']() || st['isSymbolicLink']()) {
      return { ok: false, command: 'verify', status: 'invalid_file_type', ...buildSafetyFooter() };
    }
    if (st['size'] > MAX_VERIFY_FILE_BYTES) {
      return { ok: false, command: 'verify', status: 'file_too_large', bytes: st['size'], ...buildSafetyFooter() };
    }

    const buf = fs.readFileSync(filePath);
    const inspection = inspectResource(buf);
    const riskLevel = classifyRisk(inspection);

    let catalogCheck = null;
    if (manifestDir) {
      if (!isAbsPath(manifestDir)) {
        return { ok: false, command: 'verify', status: 'absolute_manifest_dir_required', ...buildSafetyFooter() };
      }
      try {
        const cat = buildLocalCatalog(manifestDir);
        const candidate = buildManifestRecord({
          source: {
            guildId: flags['guild-id'] || null,
            threadId: flags['thread-id'] || null
          },
          work: {
            title: flags['title'] || null,
            version: flags['version'] || null
          },
          file: {
            fileName: path.basename(filePath),
            bytes: buf.length,
            sha256: inspection['sha256']
          },
          inspection
        });
        const evalRes = evaluateCandidateAgainstCatalog(cat, candidate);
        catalogCheck = {
          status: evalRes['status'],
          skipDownload: !!evalRes['skipDownload'],
          blocked: !!evalRes['blocked'],
          diff: evalRes['diff'] || null
        };
      } catch (err) {
        catalogCheck = {
          status: 'catalog_check_failed',
          message: err && err['message'] ? String(err['message']) : 'catalog_error'
        };
      }
    }

    return {
      ok: inspection['status'] === 'parsed',
      command: 'verify',
      status: inspection['status'] === 'parsed' ? 'verified' : inspection['status'],
      fileName: path.basename(filePath),
      bytes: buf.length,
      sha256: inspection['sha256'] || null,
      riskLevel,
      reviewRequired: riskLevel !== 'low',
      inspection,
      catalogCheck,
      elapsedMs: Math.max(0, Math.round(Number(clock()) - t0)),
      ...buildSafetyFooter()
    };
  }

  if (!isAbsPath(manifestDir)) {
    return { ok: false, command: 'verify', status: 'absolute_manifest_dir_required', ...buildSafetyFooter() };
  }
  try {
    const cat = buildLocalCatalog(manifestDir);
    const missing = cat['works'].filter(w => !w['assetExists']).map(w => w['workKey']);
    const highRisk = cat['works'].filter(w => w['riskLevel'] === 'high').map(w => w['workKey']);
    return {
      ok: missing.length === 0,
      command: 'verify',
      status: missing.length === 0 ? 'catalog_verified' : 'missing_assets_detected',
      manifestDir: cat['manifestDir'],
      totalRecords: cat['totalRecords'],
      uniqueWorks: cat['uniqueWorks'],
      missingAssetsCount: missing.length,
      missingAssetWorkKeys: missing,
      highRiskWorkKeys: highRisk,
      riskBreakdown: cat['riskBreakdown'],
      elapsedMs: Math.max(0, Math.round(Number(clock()) - t0)),
      ...buildSafetyFooter()
    };
  } catch (err) {
    return {
      ok: false,
      command: 'verify',
      status: 'catalog_verify_failed',
      message: err && err['message'] ? String(err['message']) : 'verify_error',
      ...buildSafetyFooter()
    };
  }
}

async function handleSearch(flags, deps) {
  const { orchestrator, indexApi, clock } = resolveRuntimeDeps(deps);
  const t0 = Number(clock());
  const searchOptions = {};
  if (flags['keyword']) searchOptions['keyword'] = String(flags['keyword']);
  const tags = parseCsvList(flags['tags']);
  if (tags.length > 0) searchOptions['tags'] = tags;
  const excludeTags = parseCsvList(flags['exclude-tags']);
  if (excludeTags.length > 0) searchOptions['excludeTags'] = excludeTags;
  if (flags['author']) searchOptions['author'] = String(flags['author']);
  if (flags['exclude-author']) searchOptions['excludeAuthor'] = String(flags['exclude-author']);
  if (flags['channel']) searchOptions['channel'] = String(flags['channel']);
  if (flags['sort']) searchOptions['sort'] = String(flags['sort']);

  const limit = parsePositiveInt(flags['limit'], null, 100);
  if (flags['limit'] !== undefined && limit === null) {
    return { ok: false, command: 'search', status: 'invalid_limit', ...buildSafetyFooter() };
  }
  if (limit !== null) searchOptions['limit'] = limit;

  const offset = parseNonNegativeInt(flags['offset'], null, 10000);
  if (flags['offset'] !== undefined && offset === null) {
    return { ok: false, command: 'search', status: 'invalid_offset', ...buildSafetyFooter() };
  }
  if (offset !== null) searchOptions['offset'] = offset;

  const enrichTopK = parseNonNegativeInt(flags['enrich-top-k'], 0, 5);
  if (flags['enrich-top-k'] !== undefined && enrichTopK === null) {
    return { ok: false, command: 'search', status: 'invalid_enrich_top_k', ...buildSafetyFooter() };
  }

  const bypassCache = flags['bypass-cache'] === true;
  const includeAuthorProfile = flags['include-author'] === true;

  if (orchestrator && typeof orchestrator['discover'] === 'function') {
    const res = await orchestrator['discover']({
      searchOptions,
      enrichTopK,
      includeAuthorProfile,
      bypassCache
    });
    return {
      ok: !!res['ok'],
      command: 'search',
      status: res['status'],
      transport: res['transport'],
      fallbackUsed: !!res['fallbackUsed'],
      cached: !!res['cached'],
      totalCount: res['totalCount'] ?? 0,
      ranked: res['ranked'] || null,
      enrichments: res['enrichments'] || [],
      timings: res['timings'] || {},
      elapsedMs: Math.max(0, Math.round(Number(clock()) - t0)),
      ...buildSafetyFooter()
    };
  }

  if (indexApi && typeof indexApi['search'] === 'function') {
    const runSearch = indexApi['search'];
    const res = await runSearch(searchOptions, { bypassCache });
    return {
      ok: !!res['ok'],
      command: 'search',
      status: res['status'],
      transport: res['transport'],
      fallbackUsed: !!res['fallbackUsed'],
      cached: !!res['cached'],
      totalCount: res['total'] ?? 0,
      items: res['items'] || [],
      elapsedMs: Math.max(0, Math.round(Number(clock()) - t0)),
      ...buildSafetyFooter()
    };
  }

  return {
    ok: false,
    command: 'search',
    status: 'index_transport_required',
    ...buildSafetyFooter()
  };
}

async function handleThread(flags, deps) {
  const { indexApi, clock } = resolveRuntimeDeps(deps);
  const t0 = Number(clock());
  const threadId = flags['thread-id'] ? String(flags['thread-id']).trim() : '';
  if (!SNOWFLAKE_RE.test(threadId)) {
    return { ok: false, command: 'thread', status: 'invalid_thread_id', ...buildSafetyFooter() };
  }
  if (!indexApi || typeof indexApi['getThread'] !== 'function') {
    return { ok: false, command: 'thread', status: 'index_transport_required', ...buildSafetyFooter() };
  }

  const bypassCache = flags['bypass-cache'] === true;
  const threadRes = await indexApi['getThread'](threadId, { bypassCache });
  if (!threadRes || !threadRes['ok']) {
    return {
      ok: false,
      command: 'thread',
      status: threadRes ? threadRes['status'] : 'thread_fetch_failed',
      threadId,
      elapsedMs: Math.max(0, Math.round(Number(clock()) - t0)),
      ...buildSafetyFooter()
    };
  }

  let similar = null;
  if (flags['similar'] === true && typeof indexApi['getSimilarThreads'] === 'function') {
    const simLimit = parsePositiveInt(flags['limit'], 6, 30) || 6;
    const simRes = await indexApi['getSimilarThreads'](threadId, { limit: simLimit, bypassCache });
    if (simRes && simRes['ok']) similar = simRes['data'];
  }

  let authorProfile = null;
  const authorId = threadRes['data']?.['authorId'] || null;
  if (flags['include-author'] === true && authorId && typeof indexApi['getAuthorProfile'] === 'function') {
    const authRes = await indexApi['getAuthorProfile'](authorId, { bypassCache });
    if (authRes && authRes['ok']) authorProfile = authRes['data'];
  }

  return {
    ok: true,
    command: 'thread',
    status: 'ok',
    threadId,
    cached: !!threadRes['cached'],
    transport: threadRes['transport'] || 'unknown',
    thread: threadRes['data'],
    similar,
    authorProfile,
    elapsedMs: Math.max(0, Math.round(Number(clock()) - t0)),
    ...buildSafetyFooter()
  };
}

async function handleProbe(flags, deps) {
  const { orchestrator, clock } = resolveRuntimeDeps(deps);
  const t0 = Number(clock());
  if (!orchestrator || typeof orchestrator['inspectWork'] !== 'function') {
    return { ok: false, command: 'probe', status: 'bridge_unavailable', ...buildSafetyFooter() };
  }
  const threadUrl = flags['thread-url'] ? String(flags['thread-url']).trim() : null;
  const guildId = flags['guild-id'] ? String(flags['guild-id']).trim() : null;
  const threadId = flags['thread-id'] ? String(flags['thread-id']).trim() : null;
  const tabId = flags['tab'] ? String(flags['tab']).trim() : null;
  const navigate = flags['no-navigate'] !== true;

  const res = await orchestrator['inspectWork']({
    threadUrl,
    guildId,
    threadId,
    tabId,
    navigate
  });

  return {
    ok: !!res['ok'],
    command: 'probe',
    status: res['status'],
    needsUserAction: !!res['needsUserAction'],
    tabId: res['tabId'] || null,
    probe: res['probe'] || null,
    timings: res['timings'] || {},
    elapsedMs: Math.max(0, Math.round(Number(clock()) - t0)),
    ...buildSafetyFooter()
  };
}

async function handleCheckUpdates(flags, deps) {
  const { indexApi, clock } = resolveRuntimeDeps(deps);
  const dir = flags['manifest-dir'] || flags['dir'];
  if (typeof dir !== 'string' || !dir.trim() || !isAbsPath(dir.trim())) {
    return { ok: false, command: 'check-updates', status: 'absolute_manifest_dir_required', ...buildSafetyFooter() };
  }
  if (!indexApi || typeof indexApi['getThread'] !== 'function') {
    return { ok: false, command: 'check-updates', status: 'index_transport_required', ...buildSafetyFooter() };
  }
  const workKeys = parseCsvList(flags['work-keys']);
  const maxWorks = parsePositiveInt(flags['max-works'], 50, 200);
  if (flags['max-works'] !== undefined && maxWorks === null) {
    return { ok: false, command: 'check-updates', status: 'invalid_max_works', ...buildSafetyFooter() };
  }

  const report = await checkCatalogUpdates({
    manifestDir: dir.trim(),
    indexApi,
    workKeys: workKeys.length > 0 ? workKeys : null,
    maxWorks,
    bypassCache: flags['bypass-cache'] === true,
    includeAuthorProfile: flags['include-author'] === true,
    clock
  });

  return {
    ...report,
    command: 'check-updates'
  };
}

async function runCliCommand(argv, deps = {}) {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    return {
      ok: false,
      command: parsed['command'] || null,
      status: parsed['status'],
      flag: parsed['flag'] || null,
      allowed: parsed['allowed'] || null,
      ...buildSafetyFooter()
    };
  }

  const cmd = parsed['command'];
  const flags = parsed['flags'];

  if (cmd === 'help' || flags['help'] === true) {
    return buildHelpPayload();
  }
  if (cmd === 'catalog') return handleCatalog(flags, typeof deps['clock'] === 'function' ? deps['clock'] : getNow);
  if (cmd === 'verify') return handleVerify(flags, typeof deps['clock'] === 'function' ? deps['clock'] : getNow);
  if (cmd === 'search') return handleSearch(flags, deps);
  if (cmd === 'thread') return handleThread(flags, deps);
  if (cmd === 'probe') return handleProbe(flags, deps);
  if (cmd === 'check-updates') return handleCheckUpdates(flags, deps);

  return { ok: false, command: cmd, status: 'unknown_command', ...buildSafetyFooter() };
}

async function runVcpPayload(payload, deps = {}) {
  if (!payload || typeof payload !== 'object' || isArr(payload)) {
    return { status: 'error', error: 'invalid_vcp_payload' };
  }
  const cmd = typeof payload['command'] === 'string' ? payload['command'].trim().toLowerCase() : '';
  if (!ALLOWED_COMMAND_SET.has(cmd)) {
    return { status: 'error', error: 'unknown_command', allowed: ALLOWED_CLI_COMMANDS };
  }
  const argv = [cmd];
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'command' || v === undefined || v === null) continue;
    const flagName = k.replace(/([A-Z])/g, '-$1').toLowerCase();
    if (BOOLEAN_FLAGS.has(flagName)) {
      if (v === true) argv.push('--' + flagName);
    } else if (isArr(v)) {
      argv.push('--' + flagName, v.join(','));
    } else {
      argv.push('--' + flagName, String(v));
    }
  }
  const result = await runCliCommand(argv, deps);
  return {
    status: result['ok'] ? 'success' : 'error',
    result
  };
}

function formatCliOutput(result, { pretty = false, vcpEnvelope = false } = {}) {
  const body = vcpEnvelope
    ? { status: result && result['ok'] ? 'success' : 'error', result }
    : result;
  return JSON.stringify(body, null, pretty ? 2 : 0) + '\n';
}

async function main(argv = process['argv'].slice(2), deps = {}) {
  const parsed = parseCliArgs(argv);
  const pretty = parsed.ok && parsed['flags']?.['pretty'] === true;
  const vcpEnvelope = parsed.ok && parsed['flags']?.['vcp-envelope'] === true;
  const result = await runCliCommand(argv, deps);
  const out = formatCliOutput(result, { pretty, vcpEnvelope });
  const writer = deps['stdout'] || process['stdout'];
  if (writer && typeof writer.write === 'function') {
    writer.write(out);
  }
  return { exitCode: result['ok'] ? 0 : 1, result, output: out };
}

if (require.main === module) {
  main(process['argv'].slice(2)).then(({ exitCode }) => {
    process['exitCode'] = exitCode;
  }).catch(err => {
    const errOut = JSON.stringify({
      ok: false,
      status: 'cli_unhandled_error',
      message: err && err['message'] ? String(err['message']) : 'unknown_error',
      ...buildSafetyFooter()
    }) + '\n';
    process.stderr.write(errOut);
    process['exitCode'] = 1;
  });
}

module.exports = {
  ALLOWED_CLI_COMMANDS,
  MAX_VERIFY_FILE_BYTES,
  parseCliArgs,
  runCliCommand,
  runVcpPayload,
  formatCliOutput,
  main
};