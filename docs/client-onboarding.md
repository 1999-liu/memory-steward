# 接入新客户端

## 1. 登记身份

在 `config/principals.json.example` 的 `principals` 下新增一项，至少包含 `class`（read / propose / commit）、`allow`（工具白名单）、`read_scopes`、`propose_scopes`、`write_scopes`。未登记身份自动降级为 read + prefs 最小集。

`commit` 全局只允许一个身份，且不要给 MCP 连接使用；提交只走本机 CLI。

## 2. 启动进程

```bash
node src/steward.mjs --principal=<身份名>
```

stdio 模式下把本进程作为客户端的 MCP server 命令；如客户端支持 Streamable HTTP，可自行在前面加反向代理并补认证。

## 3. 连接后第一件事

调 `memory_capabilities` 拿契约版本、可见工具、限额和变更历史；若本地缓存版本落后，用 `since=<版本>` 只取增量。文档可能过时，capabilities 不会。

## 4. 三条规矩

1. 提案不是写入：`memory_propose` 只入队，主 agent 裁决后才生效。
2. `write_scopes` 不是免审写权限：只决定主 agent 是否需要代补写入权限。
3. 先查重再写：先 `memory_search` / `memory_cold`，再决定 add 还是 replace；无 evidence 的提案会被驳回。

## 5. 自检清单

见 `docs/capabilities.md` 末尾的自检清单。
