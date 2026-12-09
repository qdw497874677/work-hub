# CLI reference (`work-hub`)

The `work-hub` command runs and manages Work Hub servers, background services, remote access, threads, workflows, and diagnostics. Run `work-hub --help` or `t3 <command> --help` for full flags.

See [Install Work Hub](./install.md#command-line) for installation (`curl -fsSL https://work-hub.example/install.sh | sh`, `irm https://work-hub.example/install.ps1 | iex`, or `npx t3@latest`).

## Running and connecting

| Command                        | Description                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 [path]` / `work-hub start` | Start a foreground server and open the web app (optionally in a project directory).                                                    |
| `work-hub serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                           |
| `t3 app [path]`                | Open a directory as a project/thread in the running desktop app.                                                                       |
| `work-hub up`                  | Interactive setup for remote access (Work Hub Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `work-hub connect`             | Manage Work Hub Connect (`work-hub connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).               |
| `work-hub status`              | Show how other devices can reach this host (`--json`).                                                                                 |
| `work-hub pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                          |

## Background service and updates

| Command                                   | Description                                                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work-hub service`                        | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `work-hub update [version]`               | Update `work-hub` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                              |
| `work-hub install` / `work-hub uninstall` | Install or remove the `work-hub` launcher and background service (keeps `~/.work-hub/userdata`).                                                    |

## Threads, projects, and workflows

| Command             | Description                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work-hub thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `work-hub project`  | Manage projects on the host (e.g. `work-hub project add <path> --track <folder>`).                                                                                                                            |
| `work-hub workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                        |

## Environments, auth, themes, and policy

| Command                | Description                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work-hub environment` | Name this environment on every device (`work-hub environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `work-hub auth`        | Manage pairing codes, sessions, and Work Hub Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `work-hub theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                         |
| `work-hub policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                                   |

## Diagnostics and maintenance

| Command                  | Description                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `work-hub doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `work-hub browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `work-hub trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `work-hub triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Work Hub triage playbook.              |
| `work-hub feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
