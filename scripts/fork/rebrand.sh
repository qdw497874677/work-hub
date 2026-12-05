#!/usr/bin/env bash
# 一键换牌（同步上游后重跑）：文案替换 → gt 重新生成 en.json → 把旧译文搬到新 key → 再生成一次 → 格式化。
# 需要 Node 26 与已装好依赖（pnpm install）。i18n 需要换牌前的 git ref 作对照，默认 HEAD（先别提交换牌结果）。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
BASE="${1:-HEAD}"
node scripts/fork/rebrand.mjs
for a in web mobile desktop; do (cd "apps/$a" && node node_modules/gt/bin/main.js generate >/dev/null); done
node scripts/fork/remap-i18n.mjs "$BASE"
for a in web mobile desktop; do (cd "apps/$a" && node node_modules/gt/bin/main.js generate >/dev/null); done
pnpm fmt
