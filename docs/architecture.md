# 架构

## 分层

1. **热记忆投影**：有字节上限的 USER.md / MEMORY.md，可由治理服务在冻结模式下仅允许改短（replace）。
2. **Documents 权威层**：Markdown 正文 + index.json（只存元数据与 contentHash）；一篇文档同一时刻只有一个权威源。
3. **冷库**：SQLite `insights` 表存事实切片、标签、有效期、可选向量 BLOB；切片必须带 `doc:<id>` 与 `dochash:<前12位>` 供过期/孤儿检测。
4. **治理层（本仓库）**：MCP 服务端 + CLI，负责身份、权限、草案、裁决、授权、审计、白名单导出；不拥有存储内核。

## 写入路径（草案/提交两段式）

- 任何 agent 调用 `memory_propose` → 追加一行到 `drafts/<principal>-YYYY-MM-DD.jsonl`（O_APPEND，带 `prev+h` 链、证据、必要时 `cross_scope` 标记）。
- 裁决由唯一 `commit` 身份在命令行执行 `--cli=commit --principal=lead`，写 `commits/*.jsonl`；每条草案只有一次终态，改写用 `supersedes`。
- 提交时服务端自算目标文件 sha256，提交者填的值只作对照；指纹不符标 `hash_mismatch`。
- 一致性检查只报可疑（日期/否定/数值冲突），判断权留给人。

## 读取路径

- `memory_search` 按 `read_scopes` 实时过滤 Documents；未登记分区的文档 fail-closed 返回 `hidden_unregistered`。
- `memory_cold` 先按 `doc -> scope` 映射过滤，再按 tags 的 `valid_from/valid_until` 过滤过期切片；有嵌入端点时走向量检索，否则退化关键词。
- 所有读写进 `audit/*.jsonl`，只记标识与哈希、不记正文。

## 并发模型

- 草案文件 append-only，多进程并发追加不互相覆盖。
- 提交串行由 `--principal=lead` 完成。
- 全局限速 30 条/分钟/身份、待审积压上限 500。

## 与外部宿主的关系

本服务通过 `MEMORY_STEWARD_MNEMON_HOME` 读取外部存储，通过 `MEMORY_STEWARD_STATUS` 读取体检状态，通过 `MEMORY_STEWARD_EXPORT_TARGET` 可选白名单导出到另一个客户端的托管块。宿主负责启动进程与映射 principal，本服务负责在进程内强制权限。
