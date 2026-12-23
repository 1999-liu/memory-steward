# 安全策略与威胁模型

## 强制边界（服务端执行）

- 身份分级 commit / propose / read：MCP 连接看不到 memory_commit，提交只能走本地 CLI --principal=lead。
- 三维权限：读、提案、写独立；提案一律入队，不直接改正式记忆。
- 分区投影 + fail-closed：未登记分区匹配的文档不返回内容。
- JIT 临时授权：身份令牌、授权令牌、批准签名三者命名空间隔离；授权只读、限时、限次、审计。
- hash 链与审计：草案/提交/质疑账本带 prev+h 链，读写进 audit/。

## 明确不承担的边界

- **不是加密**：同库不同身份看到不同视图，拿到磁盘文件（mnemon.db / Documents 正文）即绕过投影。
- **不能阻止宿主直读工具**：若宿主把 mnemon_recall 等不经本服务的工具暴露给 agent，本服务无法约束。
- **不能区分共享 MCP 进程内的多个内部 agent**：需要宿主支持 per-agent MCP 配置。
- 嵌入端点、只读端点等均未内置鉴权；暴露到网络前必须自行加反向代理与认证。

## 报告漏洞

不要公开贴真实数据或令牌。请通过 GitHub Security Advisory 私下报告，附最小复现步骤与影响范围。

## 已知未修复项

见 TODO.md。在敏感数据场景使用前，请先读 docs/threat-model.md。
