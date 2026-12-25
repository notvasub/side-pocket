# Side Pocket

**An installable iPhone and iPad companion for Aside.** Start a session, follow the thread, review an approval, or open a generated file without going back to your Mac.

Side Pocket runs on your Mac and connects over your own Tailscale network. It is an independent project, not an Aside product or a hosted service. It does not install Aside, change your provider plan, or replace Aside’s official Remote Control.

[Install](docs/installation.md) · [Set up with an agent](docs/agent-install.md) · [How it works](docs/architecture.md) · [Security](SECURITY.md) · [Contribute](CONTRIBUTING.md)

## A look at Pocket

These are screenshots of the running app with mock sessions. No real accounts, sessions, or browser data are shown.

| 1. Find a session | 2. Start a session | 3. Follow a thread |
| :---: | :---: | :---: |
| [<img src="docs/screenshots/sessions-iphone.png" width="220" alt="iPhone Sessions screen with Running and Recent sections and a New session button">](docs/screenshots/sessions-iphone.png) | [<img src="docs/screenshots/new-session-iphone.png" width="220" alt="New session sheet with a draft prompt, checked Claude Sonnet row, and a Reasoning slider">](docs/screenshots/new-session-iphone.png) | [<img src="docs/screenshots/thread-iphone.png" width="220" alt="Thread showing a mock coastal trip task, a linked PDF artifact, and a reply composer">](docs/screenshots/thread-iphone.png) |

**Once paired:** tap **+** to start a task, or open one from **Sessions**. In a running task, you can [follow its agents](docs/screenshots/agents-iphone.png), [review an approval](docs/screenshots/approval-iphone.png), or [view its browser tab](docs/screenshots/browser-iphone.png). Tap an artifact in the thread or open **⋯ → Files** to [preview a PDF](docs/screenshots/files-pdf-iphone.png).

[<img src="docs/screenshots/workspace-ipad-dark.png" width="845" alt="Dark-mode landscape iPad showing the session list and selected thread side by side">](docs/screenshots/workspace-ipad-dark.png)

On a wide iPad, the session list stays visible alongside the thread. Select any image to open it full size.

## What you can do

| From Pocket | What it does |
| --- | --- |
| **Sessions** | Start a task, find an existing session, and distinguish running, waiting, and idle work. On a wide iPad, the list stays beside the selected session. |
| **Thread and Agents** | Follow live output, reply or queue a message, stop a run, answer a permission request, and open its subagents. |
| **Model picker** | Pick a model for a new session, or change an idle session’s model and reasoning for its next turn. |
| **Browser** | See the task’s bound browser tab. Pause the task before taking control; hand control back when done. |
| **Files** | Open that session’s Markdown, text, or PDF artifacts without downloading them. PDFs have a page picker and zoom. |
| **Notifications** | Opt in to completion and approval alerts from the installed Home Screen app. |

## Quick start

1. On the Mac, install and open [Aside](https://aside.com/) and install its official [CLI](https://aside.com/developers). Install **Node.js 24 LTS**, Git, and [Tailscale](https://tailscale.com/download). Connect the Mac and iPhone or iPad to the same trusted tailnet.
2. Clone and build:
   ```sh
   git clone https://github.com/notvasub/side-pocket.git
   cd side-pocket
   bash scripts/setup.sh
   ```
   Setup installs the locked dependencies, builds Pocket, and checks the local environment. It does not install system software or change your network.
3. Follow the [installation guide](docs/installation.md#2-connect-your-phone-privately) to configure **Tailscale Serve**, install the optional login service, and pair your phone. Start with a task in a non-sensitive browser profile.

Pocket is a macOS host application with a mobile web client. The compatibility check is required after updating Aside; its public CLI does not guarantee the internal capabilities this bridge uses. See the [support boundaries](docs/installation.md#requirements).

### Set up with a coding agent

Copy this into a coding agent that is running **on your Mac**:

> Help me install Side Pocket from this repository. Follow https://github.com/notvasub/side-pocket/blob/main/docs/agent-install.md. Inspect the local setup first. Keep it on my private Tailscale network, show me any changes to routing or startup before making them, and let me handle sign-in and the one-time pairing link myself.

## How it works

```text
 iPhone / iPad             Your Mac
 ┌────────────────┐       ┌─────────────────┐       ┌────────────────────┐
 │ Home Screen app├─HTTPS►│ Pocket bridge    ├─local►│ Aside + browser tab│
 │ Paired device  │◄──WS──┤ 127.0.0.1 only   │       │ Separate install   │
 └────────────────┘       └─────────────────┘       └────────────────────┘
            Private Tailscale Serve; never Funnel
```

The bridge translates a small set of Pocket operations into local session and browser actions. The mobile client never gets the Aside credential or a generic connection to the daemon. See [the architecture](docs/architecture.md) for the session, browser-frame, and file flows.

## Troubleshooting and maintenance

- Start with [setup and troubleshooting](docs/installation.md#troubleshooting), or run `node dist/server/bin/aside-pocket.js doctor`.
- See the [upgrade, rollback, and uninstall guide](docs/installation.md#upgrade-rollback-and-uninstall) before changing a working install.
- For a bug report, include versions and a synthetic reproduction. Do not attach pairing URLs, hostnames, session exports, cookies, or private files.

## Licensing

Original Side Pocket code is [MIT-licensed](LICENSE). Third-party code and fonts retain their own terms; see [third-party notices](THIRD_PARTY_NOTICES.md). Aside and Tailscale are installed separately.
