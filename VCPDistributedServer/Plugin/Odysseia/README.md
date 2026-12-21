# Odysseia V8 — VCP 同步插件封装

基于 Odysseia V6/V7 全链路（`tools/odysseia/v7/cli.cjs` 等）构建的 **VCP 同步插件**（`synchronous` / `stdio`），位于 `VCPDistributedServer/Plugin/Odysseia/`。本插件保持对 Loom 核心与无关插件零侵入，统一提供 AI 友好型 `result.content` 数组与结构化 `details` 返回格式。

## 文件清单

| 文件 | 职责说明 |
| --- | --- |
| `VCPDistributedServer/Plugin/Odysseia/odysseia_plugin.js` | `stdio` 同步插件入口与协议适配层：读取有界 `stdin`（上限 `1 MiB`），通过 `normalizePluginArgs` 处理指令别名、参数同义词、大小写兼容、VCP 元字段剥离及默认台账目录回退，桥接 `tools/odysseia/v7/cli.cjs` 的 `runVcpPayload`，并输出标准 VCP JSON（`{ status, result: { content: [{ type: "text", text }], details } }`）。 |
| `VCPDistributedServer/Plugin/Odysseia/plugin-manifest.json` | VCP 同步插件清单：声明 `pluginType: "synchronous"`、`communication.protocol: "stdio"`、`entryPoint.command: "node odysseia_plugin.js"`、`configSchema` 与全部 7 项 `invocationCommands`。 |
| `VCPDistributedServer/Plugin/Odysseia/config.env` | 默认配置模板，仅暴露 `ODYSSEIA_DEFAULT_MANIFEST_DIR`（严禁存放任何 Discord Token 或账号密码）。 |
| `tests/odysseia-v8-plugin.test.js` | V8 专项离线与 `stdio` 子进程端到端测试（5 项）。 |

## 指令集与桥接边界

| 指令（及常见别名） | 运行边界 | 说明 |
| --- | --- | --- |
| `help` | 独立 `stdio` 可直接执行 | 输出全部可用指令、参数概览与安全边界声明。 |
| `catalog`（`list_catalog` / `inventory`） | 独立 `stdio` 可直接执行 | 纯离线只读扫描本地 Sidecar `.meta.json` 构建作品与 SHA-256 台账（未传 `manifestDir` 时可回退 `ODYSSEIA_DEFAULT_MANIFEST_DIR`）。 |
| `verify`（`verify_file` / `verify_catalog` / `audit`） | 独立 `stdio` 可直接执行 | 纯内存只读静态安全校验单个资产文件（JSON/PNG/ZIP/7z/RAR，含 14 项官方白名单外链审计）或核验台账目录完整性；同时传入 `file` 与 `manifestDir` 时附带 SHA-256 去重与跨版本安全 Diff。 |
| `check-updates`（`check_updates` / `updates`） | 需注入受控 `indexApi` / 会话传输 | 复用 `v6/index-api.cjs` 零 DOM 批量巡检本地台账上游更新；纯独立 `stdio` 进程无受控会话传输时安全返回 `index_transport_required`。 |
| `search`（`find` / `query`） | 需注入受控 `orchestrator` / `indexApi` | 索引站组合检索与重排；无受控传输时安全返回 `index_transport_required`。 |
| `thread`（`get_thread` / `detail`） | 需注入受控 `indexApi` | 按 17–20 位 Snowflake ID 查询作品详情、相似作品与作者档案；非法 ID 直接拦截为 `invalid_thread_id`。 |
| `probe`（`inspect` / `inspect_work`） | 需进程内注入 `LoomControllerService` / `bridge` | 单跳只读探测 Discord 双社区作品帖。因 `LoomControllerService` 为进程内 `hybridservice (direct)`，纯独立 `stdio` 子进程安全返回 `bridge_unavailable` 并提示通过 `LoomController` 或进程内桥接调用。 |

## 调用示例

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」Odysseia「末」,
command:「始」catalog「末」,
manifestDir:「始」C:\path\to\odysseia-assets「末」
<<<[END_TOOL_REQUEST]>>>
```

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」Odysseia「末」,
command:「始」verify「末」,
file:「始」C:\path\to\asset.json「末」,
manifestDir:「始」C:\path\to\odysseia-assets「末」
<<<[END_TOOL_REQUEST]>>>
```

## 安全红线

1. **零核心侵入**：不修改 `LoomControllerService.js`、`LoomSkillService.js`、`sideBrowserService.js`、页面运行时核心及其他无关插件。
2. **零凭据提取与禁代登**：`config.env` 与插件逻辑严禁存储或提取 Discord Token、索引站凭据或账号密码；独立 `stdio` 进程在缺少受控会话传输时直接阻断，不匿名或代登访问。
3. **默认不执行不导入**：所有响应 `details` 均强制声明 `executed: false`、`imported: false`、`automaticImportAllowed: false`。
4. **有界输入与严格校验**：`stdin` 体积上限 `1 MiB`（超限返回 `stdin_size_limit_exceeded`），畸形 JSON 返回 `invalid_json_input`，相对路径 `manifestDir` / `file` 与非法 Snowflake `threadId` 均前置拦截。

## 回归与校验命令

```bash
node --check VCPDistributedServer/Plugin/Odysseia/odysseia_plugin.js
node --check tests/odysseia-v8-plugin.test.js
node --test tests/odysseia-v8-plugin.test.js
node --test tests/odysseia*.test.js tests/loom-skill.test.js tests/loom-controller.test.js
node -e "const fs=require('node:fs'),assert=require('node:assert/strict'),{exportSkills}=require('./tools/odysseia/v2/export.cjs');exportSkills().then(b=>{assert.deepEqual(b,JSON.parse(fs.readFileSync('./tools/odysseia/v2/skills.create.json','utf8')));console.log('V2_EXPORT_CHECK_OK',b.length);});"
node tools/odysseia/v3/export.cjs --check
node tools/odysseia/v5/export.cjs --check
```

最新验收结果：V8 专项单测 **5/5 PASS**（`566.76 ms`，含真实 `stdio` 子进程端到端验收）；全量回归 **187/187 PASS**（`1009.08 ms`）；V2（6 项）/ V3（3 项，`19651 B`）/ V5（1 项，`21271 B`）迁移清单双向校验全部通过，`git diff --check` 零问题。