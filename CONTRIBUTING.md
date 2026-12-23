# 贡献说明

1. 先跑 node tests/suite.mjs，确认 85 项全过；所有测试必须用 examples/demo-memory 的虚构数据，禁止依赖真实个人记忆路径。
2. 改契约请改 config/contract.json.example，然后运行 node tools/gen-doc.mjs 重新生成 docs/capabilities.md，不要手改生成物。
3. 破坏性变更必须升 major 版本并在 CHANGELOG.md 写明迁移方式。
4. 提交前自查：无真实姓名/健康/家庭/凭据/内网 IP、无 *.bak*、无日志与状态账本。
5. 隐私与权限相关改动请附对应回归测试用例。
