#!/usr/bin/env bash
# 用虚构演示数据跑通治理层：能力查询 + 85 项回归测试
set -euo pipefail
PKG="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d /tmp/memory-steward-demo.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
cp "$PKG"/config/*.example "$TMP"/
for f in "$TMP"/*.example; do mv "$f" "${f%.example}"; done
export MEMORY_STEWARD_ROOT="$TMP"
export MEMORY_STEWARD_MNEMON_HOME="$PKG/examples/demo-memory"
export MEMORY_STEWARD_STATUS="$TMP/status.json"
export MEMORY_STEWARD_EXPORT_TARGET="$TMP/peer.md"
echo '<!-- MEMORY-STEWARD:START -->
<!-- MEMORY-STEWARD:END -->' > "$TMP/peer.md"
echo '== 能力发现 =='
node "$PKG/src/steward.mjs" --principal=lead --cli=limits
echo '== 白名单导出预览 =='
node "$PKG/src/steward.mjs" --principal=lead --cli=export-workbuddy --payload='{"dry_run":true}' | head -c 400
echo
echo '== 回归测试 =='
node "$PKG/tests/suite.mjs"
