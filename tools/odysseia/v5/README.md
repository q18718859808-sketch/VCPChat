# Odysseia V5 — API 直连检索、单跳事件驱动与资产安全流水线

Odysseia V5 在保留 V1–V4 全部只读与受控下载能力、且不修改任何 Loom 核心的前提下，围绕**最快速率、最高精准度、最高质量**构建了宿主编排与单跳事件驱动架构。

## 1. 模块清单

| 模块 | 职责 |
| --- | --- |
| `api-search.cjs` | 索引站 `/v1/search/` 只读检索客户端：映射全量筛选与排序参数、保护 16 位以上 Discord Snowflake ID 精度、生成浏览器 `ISOLATED` 会话直调脚本，遇 `401/429` 自动降级至 DOM 兜底 |
| `ranker.cjs` | 两阶段重排与去重引擎：整合 `v2/normalize.cjs` 装饰字归一化、语义版本号与更新日期提取、同作者重复更新帖折叠，以及相关性/赞评比/时效/版本信号确定性评分 |
| `composite-probe.cjs` | 单跳复合只读快照：合并 V3 页面预检、首楼与同作者更新楼层聚合、四类获取入口拓扑（直传附件 / Bot 斜杠命令 / 门槛标记 / 14 项白名单外链脱敏审计）及 `odysseia-protect` 面板状态读取 |
| `observer-acquire.cjs` | 基于 `MutationObserver` 的事件驱动回执捕获器：替代固定轮询，支持自动点击 `jumpToPresentBar` 挂载底部临时面板、精确识别挑战/报错与硬超时安全退出 |
| `manifest.cjs` | 作品 Sidecar `.meta.json` 资产清单、SHA-256 秒级去重索引、低/中/高风险评级（纯 14 项白名单外链豁免升档）与跨版本安全回归 Diff 引擎 |
| `pipeline.cjs` | 统一宿主状态机 `Search → Rank → Inspect → Acquire → Download → Audit → Manifest`，输出分段耗时、阻断态 `needsUserAction` 早停与跨版本风险升级拦截 |
| `export.cjs` | V5 原生 Loom Skill 导出与双向校验器（`odysseia-v5-probe`） |

## 2. 原生 Skill 与迁移清单

- **已安装 Skill**：`AppData/LoomSkills/odysseia-v5-probe.skill.json`（3 步：`target_activate` → `wait 250ms` → `execute_script ISOLATED`，`21508` 字节）
- **迁移清单**：`tools/odysseia/v5/skills.create.json`（1 项，`21243` 字节）
- **SHA-256**：`89d9061e5837a36828c010e44aec82f1720106a43aa9732a949d45722164fd91`

## 3. 实机对比基准（V4 vs V5）

- **索引站 48 条组合检索**（`$likes:100+$ $tag:酒馆扩展$ -$tag:失效$` + `reaction_desc`，`total: 229`）：
  - V4（`odysseia-v2-search-next` 浏览器连翻两页）：`2,831 ms`
  - V5（`browser:5` 会话直调 `/v1/search/` 一次拉取 48 条，零 DOM 渲染）：`1,427 ms`（**-49.6% / 1.98×**，点赞 20,418→601 严格降序）
- **自动化回归**：`tests/odysseia*.test.js` + `tests/loom-skill.test.js` + `tests/loom-controller.test.js` 共 **168/168** 通过。

## 4. 安全与操作红线

- 严禁提取 Discord Token 或索引站认证凭据；浏览器直调仅在 `ISOLATED` 世界复用 `credentials: 'include'`。
- `composite-probe.cjs` 与 `odysseia-v5-probe` 静态强制禁绝 `.click()`、`dispatchEvent`、`fetch`、`localStorage`、表单提交等副作用。
- 下载与落盘统一经由 `v3/downloader.cjs` 与 `v5/manifest.cjs`：仅放行官方 Discord CDN 附件路径、禁重定向、流式大小上限、SHA-256 校验、独占 `wx` 落盘，默认 `executed: false`、`imported: false`、`automaticImportAllowed: false`，跨版本新增高危标记或非白名单外链直接阻断。

## 5. 回归与校验命令

    node --test tests/odysseia-v5*.test.js
    node --test tests/odysseia*.test.js tests/loom-skill.test.js tests/loom-controller.test.js
    node tools/odysseia/v5/export.cjs --check