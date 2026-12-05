#!/usr/bin/env node
// Rebrands upstream T3 text and identifiers to Work Hub. Idempotent; rerun after every upstream sync.
// Usage: node scripts/fork/rebrand.mjs [--dry]. Intentional leftovers are listed in docs/fork/UPSTREAM.md.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const dry = process.argv.includes("--dry");
const files = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
  encoding: "buffer",
  maxBuffer: 1 << 28,
})
  .toString("utf8")
  .split("\0")
  .filter(Boolean);

const SKIP =
  /^(patches\/|LICENSE|TRADEMARK\.md|README\.md|pnpm-lock\.yaml|docs\/fork\/|scripts\/fork\/|third-party-licenses\/|\.repos\/|\.github\/readme\/|packages\/shared\/src\/(git|paletteSearch|t3McpToolPresentation|hostClassification)\.test\.ts$)|\.(png|jpe?g|gif|webp|ico|icns|woff2?|ttf|otf|tgz|zip|gz|a|so|dylib|node|wasm|mp4|mov|pdf|jar|keystore|lockb)$|(^|\/)node_modules\//;

const HOST_PLACEHOLDER = "work-hub.example";

// 顺序重要：长的、具体的在前。
const RULES = [
  // GitHub 来源链接 → 本 fork（git 守卫 `github.repository == 'pingdotgg/t3code'` 不含 github.com/ 前缀，不受影响）
  [/(github\.com[/:])(?:pingdotgg|t3tools)\/t3code/g, "$1qdw497874677/work-hub"],
  // 展示名
  [/T3 CODE/g, "WORK HUB"],
  [/T3 [Cc]ode/g, "Work Hub"],
  [/T3 [Cc]onnect/g, "Work Hub Connect"],
  [/T3 Chat/g, "Work Hub"],
  [/T3 Tools,? Inc\.?/g, "Work Hub"],
  [/T3 Tools/g, "Work Hub"],
  // 域名 → 保留的占位域名（RFC 2606，不解析、不属于任何人）
  [
    /\b(?:ingest|clerk|relay|preview|latest\.app|nightly\.app|app|env\.example)\.t3\.codes\b/g,
    (m) => m.replace(/t3\.codes$/, HOST_PLACEHOLDER),
  ],
  [/\bt3\.codes\b/g, HOST_PLACEHOLDER],
  [/\bt3\.chat\b/g, `chat.${HOST_PLACEHOLDER}`],
  [/\b(legal|privacy)@t3\.tools\b/g, `$1@${HOST_PLACEHOLDER}`],
  [/\bhello@t3tools\.com\b/g, `hello@${HOST_PLACEHOLDER}`],
  [/\bt3tools\.com\b/g, HOST_PLACEHOLDER],
  [/\bt3\.tools\b/g, HOST_PLACEHOLDER],
  // 应用 id / 协议
  [/com\.t3tools\.t3code/g, "com.workhub.app"],
  [/com\.t3tools\./g, "com.workhub."],
  [/t3code-dev:\/\//g, "work-hub-dev://"],
  [/t3code:\/\//g, "work-hub://"],
  [/t3code-dev\b/g, "work-hub-dev"],
  [/x-scheme-handler\/t3code/g, "x-scheme-handler/work-hub"],
  [/t3code\.service/g, "work-hub.service"],
  [/t3code-preview/g, "work-hub-preview"],
  [/(["'`])t3code:\1/g, "$1work-hub:$1"],
  [/t3code(?=\(\?:-)/g, "work-hub"],
  [/--scheme t3code\b/g, "--scheme work-hub"],
  [/"user-agent": "t3code"/g, '"user-agent": "work-hub"'],
  [/t3code-task/g, "work-hub-task"],
  [/registry\.npmjs\.org\/t3\//g, "registry.npmjs.org/work-hub/"],
  // 数据目录 ~/.t3
  [/(?<=[/"'`~\s(\[{=:,])\.t3(?![\w.-])/g, ".work-hub"],
  // CLI 命令名：`t3 <子命令>`、`t3` 反引号
  [
    /(?<![\w@./:$-])t3 (connect|service|auth|workflow|update|serve|pair|up|thread|browser|triage|release|policy|feedback|doctor|theme|install|environment|uninstall|trace|status|project|runtime|version|checkpoint|start|--help|--version)\b/g,
    "work-hub $1",
  ],
  [/`t3`/g, "`work-hub`"],
  [/work-hub\\\.codes/g, "work-hub\\.example"],
  [/t3\\\.codes/g, "work-hub\\.example"],
  [/com\\\.t3tools\\\.t3code/g, "com\\.workhub\\.app"],
  [/com\\\.t3tools\\\./g, "com\\.workhub\\."],
  [/\bt3 v(?=\$|\d)/g, "work-hub v"],
  [/T3-Code/g, "Work-Hub"],
  [/Application Support\/T3Code\//g, "Application Support/Work Hub/"],
  [/Program Files(\\{1,2})T3Code(\\{1,2})/g, "Program Files$1Work Hub$2"],
  [/Policies(\\{1,2})T3Tools\1T3Code/g, "Policies$1WorkHub"],
  [/T3Tools\.Policies\.T3Code/g, "WorkHub.Policies.WorkHub"],
  [/usr\/share\/doc\/t3code\//g, "usr/share/doc/work-hub/"],
  [/StartupWMClass: "com\.workhub\.T3Code"/g, 'StartupWMClass: "com.workhub.app"'],
  [/<strong>T3<\/strong> Code/g, "<strong>Work</strong> Hub"],
  [/aria-label="T3"/g, 'aria-label="Work Hub"'],
  [/alt="T3"/g, 'alt="Work Hub"'],
  [/T3 Server/g, "Work Hub Server"],
  [/T3 SQLite/g, "Work Hub SQLite"],
  [/new T3 home/g, "new Work Hub home"],
  [/T3(\s+)Connect\b/g, "Work Hub$1Connect"],
  [/"T3", "blue"/g, '"WH", "blue"'],
  [/T3's\b/g, "Work Hub's"],
  [/T3 Account/g, "Work Hub Account"],
  [/T3 CONNECT/g, "WORK HUB CONNECT"],
  [/T3 Nitro/g, "Work Hub Nitro"],
  [/T3 MCP/g, "Work Hub MCP"],
  [/\b(Open|in|to|from|on) T3(?=["'`.,;:)!?\s]|$)/g, "$1 Work Hub"],
  [/\bapp: "T3"/g, 'app: "Work Hub"'],
  [/text: "T3", color/g, 'text: "WH", color'],
  [/accessibilityLabel="T3"/g, 'accessibilityLabel="Work Hub"'],
  // 其余把 “T3” 当产品名的散文（“T3 thread”“T3 home”…），后面跟小写单词
  [/(?<!interface |class |type |new )\bT3\b(?= +(?!extends|implements)[a-z])/g, "Work Hub"],
];

// 可执行文件名（npm 包名/bin/`t3.exe`/`t3.cmd`/launcher）只在这批文件里改；别处的 "t3" 多是测试里的 id。
const CLI_FILES =
  /^(apps\/desktop\/src\/app\/(DesktopCliCommand|DesktopCliShim|DesktopClerk)[^/]*\.ts|apps\/server\/(package\.json|vite\.config\.ts|integration\/TransferBudgetV2Fixture\.integration\.ts)|apps\/server\/src\/(binCli|binMain|serviceLauncher[^/]*|entrypoint\.test|serverRuntimeState\.test)\.ts|apps\/server\/src\/cli\/[^/]+\.ts|apps\/server\/src\/cloud\/(pinnedRuntime[^/]*|selfUpdate\.test|serviceLauncherClient[^/]*)\.ts|apps\/server\/src\/environment\/ServerEnvironment\.test\.ts|scripts\/(build-cli-archive[^/]*|build-npm-launcher[^/]*|install\.ps1|install\.test\.ts|smoke-cli-archive\.ts|smoke-desktop-app\.ts|check-changed\.ts)|scripts\/lib\/windows-jsign\.test\.ts|scripts\/npm-launcher\/[^/]+|\.github\/scripts\/ci-changes\.cjs|packages\/ssh\/src\/(launcherTestHarness|tunnel\.test|auth)\.ts)$/;
const applyCli = (src) =>
  src
    .replace(/(["'`])t3(\.exe|\.cmd|\.mjs)?\1/g, (_m, q, ext) => `${q}work-hub${ext ?? ""}${q}`)
    .replace(/\bbin\/t3(?=["'`\s])/g, "bin/work-hub")
    .replace(/\bt3\.(exe|cmd|mjs)\b/g, "work-hub.$1")
    .replaceAll("alias-t3", "alias-work-hub");
// 远端/安装脚本里的 shell 片段：可执行文件 t3 → work-hub（归档名 t3-<版本>-… 保持不变，与 cliRelease.ts 一致）
const SHELL_FILES = /^(packages\/ssh\/src\/tunnel\.ts|scripts\/install\.sh)$/;
const applyShell = (src) =>
  src
    .replace(/command -v t3\b/g, "command -v work-hub")
    .replace(/\/t3"/g, '/work-hub"')
    .replace(/Another t3 at/g, "Another work-hub at");
// 自定义 URL scheme / 服务名里的 "t3code"：只在这些文件里改（别处的 "t3code" 多是示例项目名或 localStorage 键）
const SCHEME_FILES =
  /^(apps\/desktop\/scripts\/electron-launcher\.mjs|apps\/desktop\/src\/electron\/ElectronProtocol(\.test)?\.ts|apps\/desktop\/src\/app\/DesktopLinuxUrlHandler\.test\.ts|apps\/mobile\/app\.config\.ts|apps\/mobile\/modules\/t3-agent-notifications\/.*\.kt|apps\/mobile\/src\/features\/agent-awareness\/androidNotifications\.ts|packages\/shared\/src\/(codexAuthHandoff|providerAuthReturnUrl\.test|promptLinks)\.ts|scripts\/(build-desktop-artifact|mobile-showcase)\.ts|apps\/server\/src\/cloud\/bootService(\.test)?\.ts|apps\/server\/src\/serviceLauncher\.ts)$/;
const applyScheme = (src) => src.replace(/(["'`])t3code\1/g, "$1work-hub$1");
const applyFilter = (src) => src.replace(/--filter([ =])t3\b/g, "--filter$1work-hub");

export const applyRules = (src, file = "") => {
  let out = RULES.reduce((o, [re, to]) => o.replace(re, to), src);
  if (CLI_FILES.test(file)) out = applyCli(out);
  if (SCHEME_FILES.test(file)) out = applyScheme(out);
  if (SHELL_FILES.test(file)) out = applyShell(out);
  // 非英文译文里的品牌词（“T3-Home”“T3 ホーム”…）：键是哈希，值可以随便改
  if (/i18n\/translations\/(?!en\.json)/.test(file))
    out = out.replace(/T3-Code/g, "Work Hub").replace(/\bT3\b/g, "Work Hub");
  return applyFilter(out);
};

let changed = 0;
const per = new Map();
for (const f of import.meta.main ? files : []) {
  if (SKIP.test(f)) continue;
  let buf;
  try {
    buf = NodeFS.readFileSync(f);
  } catch {
    continue;
  }
  if (buf.includes(0)) continue;
  const src = buf.toString("utf8");
  const out = applyRules(src, f);
  if (out !== src) {
    changed++;
    per.set(f, 1);
    if (!dry) NodeFS.writeFileSync(f, out);
  }
}
if (import.meta.main) console.log(`${dry ? "[dry] " : ""}${changed} files changed`);
