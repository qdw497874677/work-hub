# 上游同步说明（Work Hub = t3code 的非官方 fork）

Work Hub 是 [pingdotgg/t3code](https://github.com/pingdotgg/t3code)（T3 Tools Inc.，MIT）的非官方 fork，与 T3 无关。商标规则见根目录 `TRADEMARK.md`（它指的是**上游**的商标）。

## fork 基线

| 项               | 值                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| 上游仓库         | `pingdotgg/t3code`（remote 名 `upstream`）                                                                          |
| fork 基线 commit | `5f43964b488ffe1bbdeddc8eaf35a5ad8950df5f`（`fix(server): finish force stop when the target run settles (#49486)`） |
| 建立 fork 的日期 | 2026-12-05                                                                                                          |

每次同步上游后，在文末「同步记录」追加一行（日期、上游 commit）。

## 分支约定

- **`main`**：只用来跟上游。**永远不在 main 上提交自己的改动**，只允许从 `upstream/main` 快进（fast-forward）。
- **`work`**：我们的集成分支，也是 GitHub 默认分支。所有自己的改动都以 PR 合入 work。
- **功能分支**：从 `work` 拉出，命名 `feat/…`、`fix/…`、`chore/…`，PR 的 base 选 `work`。
- **同步分支**：`sync/upstream-<日期>-<上游短 sha>`，由 `scripts/fork/sync-upstream.sh` 生成。
- **不 rebase 已推送的分支，不 force-push。** 同步一律用 merge。

> 注意：在 fork 仓库里 `gh pr create` 默认会把 PR 开到**上游** pingdotgg/t3code。必须写 `--repo qdw497874677/work-hub --base work`。网页上开 PR 也要确认 base 仓库是自己的。

## 怎么同步上游

推荐直接用脚本：

```bash
scripts/fork/sync-upstream.sh          # 预览：上游多了多少个提交，main 能不能快进
scripts/fork/sync-upstream.sh --apply  # 快进 main → 推送 → 建 sync 分支并把 main 合进 work → 开 PR
```

手动步骤等价于：

1. `git fetch upstream main`
2. `git checkout main && git merge --ff-only upstream/main && git push origin main`（不能快进就说明 main 被污染了，先查清楚）
3. `git checkout -b sync/upstream-YYYYMMDD origin/work && git merge --no-ff main`
4. 解冲突、跑门禁（`pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm i18n:check`、`pnpm fmt:check`），推送，开 PR 到 `work`，合并方式用 **merge commit**（不要 squash，否则下次同步会重复冲突）。

上游节奏很快（调研时近 30 天约 7,400 个提交），**建议每周至少同步一次**，越晚越难合。

## 冲突热点（换牌改动尽量集中）

换牌改动的原则：**能用配置、常量、新增文件解决的，不动上游文件的内容**。动了的上游文件如下，同步时优先检查这些：

- 品牌常量集中在 `packages/shared/src/brand.ts`（见 rebrand PR）；其他代码尽量只引用这里。
- 用户可见文案：`apps/web`、`apps/desktop`、`apps/mobile` 的 i18n 资源（`en.json`、`zh.json` 等）里带 T3 的字符串。上游改文案会和我们冲突，解决时保留我们的品牌词，吸收他们的其余改动。
- 应用标识：`apps/desktop` 的打包配置、`apps/mobile/app.config.*`、`packaging/`。
- 图标/logo：`assets/`、`apps/*/public/`、`apps/*/resources/` 下的文件被整体替换；上游更新这些文件时，**保留我们的版本**。
- `.github/workflows/*.yml`：每个 job 的 `if:` 守卫（见下），`ci.yml` 的 `runs-on`。上游新增 job 后，运行 `python3 scripts/fork/guard-workflows.py <文件>` 补齐。
- `README.md` 顶部的 fork 声明、`LICENSE`（追加了我们的版权行）。

### 内部标识符为什么没全改

monorepo 内部的 `@t3tools/*` 包名、`oxlint-plugin-t3code`、目录名、源码里的类型/变量名，**不对外发布、用户看不到**，改它们会让每次同步在成百上千个 import 上冲突，所以**暂不改**。改了的是用户看得见、或会和官方版互相干扰的：CLI 命令名、数据目录、应用 id、URL scheme、默认域名、遥测/云端默认值。若以后要把包发布到 npm，需要再做一轮包名替换（需单独评估）。

## 关掉的 GitHub Actions

做法：给上游工作流的**每个 job** 加 `if: github.repository == 'pingdotgg/t3code'`（已有 `if` 的并入括号里），在 fork 里自然跳过；日后要启用某条，把对应守卫去掉并配好密钥。`scripts/fork/guard-workflows.py` 幂等，可重复运行。

**保留（普通 CI）**：

- `ci.yml`：changes / lint / build / test / test_web / test_server / rust / mobile_native_static_analysis / release_smoke / check。把原来的 Blacksmith 付费 runner 改成「上游仓库用 Blacksmith，其他仓库用 `ubuntu-24.04`（mobile 静态分析用 `macos-latest`）」；缓存令牌 `T3_TASK_CACHE_READ_TOKEN` 在 fork 里为空，可选输入，不影响运行。
- `agent-context-budget.yml`：轻量的 PR 检查，无密钥，保留。

**关掉**（所有 job 加守卫）：

| 工作流                                                                                                                                                                                                  | 为什么关                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `release.yml`、`release-desktop.yml`                                                                                                                                                                    | 发布、签名、公证、发 npm/GitHub Release、Discord 公告，需要上游密钥                |
| `publish-aur.yml`                                                                                                                                                                                       | 发布到 AUR，需要上游密钥                                                           |
| `deploy-relay.yml`、`relay-preview.yml`、`relay-preview-cleanup.yml`                                                                                                                                    | 部署 T3 Connect 的 Cloudflare relay                                                |
| `web-preview.yml`                                                                                                                                                                                       | 部署 Vercel 预览，需要 Vercel 令牌                                                 |
| `desktop-macos-preview.yml`、`desktop-macos-preview-publish.yml`                                                                                                                                        | macOS 预览构建与发布                                                               |
| `mobile-android-apk.yml`、`mobile-dev-client.yml`、`mobile-eas-*.yml`（5 个）、`mobile-nitro-cd.yml`、`mobile-fingerprint-check.yml`、`mobile-fingerprint-label.yml`、`mobile-showcase-screenshots.yml` | Expo EAS / TestFlight / Play 构建与提交，需要上游账号与密钥                        |
| `pr-limits.yml`、`pr-size.yml`、`pr-vouch.yml`、`issue-vouch.yml`、`issue-labels.yml`、`stale-needs-more-info.yml`                                                                                      | 上游的贴标签、限额、担保（vouch）、关闭陈旧 issue 机器人，依赖上游的标签与社区规则 |
| `thread-transfer-report.yml`                                                                                                                                                                            | 给上游 PR 发评论的报告机器人                                                       |
| `windows-tests.yml`                                                                                                                                                                                     | 手动触发，用 Blacksmith Windows runner，fork 里没有                                |

> 有些 job 上游本来就带 `github.repository == 'pingdotgg/t3code'`（如 `deploy-relay`、`mobile-nitro-cd`、`publish-aur`），这次不重复添加。

## 同步记录

| 日期       | 合入的上游 commit    | 备注      |
| ---------- | -------------------- | --------- |
| 2026-12-05 | `5f43964b48`（基线） | fork 建立 |
