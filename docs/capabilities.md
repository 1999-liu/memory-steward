# 能力清单（自动生成）

> 由 `tools/gen-doc.mjs` 从 `config/contract.json.example` 生成。
> **不要手改**——改契约后重跑本脚本。

- 契约版本：**8.3.1**
- 服务：memory-steward 5.4.1
- 分区：`health`、`family`、`teaching`、`research`、`ops`、`prefs`

## 工具

| 工具 | 最低等级 | 自版本 |
|---|---|---|
| `memory_status` | read | 1.0.0 |
| `memory_search` | read | 1.0.0 |
| `memory_project` | read | 3.0.0 |
| `memory_timeline` | read | 3.0.0 |
| `memory_pending` | read | 2.0.0 |
| `memory_help` | read | 1.0.0 |
| `memory_cold` | read | 4.0.0 |
| `memory_capabilities` | read | 7.0.0 |
| `memory_propose` | propose | 2.0.0 |
| `memory_challenge` | propose | 3.0.0 |
| `memory_request_access` | propose | 7.0.0 |
| `memory_grant_status` | propose | 7.0.0 |
| `memory_staged_read` | propose | 7.0.0 |
| `memory_commit` | commit | 2.0.0 |
| `memory_verify` | commit | 2.0.0 |
| `memory_audit` | commit | 4.0.0 |
| `memory_maintain` | commit | 4.0.0 |
| `memory_curate` | commit | 7.0.0 |
| `memory_grant_revoke` | commit | 7.0.0 |

## 各身份可见权限

| 身份 | 等级 | 工具数 | 可读分区 | 可提案分区 | 可写分区 |
|---|---|---|---|---|---|
| `lead` | commit | 19 | health, family, teaching, research, ops, prefs | health, family, teaching, research, ops, prefs | health, family, teaching, research, ops, prefs |
| `dsh-teammate` | propose | 13 | teaching, research, ops, prefs | teaching, research, ops, prefs | teaching, research, ops, prefs |
| `codex` | propose | 13 | teaching, research, ops, prefs | teaching, research, ops, prefs | ops, teaching |
| `claude-code` | propose | 13 | teaching, research, ops, prefs | teaching, research, ops, prefs | ops, teaching |
| `claude-desktop` | read | 8 | prefs, teaching | — | — |
| `dsh-session` | propose | 13 | teaching, research, ops, prefs | teaching, research, ops, prefs | teaching, research, ops, prefs |
| `workbuddy` | propose | 13 | teaching, research, prefs | teaching, research, ops, prefs | teaching, research |
| 未登记 | read | 8 | prefs | — | — |

## 限额

| 项 | 值 |
|---|---|
| `proposePerMinute` | 30 |
| `pendingTotal` | 500 |
| `contentChars` | 32000 |
| `deniedRotateBytes` | 5242880 |
| `archiveAfterDays` | 90 |
| `requestPerHour` | 3 |
| `denyCooldownCount` | 2 |
| `denyCooldownMinutes` | 60 |
| `stagingTtlMinutes` | 10 |
| `stagingMaxReads` | 5 |
| `stagingMaxItems` | 5 |
| `stagingMaxChars` | 20000 |
| `requestLifetimeHours` | 24 |
| `tombstoneDays` | 30 |

## 功能开关

| id | 自版本 | 状态 | 说明 |
|---|---|---|---|
| `hot_memory_freeze` | 4.0.0 | stable | 热记忆冻结：只允许 replace 改短 |
| `scope_projection` | 3.0.0 | stable | 读侧按分区投影，看不见的分区只给计数 |
| `hash_chain` | 4.0.0 | stable | 草案/账本带 prev+h 链，可检出删改 |
| `cross_scope_proposal` | 6.0.0 | stable | 看得见但无写权的分区可提草案，落库需 confirm_cross_scope |
| `sse_transport` | 6.1.0 | stable | GET /mcp 提供 SSE 长连接 |
| `jit_grant` | 7.0.0 | beta | 临时授权：申请→主 agent 挑选→你批准→只读临时区 |
| `staging_isolation` | 7.0.0 | beta | 临时区按 agent 分目录，路径由服务端拼接 |
| `access_audit` | 4.0.0 | stable | 所有读写进 audit/，可按身份/工具/动作过滤 |
| `three_dimensional_permissions` | 8.0.0 | stable | 读/提案/写三权分离；提案只看 propose_scopes |
| `plugin_notify` | 8.0.0 | beta | 临时授权申请推送到外部通知通道，带签名链接 |
| `whitelist_export` | 8.1.0 | stable | 导出只认 export-profile.md，不靠关键词黑名单 |
| `slice_validity` | 8.2.0 | stable | 切片 tags 带 valid_until 即按日期过滤 |
| `proposal_dedupe` | 8.2.0 | stable | 提案与冷库比对，≥0.95 拦截、0.90+ 警告 |
| `hot_auto_compact` | 8.2.0 | beta | 每周自动合并重复条目并把文档已承载的内容压成指针 |
| `evidence_validation` | 8.3.0 | stable | file/doc 类证据必须真实存在，假证据直接拒 |
| `consistency_check` | 8.3.0 | beta | 日期/否定/数值冲突检测，只报可疑不自动裁决 |
| `draft_merge` | 8.3.0 | stable | --cli=merge-drafts 合并多条草案并记录来源 |

## 变更历史

### 8.3.1 · 2026-12-13

澄清 write_scopes 不是免审写权限

memory_capabilities 的 you 里新增 propose_scopes、scope_rules、note，明确：write_scopes 只表示可直接落库的范围，任何提案仍需主 agent 裁决。实测 WorkBuddy 曾把 write_scopes 读成「可写」而误以为能直写。

### 8.3.0 · 2026-12-13

草案检验三件套 + 合并命令 + 积压提醒

memory_propose 新增证据校验（file 必须存在、doc 要能对上文档）与一致性检查（话题相近但日期/否定/数值冲突时标 needs_review 并附冲突原文）；新增 --cli=merge-drafts 把多条草案合成一条并记录来源；体检新增草案积压告警（>7 天）。

### 8.2.0 · 2026-12-13

切片有效期、提案查重、热记忆自动压缩、文档自动生成

memory_cold 支持 valid_from/valid_until 标签并默认过滤过期切片；memory_propose 新增两档查重（≥0.95 拦、0.90–0.95 警告）；新增 console/hot-compact.mjs 每周自动压缩热记忆（合并近似重复、文档已承载的条目压成指针）；CAPABILITIES.md 与 WORKBUDDY-接入说明.md 改由 contract 生成。

### 8.1.0 · 2026-12-13

记忆中转项目并入：导出改为白名单驱动

新增 --cli=export-workbuddy。WorkBuddy 静态背景由 export-profile.md 白名单决定（不靠关键词匹配），托管块从 4694 字符降到 620，占其 MEMORY.md 从 70% 降到 24%。原 memory-bridge 退役，定时任务换为 com.local.memory-steward-profile-sync。

### 8.0.0 · 2026-12-13 · **破坏性**

权限拆成三维；workbuddy 读权限去掉 ops

read_scopes（能看）/ propose_scopes（能提建议）/ write_scopes（能直接落库）三者独立。workbuddy 不再能读 ops（与 memory-bridge 的 dsh_internal 拦截口径对齐），但仍可对 ops 提建议。另修复：非标准文件名（如 nas-*.md）导致分区过滤失效的漏洞。

### 7.0.0 · 2026-12-13 · **破坏性**

新增临时授权（JIT）与契约发现

新增 memory_capabilities / memory_request_access / memory_grant_status / memory_staged_read / memory_curate / memory_grant_revoke；新增 staging/ 与 grants/ 账本；initialize 的 instructions 现在带契约版本。

### 6.1.0 · 2026-12-13

HTTP 传输补上 SSE 通道

GET /mcp 返回 text/event-stream，POST 回传 mcp-session-id，支持 DELETE。修复客户端每秒轮询。

### 6.0.0 · 2026-12-13 · **破坏性**

提案规则改为「看可见范围」，落库需确认

看不见的分区拒绝提案；看得见但无写权限的入队并标 cross_scope，落库需 confirm_cross_scope=true。

### 5.0.0 · 2026-12-13

冷库向量检索 + 记忆控制台

memory_cold 走向量（本地嵌入模型），仍带分区过滤；新增 8801 控制台与 只读看板。

### 4.0.0 · 2026-12-13 · **破坏性**

九项加固：身份隔离、指纹自算、hash 链、限速、归档、审计

提交改走 CLI；服务端自算 sha256；草案带链；每身份 30 条/分钟；90 天归档；访问审计上线。

## 自检清单

- [ ] GET /health 返回 ok:true
- [ ] initialize 的 serverInfo.name = memory-steward
- [ ] memory_help 的 principal 与预期一致
- [ ] tools/list 数量与 capabilities.tools 中该类身份可见的数量一致
- [ ] memory_search("健康检查") 对无 health 权限者返回 0 命中且 hidden_by_scope > 0

## 能力发现

MCP: memory_capabilities
增量: 传 since=<你缓存的版本> 只取之后的变更

每次连接先读一次；版本落后就取增量，不要全量重读文档。
