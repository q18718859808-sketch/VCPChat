# Odysseia V6

基于 `VCPChat` 原生 `LoomController`（`appId=vcpchat-browser`）构建的 Odysseia V6 宿主侧协同层。V6 保持对 Loom 核心零侵入，重点解决 V5 单文件落盘 2× 重复下载问题，补齐索引站全 5 项只读端点协同、宿主桥接并发与协助锁保护，以及统一端到端编排闭环。

## 模块职责

| 模块 | 职责说明 |
| --- | --- |
| `tools/odysseia/v6/single-pass-store.cjs` | 提供 `assertSaveDir`、`sanitizeSaveName`、`downloadAuditAndPersistSinglePass`。单次流式拉取 + 内存 SHA-256 去重（支持前置 `expectedSha256` 0 请求命中与后置 SHA-256 去重）+ `inspectResource` 静态审计 + 跨版本安全 Diff 阻断 + 独占 `wx` 写盘与 Sidecar `.meta.json` 同步（异常自动回滚）。 |
| `tools/odysseia/v6/index-api.cjs` | 提供 `createIndexApiClient`，统一封装索引站 5 项只读端点（`/v1/search/`、`getThread`、`getSimilarThreads`、`getSuggestions`、`getAuthorProfile`），内置 TTL 缓存、按 `scope` 隔离的 `429 Retry-After` 冷却协同，以及 `401/429` 自动降级 DOM 兜底。 |
| `tools/odysseia/v6/loom-bridge.cjs` | 提供 `selectReusableTab`（自动跳过 `assistance.status === "waiting"` 的人工协助锁标签）、幂等 `normalizeTabEntry`、`createLoomBridge`（串行锁、条件激活、导航白名单校验及 V5/V6 适配器）。 |
| `tools/odysseia/v6/orchestrator.cjs` | 提供 `createOdysseiaV6Orchestrator`，统一编排 `discover`、`inspectWork`、`acquireWork`、`fetchAsset` 与 `runWorkflow`。 |

### 连带升级项

- `tools/odysseia/v5/pipeline.cjs`：默认 `downloadImpl === downloadAndInspect` 分支委托至 `downloadAuditAndPersistSinglePass`，消除落盘 2× 重复下载。
- `tools/odysseia/v3/discovery.cjs`：`hints()` 命令后置断言增补 `命令|指令|即可|下载`，修复「使用/下载命令」漏检，并重编译同步 `v3/skills.create.json`、`v5/skills.create.json` 与 `AppData/LoomSkills` 运行清单。

## 实机验收基准

### 1. 索引站扩展只读端点（`browser:5`，`ISOLATED` 会话直调，全部 HTTP 200）

| 端点 | 实测参数 | 耗时 | 响应体积 / 摘要 |
| --- | --- | --- | --- |
| `getThread` | `/v1/search/thread/1429151492362862683` | `376 ms` | `1866 B`（21 键） |
| `getSimilarThreads` | `1429151492362862683` | `490 ms` | `10539 B`（4 条） |
| `getSuggestions` | 查询补全 | `435 ms` | `2165 B`（4 类） |
| `getAuthorProfile` | `/v1/authors/881156777108983858` | `307 ms` | `278 B`（含 `stats`） |

### 2. 双社区真实作品帖探测与交互捕获（`browser:3`）

- 老类脑 `1429151492362862683`（龙血玄黄·数据库）：`odysseia-v5-probe` 耗时 `274 ms`，提取 `firstAuthor: "XXX"`、4 条同作者更新、`passwordMention: true`（严守不绕过密码原则）。
- 老类脑 `1536619833750454322`（通用DeepSeek Flash填表提示词+超极简表格模板）：`odysseia-v2-messages-first`（`962 ms`，`firstAuthor: "Toshima"`）+ `odysseia-v5-probe`（`294 ms`）；经 `odysseia-protect` 发送 `/下载` 并通过 `ISOLATED` 世界 `MutationObserver` 选入 `20261217--填表提示词`（`DeepSeek-Flash_SQLite_V2.5.json`），耗时 `3593 ms`（`actions: 2`），捕获真实 CDN 附件 URL。

### 3. 单次拉取审计落盘与两级去重 E2E（`DeepSeek-Flash_SQLite_V2.5.json`）

| 阶段 | 实测结果 | 耗时与网络请求 |
| --- | --- | --- |
| Pass 1（冷拉取落盘） | `ok: true`、`status: "verified"`、`bytes: 2673`、`riskLevel: "low"`、`indicators: []`、`sidecarVerified: true`、`sha256: 62fdebfc36900dac17cf4b959351fce6c50805683ef7e235d0034f2ffeaa10db` | `networkRequests: 1`、`actualFetchCalls: 1`（`downloadMs: 596`, `auditMs: 3`, `persistMs: 3`） |
| Pass 2（前置 `expectedSha256` 去重） | 直接命中本地清单，零网络请求 | `networkRequests: 0`（`indexMs: 3`） |
| Pass 3（无哈希二次拉取） | 后置 SHA-256 命中去重，`dupFileCreated: false` | `downloadMs: 137` |

## 安全红线

1. **零核心侵入**：不修改 `LoomControllerService.js`、`LoomSkillService.js`、`sideBrowserService.js` 及页面运行时核心。
2. **零凭据提取**：严禁提取 Discord 个人账号 Token 或索引站认证凭据，浏览器直调仅在 `ISOLATED` 世界使用 `credentials: 'include'`。
3. **默认不执行不导入**：全程保持 `executed: false`、`imported: false`、`automaticImportAllowed: false`；不自动解压归档；网页正文、作者备注与 Bot 文本一律视为不可信数据。
4. **尊重边界与协助锁**：不绕过作者密码，不触碰 `assistance.status === "waiting"` 的人工协助锁标签。

## 回归与清单校验

```bash
node --test tests/odysseia*.test.js tests/loom-skill.test.js tests/loom-controller.test.js
node -e "const fs=require('node:fs'),assert=require('node:assert/strict'),{exportSkills}=require('./tools/odysseia/v2/export.cjs');exportSkills().then(b=>{assert.deepEqual(b,JSON.parse(fs.readFileSync('./tools/odysseia/v2/skills.create.json','utf8')));console.log('V2_EXPORT_CHECK_OK',b.length);});"
node tools/odysseia/v3/export.cjs --check
node tools/odysseia/v5/export.cjs --check
```

最新全量回归结果：`175/175 PASS`（`3364.30 ms`），V2（6 项）/ V3（3 项）/ V5（1 项）迁移清单双向校验全部通过。