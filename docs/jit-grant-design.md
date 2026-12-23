# JIT 临时授权设计（v3）

## 目的

某个 agent 因任务需要临时看一眼敏感分区，而不给它长期开权限。

## 流程

1. agent 调 `memory_request_access(scope, reason)` 提交申请，写 `grants/` 账本。
2. 主 agent 用 `--cli=curate` 从该分区挑出具体条目，写 `staging/<principal>/<grant_id>.json` 快照副本。
3. 所有者批准后，agent 用 `memory_grant_status(req_id)` 取一次性 `grant_token`；绝不进通知消息。
4. agent 调 `memory_staged_read(grant_id, grant_token)`，服务端校验 principal + grant_id + token 哈希 + 未过期 + 未撤销 + 剩余次数，返回内容并标 `no_store`、写审计。
5. 定时 GC 与惰性过期双保险清理临时区。

## 三类令牌互不通用

- 身份令牌：长期，决定「你是谁」。
- 授权令牌 `grant_token`：单次授权 ≤10 分钟，决定「你能读这批」。
- 批准签名 `sig`：10 分钟一次性，仅用于批/拒。

## 目录与权限

`staging/<principal>/` 目录 0700、文件 0600；路径由服务端按 principal 拼接，接口不接受路径参数，跨目录一律 403。
