#!/usr/bin/env bash
# 仅做本地文件准备，不修改系统配置、不加载 launchd、不联网。
set -euo pipefail
PKG="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="${MEMORY_STEWARD_ROOT:-$PKG/config.local}"
if [ -e "$ROOT" ]; then
  echo "目标已存在，拒绝覆盖：$ROOT" >&2
  exit 1
fi
mkdir -p "$ROOT"
cp "$PKG"/config/*.example "$ROOT"/
for f in "$ROOT"/*.example; do mv "$f" "${f%.example}"; done
echo "已准备本地配置目录：$ROOT"
echo "下一步：设置 MEMORY_STEWARD_ROOT / MEMORY_STEWARD_MNEMON_HOME 后运行 node $PKG/src/steward.mjs --principal=lead --cli=limits"
