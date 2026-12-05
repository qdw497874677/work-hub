#!/usr/bin/env bash
# 同步上游 pingdotgg/t3code：fetch → main 快进 → 开一个把 main 合进 work 的 PR。
# 全程不 rebase、不 force-push。详见 docs/fork/UPSTREAM.md。
#
# 用法:
#   scripts/fork/sync-upstream.sh            # 只做 fetch，并显示 main 落后上游多少、会不会快进
#   scripts/fork/sync-upstream.sh --apply    # 快进 main 并推送，建 sync/upstream-<日期> 分支（work + main 合并）并推送，再开 PR 到 work
set -euo pipefail

UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"
FORK_REPO="${FORK_REPO:-qdw497874677/work-hub}"
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1

cd "$(git rev-parse --show-toplevel)"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "工作区不干净，先提交或暂存。" >&2; exit 1
fi

git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "$UPSTREAM_URL"
git fetch upstream main
git fetch origin main work

ahead=$(git rev-list --count origin/main..upstream/main)
echo "上游比 origin/main 多 ${ahead} 个提交。"
if ! git merge-base --is-ancestor origin/main upstream/main; then
  echo "origin/main 不是 upstream/main 的祖先：main 上混进了自己的提交，不能快进。请先查清楚，不要在 main 上提交。" >&2
  exit 1
fi
if [[ "$ahead" == "0" ]]; then echo "已是最新。"; exit 0; fi
if [[ $APPLY -eq 0 ]]; then echo "（预览模式；加 --apply 才会推送和开 PR）"; exit 0; fi

# 1. main 快进并推送（--ff-only 的推送：不带 --force）
git checkout -q main
git merge --ff-only upstream/main
git push origin main

# 2. 从 work 拉同步分支，把 main 合进来（merge，不 rebase）
branch="sync/upstream-$(date +%Y%m%d)-$(git rev-parse --short upstream/main)"
git checkout -q -b "$branch" origin/work
if ! git merge --no-ff main -m "merge: upstream t3code $(git rev-parse --short upstream/main) into work"; then
  echo "合并有冲突。就在分支 $branch 上解决、提交、推送，然后手动开 PR（见 docs/fork/UPSTREAM.md 的「冲突热点」）。" >&2
  exit 2
fi
git push -u origin "$branch"

# 3. 开 PR。fork 里 `gh pr create` 默认会指向上游仓库，必须显式写 --repo 和 --base。
gh pr create --repo "$FORK_REPO" --base work --head "$branch" \
  --title "merge: upstream t3code $(git rev-parse --short upstream/main)" \
  --body "把上游 main（$(git rev-parse --short upstream/main)，${ahead} 个新提交）合入 work。merge 提交，不 rebase。合并前跑门禁：typecheck、lint、test、i18n:check。"
