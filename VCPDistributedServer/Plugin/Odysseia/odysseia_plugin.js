'use strict';

const path = require('node:path');
const {
  ALLOWED_CLI_COMMANDS,
  runVcpPayload
} = require('../../../tools/odysseia/v7/cli.cjs');

const MAX_STDIN_BYTES = 1024 * 1024;
const isArr = Array['isArray'];
const isAbsPath = path['isAbsolute'];

const COMMAND_ALIASES = Object.freeze({
  help: 'help',
  search: 'search',
  find: 'search',
  query: 'search',
  thread: 'thread',
  getthread: 'thread',
  get_thread: 'thread',
  detail: 'thread',
  probe: 'probe',
  inspect: 'probe',
  inspectwork: 'probe',
  inspect_work: 'probe',
  catalog: 'catalog',
  listcatalog: 'catalog',
  list_catalog: 'catalog',
  inventory: 'catalog',
  'check-updates': 'check-updates',
  checkupdates: 'check-updates',
  check_updates: 'check-updates',
  updates: 'check-updates',
  verify: 'verify',
  verifyfile: 'verify',
  verify_file: 'verify',
  verifycatalog: 'verify',
  verify_catalog: 'verify',
  audit: 'verify'
});

const PARAM_SYNONYMS = Object.freeze({
  keyword: ['keyword', 'query', 'q'],
  tags: ['tags', 'tag'],
  excludeTags: ['excludetags', 'exclude_tags', 'exclude-tags'],
  author: ['author', 'authorid', 'author_id', 'author-id'],
  excludeAuthor: ['excludeauthor', 'exclude_author', 'exclude-author'],
  channel: ['channel', 'channelid', 'channel_id', 'channel-id'],
  sort: ['sort', 'sortby', 'sort_by', 'sort-by'],
  limit: ['limit', 'pagesize', 'page_size', 'page-size'],
  offset: ['offset', 'skip'],
  enrichTopK: ['enrichtopk', 'enrich_top_k', 'enrich-top-k'],
  includeAuthor: ['includeauthor', 'include_author', 'include-author'],
  bypassCache: ['bypasscache', 'bypass_cache', 'bypass-cache'],
  threadId: ['threadid', 'thread_id', 'thread-id'],
  guildId: ['guildid', 'guild_id', 'guild-id'],
  threadUrl: ['threadurl', 'thread_url', 'thread-url', 'url'],
  tab: ['tab', 'tabid', 'tab_id', 'tab-id', 'targetid', 'target_id', 'target-id'],
  similar: ['similar', 'includesimilar', 'include_similar', 'include-similar'],
  noNavigate: ['nonavigate', 'no_navigate', 'no-navigate'],
  manifestDir: ['manifestdir', 'manifest_dir', 'manifest-dir', 'dir', 'directory'],
  file: ['file', 'filepath', 'file_path', 'file-path'],
  workKeys: ['workkeys', 'work_keys', 'work-keys'],
  maxWorks: ['maxworks', 'max_works', 'max-works'],
  title: ['title'],
  version: ['version']
});

const BOOLEAN_FIELDS = Object.freeze(new Set([
  'includeAuthor',
  'bypassCache',
  'similar',
  'noNavigate'
]));

const IGNORED_META_KEYS = Object.freeze(new Set([
  'maid',
  'valet',
  'tool_name',
  'toolname',
  'ink',
  'archery',
  'river',
  'timely_contact',
  'tool_password'
]));

function parseBoolValue(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
    if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === '') return false;
  }
  return Boolean(val);
}

function normalizePluginArgs(rawArgs, env = process['env']) {
  if (!rawArgs || typeof rawArgs !== 'object' || isArr(rawArgs)) {
    return { ok: false, status: 'invalid_request_object', error: '输入参数必须是 JSON 对象。' };
  }

  const lowerMap = new Map();
  for (const [k, v] of Object.entries(rawArgs)) {
    if (v === undefined || v === null) continue;
    const lk = String(k).trim().toLowerCase();
    if (!lk || IGNORED_META_KEYS.has(lk)) continue;
    if (!lowerMap.has(lk)) lowerMap.set(lk, v);
  }

  const rawCmd = lowerMap.get('command') ?? lowerMap.get('cmd') ?? lowerMap.get('action') ?? lowerMap.get('commandidentifier');
  const cmdKey = typeof rawCmd === 'string' ? rawCmd.trim().toLowerCase() : '';
  const canonicalCmd = cmdKey ? (COMMAND_ALIASES[cmdKey] || null) : 'help';

  if (!canonicalCmd) {
    return {
      ok: false,
      status: 'unknown_command',
      error: `不支持的 Odysseia 指令: "${String(rawCmd)}"。可用指令: ${ALLOWED_CLI_COMMANDS.join(', ')}。`
    };
  }

  const payload = { command: canonicalCmd };
  for (const [canonicalKey, aliases] of Object.entries(PARAM_SYNONYMS)) {
    for (const alias of aliases) {
      if (!lowerMap.has(alias)) continue;
      const val = lowerMap.get(alias);
      if (BOOLEAN_FIELDS.has(canonicalKey)) {
        payload[canonicalKey] = parseBoolValue(val);
      } else if (isArr(val)) {
        payload[canonicalKey] = val;
      } else {
        const strVal = String(val).trim();
        if (strVal !== '') payload[canonicalKey] = strVal;
      }
      break;
    }
  }

  if (!payload['manifestDir'] && env && typeof env['ODYSSEIA_DEFAULT_MANIFEST_DIR'] === 'string') {
    const fallbackDir = env['ODYSSEIA_DEFAULT_MANIFEST_DIR'].trim();
    if (fallbackDir && isAbsPath(fallbackDir)) {
      if (canonicalCmd === 'catalog' || canonicalCmd === 'check-updates') {
        payload['manifestDir'] = fallbackDir;
      }
    }
  }

  return { ok: true, command: canonicalCmd, payload };
}

function buildErrorHint(cliResult) {
  const st = cliResult && typeof cliResult['status'] === 'string' ? cliResult['status'] : 'unknown_error';
  if (st === 'bridge_unavailable') {
    return 'Odysseia 同步插件处于独立 stdio 进程，未接入进程内 LoomControllerService 桥接。请通过 LoomController 执行页面探测，或在宿主进程内注入 controller/bridge 后调用。';
  }
  if (st === 'index_transport_required') {
    return '当前调用未配置索引站受控会话传输（browserFetch/indexApi）。为严守不提取账号凭据红线，独立 stdio 进程不会匿名或代登访问索引站。';
  }
  if (st === 'absolute_manifest_dir_required') {
    return '缺少有效的绝对路径 manifestDir（或配置 ODYSSEIA_DEFAULT_MANIFEST_DIR）。';
  }
  if (st === 'absolute_file_path_required') {
    return 'verify 指令要求传入绝对路径 file。';
  }
  if (st === 'file_or_manifest_dir_required') {
    return 'verify 指令至少需要传入 file 或 manifestDir 参数之一。';
  }
  if (st === 'invalid_thread_id') {
    return 'threadId 必须是 17–20 位 Discord Snowflake 数字字符串。';
  }
  if (cliResult && typeof cliResult['message'] === 'string' && cliResult['message'].trim()) {
    return `Odysseia 执行失败 (${st}): ${cliResult['message'].trim()}`;
  }
  return `Odysseia 执行失败: ${st}`;
}

function renderMarkdownSummary(command, res) {
  const lines = [];
  if (command === 'help') {
    lines.push('## Odysseia 工具帮助');
    const cmds = res['commands'] || {};
    for (const [k, desc] of Object.entries(cmds)) {
      lines.push(`- **${k}**：${desc}`);
    }
    lines.push('- **安全边界**：默认不执行、不导入下载资源，不提取任何账号 Token 或凭据。');
    return lines.join('\n');
  }

  if (command === 'catalog') {
    lines.push('## Odysseia 本地资产台账');
    lines.push(`- 目录：\`${res['manifestDir']}\``);
    lines.push(`- 作品数：${res['uniqueWorks']}（Sidecar 记录 ${res['totalRecords']} 条，唯一 SHA-256 ${res['uniqueSha256']} 条，缺失资产 ${res['missingAssets']} 项）`);
    const rb = res['riskBreakdown'] || {};
    lines.push(`- 风险分布：low=${rb['low'] ?? 0}，medium=${rb['medium'] ?? 0}，high=${rb['high'] ?? 0}，unknown=${rb['unknown'] ?? 0}`);
    const works = isArr(res['works']) ? res['works'].slice(0, 10) : [];
    for (const w of works) {
      lines.push(`  - \`${w['workKey']}\`｜${w['title'] || '(无标题)'}｜版本：${w['version'] || '-'}｜风险：${w['riskLevel']}｜资产在位：${w['assetExists'] ? '是' : '否'}`);
    }
    return lines.join('\n');
  }

  if (command === 'verify') {
    lines.push('## Odysseia 静态安全核验');
    if (res['fileName']) {
      lines.push(`- 文件：\`${res['fileName']}\`（${res['bytes']} B）`);
      lines.push(`- 状态：\`${res['status']}\`｜风险等级：**${res['riskLevel']}**｜SHA-256：\`${res['sha256'] || '-'}\``);
      if (res['catalogCheck']) {
        lines.push(`- 台账比对：\`${res['catalogCheck']['status']}\`（skipDownload=${!!res['catalogCheck']['skipDownload']}，blocked=${!!res['catalogCheck']['blocked']}）`);
      }
    } else {
      lines.push(`- 台账目录：\`${res['manifestDir']}\``);
      lines.push(`- 状态：\`${res['status']}\`｜作品数：${res['uniqueWorks']}｜缺失资产：${res['missingAssetsCount']}`);
    }
    lines.push('- 安全声明：纯内存只读静态检查（`executed: false`、`imported: false`）。');
    return lines.join('\n');
  }

  if (command === 'check-updates') {
    lines.push('## Odysseia 零 DOM 批量更新巡检');
    lines.push(`- 已巡检：${res['checkedCount']} 项｜可更新：**${res['updatesAvailable']}** 项｜最新：${res['upToDate']} 项｜失败：${res['failed']} 项｜限流跳过：${res['skippedRateLimit']} 项`);
    const items = isArr(res['items']) ? res['items'].slice(0, 15) : [];
    for (const it of items) {
      const title = it['remoteSummary']?.['title'] || it['localSummary']?.['title'] || it['workKey'];
      const reasonText = isArr(it['reasons']) && it['reasons'].length > 0 ? `（${it['reasons'].join(', ')}）` : '';
      lines.push(`  - \`${it['workKey']}\`｜${title}｜\`${it['status']}\`${reasonText}`);
    }
    return lines.join('\n');
  }

  if (command === 'search') {
    const items = isArr(res['ranked']?.['items'])
      ? res['ranked']['items']
      : (isArr(res['items']) ? res['items'] : []);
    lines.push('## Odysseia 索引检索结果');
    lines.push(`- 通道：\`${res['transport']}\`（cached=${!!res['cached']}，fallback=${!!res['fallbackUsed']}）｜总命中：${res['totalCount']}｜返回：${items.length}`);
    for (const it of items.slice(0, 10)) {
      lines.push(`  - \`${it['id']}\`｜${it['title'] || '(无标题)'}｜作者：${it['author'] || '-'}｜赞：${it['likes'] ?? '-'}`);
    }
    return lines.join('\n');
  }

  if (command === 'thread') {
    const th = res['thread'] || {};
    lines.push('## Odysseia 作品详情');
    lines.push(`- 线程：\`${res['threadId']}\`｜标题：${th['title'] || '-'}`);
    lines.push(`- 作者：${th['author'] || '-'}｜赞：${th['likes'] ?? '-'}｜回复：${th['replies'] ?? '-'}｜最近活跃：${th['lastActiveAt'] || '-'}`);
    if (res['similar']) {
      lines.push(`- 相似作品：${isArr(res['similar']['items']) ? res['similar']['items'].length : 0} 条`);
    }
    return lines.join('\n');
  }

  if (command === 'probe') {
    const p = res['probe'] || {};
    lines.push('## Odysseia 单跳作品探测');
    lines.push(`- 标签：\`${res['tabId'] || '-'}\`｜状态：\`${res['status']}\`｜首楼作者：${p['firstAuthor'] || '-'}`);
    return lines.join('\n');
  }

  return `Odysseia 指令 \`${command}\` 执行完成（status=${res['status'] || 'ok'}）。`;
}

async function handleToolRequest(rawArgs, deps = {}) {
  const norm = normalizePluginArgs(rawArgs, deps['env'] || process['env']);
  if (!norm.ok) {
    return {
      status: 'error',
      error: norm['error'],
      details: {
        ok: false,
        status: norm['status'],
        executed: false,
        imported: false,
        automaticImportAllowed: false
      }
    };
  }

  const vcpOut = await runVcpPayload(norm['payload'], deps);
  const cliRes = vcpOut && vcpOut['result'] ? vcpOut['result'] : null;

  if (!vcpOut || vcpOut['status'] !== 'success' || !cliRes || cliRes['ok'] !== true) {
    return {
      status: 'error',
      error: buildErrorHint(cliRes || vcpOut),
      details: cliRes || {
        ok: false,
        status: vcpOut?.['error'] || 'execution_failed',
        executed: false,
        imported: false,
        automaticImportAllowed: false
      }
    };
  }

  const summaryText = renderMarkdownSummary(norm['command'], cliRes);
  return {
    status: 'success',
    result: {
      content: [
        {
          type: 'text',
          text: summaryText
        }
      ],
      details: {
        command: norm['command'],
        ...cliRes,
        executed: false,
        imported: false,
        automaticImportAllowed: false
      }
    }
  };
}

function readBoundedStdin(stream = process['stdin'], maxBytes = MAX_STDIN_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.byteLength;
      if (total > maxBytes) {
        done(new Error('stdin_size_limit_exceeded'));
        return;
      }
      chunks.push(buf);
    });
    stream.on('error', (err) => done(err));
    stream.on('end', () => done(null, Buffer.concat(chunks, total).toString('utf8')));
  });
}

async function runStdio(deps = {}) {
  const stdinStream = deps['stdin'] || process['stdin'];
  const stdoutStream = deps['stdout'] || process['stdout'];
  let response;

  try {
    const rawText = (await readBoundedStdin(stdinStream, MAX_STDIN_BYTES)).trim();
    let parsed;
    if (!rawText) {
      parsed = { command: 'help' };
    } else {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        response = {
          status: 'error',
          error: '无效的 JSON 输入。',
          details: {
            ok: false,
            status: 'invalid_json_input',
            executed: false,
            imported: false,
            automaticImportAllowed: false
          }
        };
      }
    }

    if (!response) {
      response = await handleToolRequest(parsed, deps);
    }
  } catch (err) {
    const msg = err && err['message'] ? String(err['message']) : 'stdio_unhandled_error';
    response = {
      status: 'error',
      error: `Odysseia stdio 执行异常: ${msg}`,
      details: {
        ok: false,
        status: msg === 'stdin_size_limit_exceeded' ? 'stdin_size_limit_exceeded' : 'stdio_error',
        executed: false,
        imported: false,
        automaticImportAllowed: false
      }
    };
  }

  const serialized = JSON.stringify(response) + '\n';
  if (stdoutStream && typeof stdoutStream.write === 'function') {
    stdoutStream.write(serialized);
  }
  return response;
}

if (require.main === module) {
  runStdio().catch((err) => {
    const fallback = JSON.stringify({
      status: 'error',
      error: err && err['message'] ? String(err['message']) : 'fatal_error'
    }) + '\n';
    process.stdout.write(fallback);
  });
}

module.exports = {
  MAX_STDIN_BYTES,
  COMMAND_ALIASES,
  normalizePluginArgs,
  renderMarkdownSummary,
  handleToolRequest,
  runStdio
};