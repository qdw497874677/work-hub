# CLI reference (`work-hub`)

The `work-hub` command runs and manages Work Hub servers, background services, remote access, threads, workflows, and diagnostics. Run `work-hub --help` or `work-hub <command> --help` for full flags.

See [Install Work Hub](./install.md#command-line) for installation instructions.

## Running and connecting

| Command                              | Description                                                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `work-hub [path]` / `work-hub start` | Start a foreground server and open the web app (optionally in a project directory).                                                    |
| `work-hub serve`                     | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                           |
| `work-hub app [path]`                | Open a directory as a project/thread in the running desktop app.                                                                       |
| `work-hub up`                        | Interactive setup for remote access (Work Hub Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `work-hub connect`                   | Manage Work Hub Connect (`work-hub connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).               |
| `work-hub status`                    | Show how other devices can reach this host (`--json`).                                                                                 |
| `work-hub pair`                      | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                          |

## Background service and updates

| Command                     | Description                                                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work-hub service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `work-hub update [version]` | Update `work-hub` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                              |
| `work-hub install`          | Install this version as the `work-hub` command. To install the background service, run `work-hub service install`.                                  |
| `work-hub uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.work-hub/userdata` and `service.env`).                                  |

## Threads, projects, and workflows

| Command             | Description                                                                                                                                                                                                                |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work-hub thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `work-hub project`  | Manage projects on the host (e.g. `work-hub project add <path> --track <folder>`).                                                                                                                                         |
| `work-hub workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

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
| `work-hub browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `work-hub trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `work-hub triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Work Hub triage playbook.              |
| `work-hub feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
