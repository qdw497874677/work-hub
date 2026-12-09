<p align="center">
  <img src="./assets/prod/work-hub-black-web-icon-192x192.png" width="80" height="80" alt="Work Hub placeholder logo (WH)" />
</p>

<h1 align="center">Work Hub</h1>

<p align="center">A self-hosted control plane for coding agents.</p>

> **Unofficial fork, unrelated to T3.** Work Hub is an independent, unofficial fork of
> [t3code](https://github.com/pingdotgg/t3code) by T3 Tools Inc., used under the MIT License. It is **not**
> affiliated with, endorsed by, or maintained by T3 Tools Inc. or any "T3" product. The name, logos and icons
> here are our own placeholders. Nothing in this repository is an official T3 distribution. Hosted T3 services
> are not used: telemetry is off by default, and the Clerk/relay cloud ("Connect") features are disabled and
> hidden unless you configure your own deployment.

Work Hub runs coding agents on your machine and gives them one interface (desktop, web, mobile). It works with
Claude Code, Codex, OpenCode, Pi, and any [ACP](./docs/user/providers-acp.md) agent that is set up on your computer.

## Status

This is an early-stage fork. There are no official release builds or package-manager listings yet. Build from source.

- Desktop, web and CLI build from this repository (`work-hub` command, data in `~/.work-hub`).
- Telemetry is off by default and sends nothing unless you set both `T3CODE_TELEMETRY_HOST` and `T3CODE_TELEMETRY_KEY` and opt in.
- Cloud sign-in and the hosted relay are disabled by default. See [`.env.example`](./.env.example) to wire up your own.
- Placeholder URLs use `work-hub.example` (RFC 2606) and do not resolve.

## Build and run locally from source

Install [Vite+](https://viteplus.dev/guide/) (`vp` provides the pinned Node and `pnpm` versions from `package.json`):

```bash
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex
```

Clone the repository, install dependencies, and build the local server + web UI:

```bash
git clone https://github.com/qdw497874677/work-hub.git
cd work-hub
vp i
vp run --filter work-hub build
```

Start the server (stores runtime data in `~/.work-hub` by default):

```bash
# Start server and open the web UI in your browser
node apps/server/dist/bin.mjs

# Or run headless (add --lan for LAN/Tailscale access, or --port <port>)
node apps/server/dist/bin.mjs serve --port 3773
```

Open the one-time pairing URL printed at startup, or generate a new one anytime with `node apps/server/dist/bin.mjs pair`.

- Full local install guide (shell wrapper, LAN/Tailscale, updates): [docs/user/install.md](./docs/user/install.md#install-from-source-recommended)
- Running a source build as a background service (`systemd --user` / `launchd`): [docs/user/background-service.md](./docs/user/background-service.md#running-a-source-build-in-the-background)
- Active development with hot reload (`vp run dev`): [docs/operations/00_development.md](./docs/operations/00_development.md#first-checkout)
- Architecture overview: [docs/internals/01_architecture.md](./docs/internals/01_architecture.md)

Some docs still describe the upstream product; they are being updated over time.

## Branches and syncing with upstream

`main` only tracks upstream `pingdotgg/t3code`; our work lives on `work` (the default branch). See
[docs/fork/UPSTREAM.md](./docs/fork/UPSTREAM.md) for the sync procedure, the baseline commit, and the list of
conflict hotspots.

## License and attribution

The source code is licensed under the [MIT License](./LICENSE). The original copyright notice of
T3 Tools Inc. is preserved there, and our own copyright line is added.

This project is derived from [t3code](https://github.com/pingdotgg/t3code). T3 Tools Inc.'s trademarks and
branding are **not** licensed to this project; we do not use them. See [TRADEMARK.md](./TRADEMARK.md), which describes
upstream's policy and is kept for reference.
