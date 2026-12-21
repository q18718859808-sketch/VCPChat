# Odysseia V7

基于 `VCPChat` 原生 `LoomController`（`appId=vcpchat-browser`）与 Odysseia V1–V6 能力构建的 V7 工程闭环层。V7 保持对 Loom 核心零侵入，重点将 Bot 安全交互驱动、本地 Sidecar 台账与零 DOM 增量更新巡检、受控批量同步状态机，以及统一非交互式 CLI / VCP 结构化调用入口收束为标准可复用模块。

## 模块职责

| 模块 | 职责说明 |
| --- | --- |
| `tools/odysseia/v7/bot-driver.cjs` | 封装 `odysseia-protect` 完整安全交互驱动：`reserveDriverOperation` 独占预留防重放、`invokeBotCommandInDom`（兼容 `role=button`、隔离「最近」与「使用此 APP」、防视图切换竞态）、`openAndSelectVersionInDom`（自动展开菜单 + 四元组精确选版）、`extractDeliveryUrlsInDom`（仅放行官方 Discord CDN 附件）与 `createOdysseiaBotDriver`（串联 `MutationObserver` 回执捕获）。 |
| `tools/odysseia/v7/catalog.cjs` | 本地资产台账与零 DOM 更新巡检器：`buildLocalCatalog` 扫描 Sidecar `.meta.json` 构建作品与 SHA-256 索引；`evaluateCandidateAgainstCatalog` 支持 SHA-256 秒级跳过与跨版本风险升级拦截；`checkCatalogUpdates` 复用 `v6/index-api.cjs` 批量检测上游更新（兼容 `latest_update.source_message_at` / `published_at`）并在 429 冷却时自动让步。 |
| `tools/odysseia/v7/sync.cjs` | 多作品受控批量同步状态机：`createBatchSyncRunner`、`loadSyncCheckpoint` / `saveSyncCheckpoint`，支持每作品独立隔离、限流预算与断点续传；遇密码、挑战、弹窗或风控升级仅阻断单条并记录断点，不中断后续队列。 |
| `tools/odysseia/v7/cli.cjs` | 统一非交互式命令行与结构化 JSON 入口：支持 `search`、`thread`、`probe`、`catalog`、`check-updates`、`verify`、`help`，并提供 `--vcp-envelope` 及 `runVcpPayload` 供脚本与 VCP 同步插件直接集成。 |

### 连带升级项

- `tools/odysseia/v6/loom-bridge.cjs`：新增 `runBotAction` 串行锁入口，与 `v7/bot-driver.cjs` 无缝对接。
- `tools/odysseia/v6/orchestrator.cjs`：默认装配 `botDriver`，`acquireWork` / `runWorkflow` 支持 `botOptions` 并在捕获受验 CDN 附件 URL 后自动衔接 `v6/single-pass-store.cjs` 单次零重下落盘（完全兼容原有 `observerOptions` 路径）。

## 实机与回归验收证据

### 1. 索引站零 DOM 批量更新巡检（`browser:5` `ISOLATED` 会话直调 + `v7/catalog.cjs` + `v7/cli.cjs`）

| 样本帖（老类脑 `1134557553011998840`） | `/v1/search/thread/:id` 实测 | 巡检判定 |
| --- | --- | --- |
| `1536619833750454322`（Toshima） | HTTP `200`，`319 ms`，`353` 赞 / `737` 回复 | `update_available`（`remote_activity_newer`、`author_update_newer`） |
| `1429151492362862683`（XXX） | HTTP `200`，`312 ms`，`20421` 赞 / `819223` 回复 | `up_to_date`（`reasons: []`） |

`runCliCommand(['check-updates', ...])` 与 `runVcpPayload({ command: 'check-updates', ... })` 均返回 `ok: true` / `vcpEnvelopeStatus: "success"`、`executed: false`、`imported: false`。

### 2. `cli.cjs` 真实子进程验收

- `node tools/odysseia/v7/cli.cjs help`：退出码 `0`，输出结构化命令清单与安全尾注。
- `catalog --manifest-dir`：`ok: true`、`uniqueWorks: 1`、`missingAssets: 0`。
- `verify --file --manifest-dir`：`ok: true`、`status: "verified"`、`riskLevel: "low"`、`catalogCheck.status: "duplicate_sha256"`。
- `verify --manifest-dir --vcp-envelope`：`status: "success"`、`result.status: "catalog_verified"`、`uniqueWorks: 1`。

### 3. Discord 侧实机边界

- `browser:3` 执行 `odysseia-v3-page` 只读预检返回 `login_route`，严守不读取登录表单、不代为登录红线；`bot-driver.cjs` 的完整 DOM 交互与防重放链路已通过沙箱与编排器离线闭环单测，待用户手动恢复 Discord 登录态后即可在 `browser:3` 直接补跑实机交互。

## 安全红线

1. **零核心侵入**：不修改 `LoomControllerService.js`、`LoomSkillService.js`、`sideBrowserService.js` 及页面运行时核心。
2. **零凭据提取与禁代登**：严禁提取 Discord Token 或索引站认证凭据，遇 `login_route` / `login_required` 立即只读停机。
3. **防重放与单次授权**：`reserveDriverOperation` 要求既有绝对路径 `storeRoot`，以 `wx` 独占落盘防重放；相同 `operationId` 重放时禁止再次派发 DOM 点击，仅允许只读对账。
4. **默认不执行不导入**：全程保持 `executed: false`、`imported: false`、`automaticImportAllowed: false`，不自动解压归档，不绕过作者密码。

## 回归与校验命令

```bash
node --test tests/odysseia-v7*.test.js
node --test tests/odysseia*.test.js tests/loom-skill.test.js tests/loom-controller.test.js
node -e "const fs=require('node:fs'),assert=require('node:assert/strict'),{exportSkills}=require('./tools/odysseia/v2/export.cjs');exportSkills().then(b=>{assert.deepEqual(b,JSON.parse(fs.readFileSync('./tools/odysseia/v2/skills.create.json','utf8')));console.log('V2_EXPORT_CHECK_OK',b.length);});"
node tools/odysseia/v3/export.cjs --check
node tools/odysseia/v5/export.cjs --check
```

最新全量回归结果：V7 专项 **7/7 PASS**（`316.54 ms`），全量套件 **182/182 PASS**（`969.82 ms`）。