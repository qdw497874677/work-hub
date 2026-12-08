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

Personal network enrollment connects machines to one gateway and remembers the relationship on each server. Enrollment alone gives neither browsers nor agents access to another machine's data. The machines use a separate encrypted connection; their web addresses do not have to use Tailscale or HTTPS.

1. On each machine, open **Settings → Environments → Personal network → Set up** in the web or desktop app. Choose one gateway and make the others members. Configure a listening address and port on the side that will **receive** the connection. Setup creates the local identity (OpenSSL must be available); it leaves the network switched off.
2. Open **Advanced enrollment**. On the gateway, create an invitation for the member's machine ID. Choose which side dials and enter the other side's reachable address. On the member, paste the invitation and verify the gateway fingerprint through a separate trusted channel.
3. Take the public request back to the gateway, verify the member fingerprint independently, and approve. Paste the approval on the member to finish. Complete the exchange within ten minutes. Exchange only the public text shown in the dialog, never private keys.
4. Turn on **Enable personal network** on both machines. Closing the browser does not disconnect them. Turning it off stops this machine's connections but keeps its roster; **Remove peer** drops the local trust and closes the connection. Remove the entry on the other machine as well to stop further connection attempts.

For a stopped server, `work-hub network --help` provides the same enrollment steps using files. Enrollment does not replace an existing manually provisioned identity.

### Manage a browser's access to another machine

Pair your browser with the **entry** machine. In **Settings → Environments → Personal network**, request access using the **target** machine's ID. Give the public request to a target administrator through a trusted channel. The administrator checks the entry machine's ID independently and chooses what to allow in the same settings on the target. Return the public approval and activate it in the browser session that made the request.

- **Project titles** lets you list, read and rename project titles. Existing title approvals stay limited to those operations.
- **Trusted entry, one project** lets the target administrator select a project and explicitly allow viewing its session titles, reading text files, or listing existing terminals. Text-file access is currently limited to the first 1 KiB of a regular file directly in a Linux project's root. It does not follow links. Listing terminals does not start a terminal, show its output or authorize commands. No grant here permits sending messages or editing files.

Both machines remember the approval. Refreshing the page doesn't give it to a different browser session. To change the scope, revoke the old grant and approve a new request. Use **Revoke** on either machine to stop new operations. The entry may still show a saved grant after the target revokes it, but it cannot use it. Grants last at most 24 hours.

Use HTTPS for the browser connection whenever possible. If you explicitly continue over HTTP on a trusted LAN, someone on the path between your browser and the entry machine could read or change your session, even though the connections between machines are encrypted. The entry machine acts on behalf of this session; this is not an independent signature from your device. Do not use unencrypted browser access on a public or untrusted network.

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
