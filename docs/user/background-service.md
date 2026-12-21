# Running Work Hub in the background

Run Work Hub as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Running a source build in the background

Because Work Hub does not publish standalone release archives yet, the built-in `work-hub service install` command is not available for source checkouts. Instead, build the server once ([Install from source](./install.md#install-from-source-recommended)) and register it with your OS user service manager.

### Linux (`systemd --user`)

1. Find your Node binary path (`command -v node`) and the `PATH` entries containing your agent CLIs (for example `~/.opencode/bin`, `~/.local/bin`, `~/.local/share/mise/shims`, or Homebrew/nvm bin directories).
2. Create `~/.config/systemd/user/work-hub.service` (replace `/path/to/node`, `/path/to/work-hub`, and `PATH` for your machine):

```ini
[Unit]
Description=Work Hub server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=%h
Environment=T3CODE_HOME=%h/.work-hub
Environment=PATH=/path/to/node-bin:%h/.opencode/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/path/to/node /path/to/work-hub/apps/server/dist/bin.mjs serve --no-browser --port 3773
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

- Add `--lan` (or `--host 0.0.0.0`) to `ExecStart` if you want to connect from other devices on your LAN or Tailnet.
- Keep your provider CLIs in `PATH` so non-interactive systemd sessions can find `opencode`, `claude`, `codex`, `pi`, etc.

3. Enable, start, and allow the user service to survive logout:

```bash
systemctl --user daemon-reload
systemctl --user enable --now work-hub.service
sudo loginctl enable-linger "$(id -un)"
```

4. Check status and generate a pairing link anytime:

```bash
systemctl --user status work-hub.service
node /path/to/work-hub/apps/server/dist/bin.mjs pair
```

5. After updating and rebuilding (`git pull --ff-only && vp i && vp run --filter work-hub build`), restart the service:

```bash
systemctl --user restart work-hub.service
```

### macOS (`launchd`)

Create `~/Library/LaunchAgents/com.workhub.server.plist` invoking `/path/to/node /path/to/work-hub/apps/server/dist/bin.mjs serve --no-browser --port 3773` with `KeepAlive` set to `true` and `EnvironmentVariables.PATH` including your Node and provider CLI bin directories, then load it with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.workhub.server.plist`.

## Manage the service (packaged releases)

Install the `work-hub` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                               |
| --------------------------------------- | --------------------------------------------------------------------- |
| Set up access from other devices        | `work-hub up`                                                         |
| Check how other devices reach it        | `work-hub status`                                                     |
| Install and start (or repair)           | `work-hub service install`                                            |
| Check status and log path               | `work-hub service status`                                             |
| Update to a newer release               | `work-hub update`                                                     |
| Restart                                 | `work-hub service restart`                                            |
| Stop and remove from startup            | `work-hub service uninstall`                                          |
| Remove service, launcher, and downloads | `work-hub uninstall` (keeps `~/.work-hub/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `work-hub pair` or `work-hub up` on the host to connect a device.
- `work-hub update` asks before restarting (pass `--yes` in scripts). Pin a version with `work-hub update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Local network access

New services bind to localhost only. Run `work-hub up --lan` (sets `T3CODE_LAN=true` in `service.env`) to listen on LAN and Tailscale addresses for direct desktop/mobile connections, or `work-hub up --no-lan` to disable it. Anyone on that network can reach the port (gated by pairing). `T3CODE_HOST` overrides `T3CODE_LAN`. Hosted `app.work-hub.example` always uses Work Hub Connect.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your Work Hub home directory (`~/.work-hub/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

- `PATH`, `T3CODE_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `work-hub service restart` after editing (and `chmod 600 ~/.work-hub/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so Work Hub starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `work-hub` path in `~/Library/LaunchAgents/com.workhub.app.service.plist`. That path stays the same across updates, so the grant carries over; a service installed by an older version moves to it on its next update and needs the grant once more.
- **Windows**: Runs windowless via Task Scheduler (`t3code-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

> Note: Signing out of Work Hub Connect does not stop or uninstall the background service.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
work-hub service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `work-hub service restart` for OOM-killer protection to take effect, or `work-hub service protect --undo` to remove it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where Work Hub keeps its data and
worktrees), **Machine overloaded** (work waiting for a CPU), or **Disk I/O waits**
(some tasks are waiting for disk reads or writes).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older T3
Code can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Run `work-hub service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run Work Hub as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                            |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                 |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status work-hub.service`, then run `work-hub service install`.                                               |
| `restart-pending`                      | Run `work-hub service restart` to switch to the newly installed version.                                                                         |

For Work Hub Connect issues, see [Work Hub Connect troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

Work Hub automatically prunes old internal history while keeping conversations. Older databases that still hold freed space show a **Reclaim** button in **Settings → Maintenance** when at least 1 GiB is reclaimable (pauses the server/agents during repair).

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
work-hub doctor          # Interactive repair (auto-stops/restarts a background service)
work-hub doctor --dry-run
work-hub doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `work-hub doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
