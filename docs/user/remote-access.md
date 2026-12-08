# Remote access

Drive Work Hub from your phone, browser (`app.work-hub.example`), or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## Work Hub Connect (recommended)

Work Hub Connect links your host to your other devices without router port-forwarding.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **Work Hub Connect** (note: closing the desktop app's last window stops its local server—use the [background service](./background-service.md) for unattended access).
- **CLI / headless host**: Run `work-hub up` (or `work-hub connect` / `work-hub up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `work-hub status [--json]`.
- **Other devices**: Sign in to the same Work Hub Connect account and pick the environment.

### Approve new devices

By default, any device signed into your Work Hub Connect account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `work-hub auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `work-hub auth connect-device revoke <code>`.

### More machines with Work Hub

Free Work Hub Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid Work Hub account from your account menu → **Work Hub → Link Work Hub** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `work-hub up --lan` (background service) or `work-hub serve --lan` (foreground), then run `work-hub pair` to generate a QR code / pairing URL (`work-hub://pair` opens directly in the desktop app).
- **Hosted web app (`app.work-hub.example`)**: Requires an HTTPS endpoint (Work Hub Connect or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, Work Hub Connect). Work Hub automatically learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. On Android, connections follow the saved order. For example, placing LAN and Tailscale above Work Hub Connect gives both direct routes time to respond before the app tries the relay. Reorder or add routes in **Settings → Environments** (**Add route**).

### Enroll machines in a personal network

Choose one always-on machine as the gateway. Open **Settings → Labs → Personal network** on that machine and select **Create network**. Choose an address the other machines can reach. The machines need OpenSSL, but not Tailscale or a public HTTPS certificate.

1. Copy the gateway's invitation and send it privately to the machine you want to add. On that machine, open **Join a network**, paste the invitation, and check the gateway's fingerprint. An invitation expires after ten minutes.
2. On the gateway, compare the pending machine's fingerprint with the one shown on that machine and approve it. No return code is needed. Keep the gateway reachable: the invitation uses a temporary TLS port as well as the configured connection port. Use **Advanced → Manual enrollment** if only a fixed port or the reverse connection direction is available.
3. Open your usual sidebar. In a fully paired web browser, a connected member's conversations appear alongside the others. They live on the member, not on the gateway. You do not add the environment again or approve projects individually. Only admit machines you trust with your projects.

If you open the entry machine over LAN HTTP, explicitly select **Allow for this browser** in Personal network settings. Anyone able to intercept that first connection could read or change the session. The machine-to-machine connection is still encrypted. The choice applies to that browser session only; turn it off there to cut its LAN HTTP access. This experimental browser route requires a direct connection to the entry machine's web port, using its bound hostname or a local interface address. Hosted Web and TLS-terminating reverse proxies, including Tailscale Serve, are not supported by the member route. On untrusted networks use a separately paired, securely reachable environment instead of opting into HTTP.

Closing the browser does not disconnect the machines. Turning off the network keeps the roster. Removing a member on the gateway cuts its network access without deleting conversations or revoking a separately paired direct connection. Leaving on a member removes its local trust; remove its entry on the gateway as well.

This experimental route supports the conversation sidebar without copying history. It does not yet replace a direct connection for every feature: use a directly paired environment for file transfers, terminals, device and browser streams, or other unsupported operations.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**.
- **CLI**: Run `work-hub serve --tailscale-serve` or `work-hub pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). Work Hub downloads its runtime to `~/.work-hub/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `work-hub auth session revoke <id>`.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: Work Hub lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo work-hub browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the Work Hub server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two Work Hub machines (beta) so agents on one can launch, message, delegate to, and manage threads on the other.

1. Enable **Settings → Labs → Linked environments** on **both** machines (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `work-hub environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking.
3. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

The thread continues there in a new worktree of the project with the same repository, and the copy here becomes read-only with a way to open it there. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Thread moves require a repository without Git submodules.

If the other machine's branch has commits this one lacks, the move is refused and nothing changes on either side. Repositories with Git LFS files stay on the source machine.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `work-hub auth --help`.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `work-hub pair`, `work-hub auth pairing create`, or `work-hub auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Deregister from Work Hub Connect**: Open your account menu → **Work Hub Connect → Deregister** (or `work-hub connect unlink` / `work-hub connect logout` on CLI hosts). Idle tunnels are automatically cleaned up after 5–10 minutes offline and recreated on reconnect (hosts on older versions offline for 7+ days need an update first).
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same Work Hub home, **Open in** still works locally).

## Troubleshooting

See [Work Hub Connect troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
