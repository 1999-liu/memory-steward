# memory-steward

本地多 Agent 记忆治理层：把「多个 AI 客户端共享一份本机记忆」从靠 prompt 自觉，变成由服务端强制的**草案/提交两段式 + 三维权限 + 分区投影 + 可审计账本**。

> 定位：这是 **MCP 服务 + CLI**，不是独立记忆产品，也不含任何真实个人记忆数据。存储与召回依赖外部 mnemon 兼容层（SQLite + 本地嵌入）；本仓库只负责治理、隔离与审计。

## 解决什么问题

- 多 agent 并发写覆盖 → 草案 append-only 入队，主 agent 用 CLI 裁决 merged/rejected/deferred，裁决带 supersedes 与 hash 链。
- 外部客户端读到敏感内容 → 读侧按分区投影（read_scopes），看不见只给 hidden_by_scope 计数；未登记文档 fail-closed。
- 「能提建议」被误解成「可直接写」 → read / propose / write 三权分离，提案一律需主 agent 裁决。
- 临时需要看敏感条目 → JIT 授权：申请 → 主 agent 挑选 → 所有者批准 → 一次性令牌读 10 分钟只读区 → 全程审计。
- 无证据写入与前后矛盾 → 证据存在性校验、日期/否定/数值一致性可疑检测、提案查重（≥0.95 硬拦）。
- 第三方同步泄露隐私 → 白名单文件驱动导出，不靠关键词黑名单。

## 30 秒快速开始

需要 Node.js ≥ 22、SQLite 命令行 sqlite3；语义检索另需兼容 OpenAI embeddings 的本地端点（如 Ollama + bge-m3）。

```bash
cp -r config config.local
for f in config.local/*.example; do mv "$f" "${f%.example}"; done
export MEMORY_STEWARD_ROOT="$PWD/config.local"
export MEMORY_STEWARD_MNEMON_HOME="$PWD/examples/demo-memory"
export MEMORY_STEWARD_STATUS="$PWD/config.local/status.json"
node src/steward.mjs --principal=lead --cli=limits
node tests/suite.mjs          # 85 项隔离回归测试，全部使用虚构演示数据
```

以 MCP 服务方式启动（stdio）：

```bash
node src/steward.mjs --principal=demo-client
```

接入任意 MCP 客户端时，把 `--principal=<身份名>` 换成 config/principals.json.example 中登记的身份；未登记身份自动降级为只读 + 最小分区。

## 环境变量

- `MEMORY_STEWARD_ROOT`：账本、配置、staging、审计根目录；默认 `~/.local/share/memory-steward`。
- `MEMORY_STEWARD_MNEMON_HOME`：Documents 与 `data/default/mnemon.db` 所在目录；默认 `~/.mnemon`。
- `MEMORY_STEWARD_STATUS`：体检状态 JSON（供 `memory_status` 读取）；默认 `~/.local/share/memory-steward/status.json`。
- `MEMORY_STEWARD_EXPORT_TARGET`：白名单导出目标文件；不设置则只允许 `dry_run`。
- `MEMORY_STEWARD_EMBED_URL` / `MEMORY_STEWARD_EMBED_MODEL`：语义检索嵌入端点与模型；默认 `http://127.0.0.1:11434/v1/embeddings` / `bge-m3`。

## 架构

```text
MCP 客户端 (lead / propose / read) ──► src/steward.mjs
                                        ├─ 身份鉴权 + 工具裁剪 + 分区投影
                                        ├─ drafts/*.jsonl (append-only, hash 链)
                                        ├─ CLI 裁决 (--principal=lead) ──► commits/*.jsonl
                                        ├─ JIT 授权 ──► grants/ + staging/<principal>/
                                        └─ audit/*.jsonl + denied.jsonl
外部存储 (MNEMON_HOME) ──► Documents/*.md + index.json + mnemon.db (SQLite)
```

详见 docs/architecture.md、docs/capabilities.md（由 tools/gen-doc.mjs 生成）、docs/threat-model.md。

## 边界与已知限制（务必先读）

- **分区投影不是加密**：它是同一份数据上的读侧视图过滤，不是密钥隔离或 OS 级强制。
- 不提供 mnemon 存储内核；若宿主把 `mnemon_recall` 等直读工具暴露给 agent，可绕过本服务投影。
- 一个 MCP 进程对应一个 `--principal`；宿主若让多个内部 agent 共用同一进程，服务端无法区分调用者。
- 当前最小包**不含** Web 控制台、巡检脚本、launchd 部署与备份链；它们与特定宿主/NAS 耦合较深，见 TODO.md。
- 详细威胁模型见 SECURITY.md。

## 许可

Apache-2.0，见 LICENSE 与 NOTICE。
