# Install Work Hub

> **Work Hub is an unofficial fork and has no packaged releases yet.** The download, package-manager and app-store instructions on this page were inherited from upstream and describe distribution channels that do not exist for Work Hub. Build from source (see the repository README) until releases are published.

Work Hub runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install Work Hub on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch Work Hub first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Install from source (recommended)

Until packaged releases are published, build and run the local server directly from this repository.

### 1. Install the toolchain

Install [Vite+](https://viteplus.dev/guide/) (`vp` automatically manages the pinned Node and `pnpm` versions from `package.json`):

```bash
# macOS / Linux
curl -fsSL https://vite.plus | bash
```

```powershell
# Windows (PowerShell)
irm https://vite.plus/ps1 | iex
```

### 2. Clone and build the server

```bash
git clone https://github.com/qdw497874677/work-hub.git
cd work-hub
vp i
vp run --filter work-hub build
```

On Windows, clone with `git clone -c core.longpaths=true https://github.com/qdw497874677/work-hub.git`.

`vp run --filter work-hub build` builds the web UI (`apps/web/dist`), bundles the server CLI (`apps/server/dist/bin.mjs`), and copies the web assets into `apps/server/dist/client` so the server serves both API and UI from one command.

### 3. Start the server and pair

```bash
# Start the server and open Work Hub in your browser (data stored in ~/.work-hub)
node apps/server/dist/bin.mjs

# Or start headless without opening a browser
node apps/server/dist/bin.mjs serve --port 3773

# Allow LAN / Tailscale connections (still gated by one-time pairing)
node apps/server/dist/bin.mjs serve --lan --port 3773

# Expose over Tailscale Serve HTTPS
node apps/server/dist/bin.mjs serve --tailscale-serve --port 3773
```

Open the one-time pairing URL printed at startup. To pair another browser or phone later, run in a second terminal:

```bash
node apps/server/dist/bin.mjs pair
# Or over Tailscale Serve HTTPS:
node apps/server/dist/bin.mjs pair --tailscale
```

Pass `--base-dir <path>` (or set `T3CODE_HOME=<path>`) to keep state in a separate directory instead of `~/.work-hub`.

### 4. Optional: add a `work-hub` command to your `PATH`

On macOS / Linux, create a thin wrapper in `~/.local/bin/work-hub` (make sure `~/.local/bin` is on your `PATH`):

```bash
mkdir -p ~/.local/bin
cat > ~/.local/bin/work-hub <<EOF
#!/usr/bin/env sh
exec "$(command -v node)" "$PWD/apps/server/dist/bin.mjs" "\$@"
EOF
chmod +x ~/.local/bin/work-hub
```

You can then run `work-hub`, `work-hub serve`, `work-hub pair`, `work-hub status`, or `work-hub doctor` from any directory.

### 5. Run in the background and update

- To keep the source-built server running across logins/reboots, follow [Running a source build in the background](./background-service.md#running-a-source-build-in-the-background).
- To update your local installation later:

```bash
cd /path/to/work-hub
git pull --ff-only
vp i
vp run --filter work-hub build
```

Then restart your server (or background service).

## Command line

> Requires a published `v*` CLI release on [GitHub Releases](https://github.com/qdw497874677/work-hub/releases) (built by `.github/workflows/release-cli.yml`). If no release has been published yet, use [Install from source](#install-from-source-recommended) above.

Install the `work-hub` command to `~/.local/bin` (no Node.js or compiler required):

```bash
# macOS (Apple Silicon) / Linux
curl -fsSL https://raw.githubusercontent.com/qdw497874677/work-hub/work/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/qdw497874677/work-hub/work/scripts/install.ps1 | iex
```

Set `T3CODE_VERSION=<ver>` to pin a release tag. When npm publishing is enabled for a release, you can also run via Node.js (`>=20.11`):

```bash
npx @qdw497874677/work-hub@latest
# or install globally:
npm install -g @qdw497874677/work-hub
```

| Task                          | Command                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------- |
| Start server and open web app | `work-hub` (or `t3 ./my-project`)                                             |
| Start server without browser  | `work-hub serve`                                                              |
| Set up remote access          | `work-hub up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `work-hub service install` ([Background service](./background-service.md))    |
| Update                        | `work-hub update`                                                             |
| Reclaim database space        | `work-hub doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `work-hub uninstall`                                                          |

If `work-hub` reports a server is already running, connect with `work-hub pair` or pass a separate `--base-dir`. Run `work-hub --help` for all commands.

### Intel Macs

There is no standalone `work-hub` binary for Intel Macs—use the desktop app, or follow [Install from source](#install-from-source-recommended) above.

## Desktop app

Choose your installer on the [download page](https://work-hub.example/download) or install via a package manager:

| Platform                | Command                                                          |
| ----------------------- | ---------------------------------------------------------------- |
| macOS                   | `brew install --cask t3-code`                                    |
| Windows                 | `winget install T3Tools.T3Code` or `scoop install extras/t3code` |
| Debian / Ubuntu         | `sudo apt install ./Work-Hub-*.deb`                              |
| Arch Linux              | `yay -S t3code-bin` (or `yay -S t3code-nightly-bin`)             |
| Nix (flakes, Nix 2.30+) | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`     |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

- **Ubuntu and Debian**: Install the `.deb` package. Work Hub asks for your password when it installs an update.
- **Linux AppImage**: Make the file executable and run it directly (`chmod +x ./Work-Hub-*.AppImage && ./Work-Hub-*.AppImage`). Extracted copies cannot update themselves. If you already extracted the app, point your shortcut to the original AppImage. On Ubuntu or Debian, you can also install the `.deb` and use its launcher.
- **Arch Linux**: Update AUR packages with your AUR helper (`yay -Syu`).
- **NixOS / Home Manager**: Add `pkgs.t3code` to `environment.systemPackages` or `home.packages` (`t3code-desktop` launches the app; `work-hub` is included). Update via Nix rather than the in-app updater.

### The `work-hub` command

The desktop app bundles `work-hub` and sets it up on first launch (manage anytime under **Settings → About → t3 command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `t3 app` (or `t3 app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). Work Hub manages its own server runtime inside WSL automatically. With **WSL only** on, the `work-hub` command installs inside that distro, where it uses the same server and data as the app.

## Mobile app

Install from the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.workhub.app) (QR codes are also in **Settings → About → Mobile app**). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- Store builds work with both Stable and Nightly servers. Optional Android beta APKs are under [Android beta releases](https://github.com/qdw497874677/work-hub/releases?q=android-beta-).
- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Work Hub's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 work-hub serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how Work Hub works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating Work Hub](./updating.md): keep apps, servers, and providers up to date.
