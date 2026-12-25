# Install Side Pocket

## Requirements

| | Needed |
| --- | --- |
| Host | A Mac that can run current [Aside](https://aside.com/). Apple silicon is the release validation target. Intel Macs have not been verified. Pocket’s Windows and Linux host installations are not supported. |
| Aside | Open the app, finish its own sign-in, set up a model, and install the official CLI using [Aside’s developer guide](https://aside.com/developers). Use only accounts and profiles you control. |
| Build | Git, [Node.js 24 LTS](https://nodejs.org/en/download), and its bundled npm. No global npm package installs are needed. |
| Client | An iPhone or iPad with a current Safari. Install to the Home Screen to use Web Push. |
| Network | [Tailscale](https://tailscale.com/download) connected on the Mac and phone, in the same trusted tailnet. Tailnet HTTPS permission may require an admin. |

Pocket uses local Aside capabilities that can change independently of this repository. Run `doctor` before use and after Aside upgrades. It is not a substitute for Aside Remote Control or an alternate way to enable an account feature.

## 1. Build and check

Clone the repository from its **Code** button to a permanent folder owned by your macOS user. Paths with spaces are okay. Open Terminal in that folder:

```sh
bash scripts/setup.sh
```

This runs `npm ci`, builds the installed app, and runs the compatibility check. It does not install system software, configure Tailscale, start a background service, or pair anything. To only build, use `bash scripts/setup.sh --build-only`. To run the compatibility check again after a build:

```sh
node dist/server/bin/aside-pocket.js doctor
```

Fix any `FAIL` before exposing the app to another device. A Tailscale warning can be expected before connecting your tailnet. Optional capabilities may warn even though basic sessions work; read the reported check rather than assuming all features are supported.

## 2. Connect your phone privately

On both devices, turn on Tailscale and confirm they are in the same tailnet. Check that your Mac isn’t already using the HTTPS root on the port you plan to use:

```sh
tailscale serve status
tailscale funnel status
```

If port 443 is free and not public, route **only** the Pocket loopback listener:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:8790
tailscale serve status
```

Verify Tailscale reports **tailnet only** and the target is `127.0.0.1:8790`. Keep the exact HTTPS origin Tailscale reports. If 443 is already in use, choose an unused Serve port and include it in the origin. Do not replace somebody else’s route, use Funnel, expose the daemon port, or use a path-based prefix. Pocket expects its own origin root. See the [official Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve).

Create the private configuration directory when using the default state location:

```sh
mkdir -p -m 700 "$HOME/.aside-pocket"
touch "$HOME/.aside-pocket/env"
chmod 600 "$HOME/.aside-pocket/env"
```

Edit that file with your preferred editor. Add or update this key **once**; retain any other existing settings:

```dotenv
ASIDE_POCKET_ORIGINS=https://your-mac.example-tailnet.ts.net
```

Use your exact origin, no trailing slash, and include a non-default HTTPS port if applicable. Keep the loopback bind. Do not add arbitrary origins or grant access to users you don’t trust.

## 3. Start the bridge

Start with a foreground run (Ctrl+C stops it):

```sh
node dist/server/bin/aside-pocket.js start
```

From another Terminal tab, verify the local pairing gate without making any changes:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8790/api/me
```

Expect **401** when unpaired. Open your exact HTTPS origin on the phone; you should see the pairing screen. The Mac must be awake with Aside and Tailscale connected for remote use.

For auto-start, stop the foreground instance first, review the existing job, then preview and install the per-user service:

```sh
bash scripts/install-launchd.sh --dry-run
bash scripts/install-launchd.sh
```

This replaces/restarts the existing Pocket LaunchAgent if present. Do not run it during active use. No sudo is needed for the LaunchAgent. Keep the checkout and Node binary at their installed paths. After moving either, review and reinstall the LaunchAgent.

## 4. Install and pair the mobile app

1. On the iPhone or iPad, open the Pocket HTTPS base URL in Safari. Choose **Share → Add to Home Screen**.
2. Open Pocket from its new Home Screen icon. Pair in that installed app rather than assuming Safari’s pairing session will carry over.
3. On the Mac, in a different Terminal tab, generate a code with `node dist/server/bin/aside-pocket.js pair`. Enter the one-time code inside Pocket. Treat the code, link, and QR as credentials. Use a new one if it expired or was already used.
4. Open **Settings → Enable notifications** from the installed app if you want them. A Home Screen install and the browser’s permission prompt are required.

Use a synthetic, non-sensitive task for the first check. Confirm it appears in Sessions and open its Thread. Enable Browser takeover only when you understand what is visible in the target tab and you have paused the task.

## Configuration

Configuration lives in `~/.aside-pocket/env` unless the process sets `ASIDE_POCKET_HOME` before loading it. Process environment takes priority. Never commit these values or copy a pairing store from another user.

| Setting | Default or purpose |
| --- | --- |
| `ASIDE_POCKET_ORIGINS` | Extra allowed origins, comma-separated. The exact HTTPS Pocket origin is required for the phone. |
| `ASIDE_POCKET_HOST` / `ASIDE_POCKET_PORT` | `127.0.0.1` / `8790`. Keep the bind on loopback and update the Serve target if you change the port. |
| `ASIDE_BIN` | `~/.local/bin/aside`. Set it to the installed CLI’s actual absolute path if different. |
| `ASIDE_ACCOUNT_ID` | `0`. The bridge is per configured account. If another account is needed, identify its value through an authorized local interface; do not guess or inspect credential files. |
| `ASIDE_DAEMON_URL` | `http://127.0.0.1:21420`. Local only. Do not put this port on Tailscale Serve. |
| `ASIDE_POCKET_HOME` | `~/.aside-pocket`. Set consistently for the bridge and its CLI. The default LaunchAgent does not read your Terminal environment; use the default state location unless managing the service yourself. |
| `ASIDE_POCKET_WEB_DIR` | The checkout’s `dist/web`. Rarely needs changing. |
| `ASIDE_POCKET_VAPID_SUBJECT` | Optional Web Push contact. Use your own appropriate `mailto:` or HTTPS URL rather than an example value. |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| **Server can’t be found** | Reconnect Tailscale on the phone. Check the Mac is online, DNS/HTTPS for that tailnet is enabled, and the exact Serve origin opens. A PDF error and a failing hostname are separate problems. |
| **403 or pairing fails** | Match the exact HTTPS scheme, name and port in `ASIDE_POCKET_ORIGINS`. Restart Pocket after editing config, when there is no active work. Generate a fresh pairing code and enter it in the intended Home Screen app. |
| **Aside check fails** | Open Aside and wait for it to finish launching. Verify the signed CLI is installed and its actual path is selected. Run `doctor` and include only redacted status lines in bug reports. Do not modify Aside, disable its safeguards, or substitute a token. |
| **Files not found** | Confirm the file was saved inside that session’s artifacts folder. Files intentionally excludes arbitrary Mac paths and inbound attachments, plus oversized files and links. |
| **Notifications don’t arrive** | Try the installed Home Screen app, not Safari. Re-enable notifications in Pocket after signing out and pairing again, and check the device’s settings. |
| **Login service fails** | Read local logs under `~/.aside-pocket/logs/`. Do not publish them unredacted. Reinstall the LaunchAgent after moving the checkout or Node binary. |

## Upgrade, rollback, and uninstall

- **Upgrade:** Wait for active tasks and phone control to finish. Record the current commit with `git rev-parse HEAD` and keep the state directory. Pull reviewed updates with `git pull --ff-only`, run `npm ci && npm run build` and `doctor`, then restart the per-user bridge when safe. Reopen Pocket from the Home Screen. You should not need to re-pair unless you changed its origin or cleared state.
- **Rollback:** Use a separate checkout or restore the known-good commit without discarding local changes. Rebuild that commit with its own lockfile. Point the LaunchAgent back to that checkout and restart only when idle. Preserve the state directory.
- **Uninstall the service:** Use `bash scripts/install-launchd.sh --uninstall --dry-run` then `bash scripts/install-launchd.sh --uninstall`. This leaves state and Tailscale routes alone. Disable only the Serve rule you created, using the original flags with `off` (see the official docs). Do not reset unrelated rules.
- **Lost device:** Run `node dist/server/bin/aside-pocket.js devices`, then `node dist/server/bin/aside-pocket.js revoke <id>`. Remove the device from your tailnet too if needed. Keep credentials private.
- **Erase local Pocket state** only when you intentionally want to remove every pairing and push subscription. Back up or remove the Pocket state directory after stopping the service. Never remove your Aside profile or unrelated files.
