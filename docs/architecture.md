# Architecture

Pocket is a two-process arrangement: Aside performs the browser work; Pocket serves the phone UI and translates approved operations. The user pairs to Pocket itself. The two programs keep separate credentials and separate responsibilities.

```mermaid
flowchart LR
  Phone["iPhone or iPad\nHome Screen app"]
  Serve["Tailnet-only HTTPS\nTailscale Serve"]
  Pocket["Pocket bridge\nmacOS loopback"]
  Aside["Installed Aside\nlocal session and tab runtime"]
  Files["Files produced by\nthe selected session"]
  Phone <-->|"HTTPS + WebSocket; paired device"| Serve
  Serve <-->|"Loopback reverse proxy"| Pocket
  Pocket <-->|"Bounded local adapter"| Aside
  Pocket -->|"Read-only; session-scoped"| Files
```

## Session loop

Pocket fetches the session summary and displayed turns, subscribes to status and transcript events, and reconnects after interruptions. Actions such as queueing a message, answering an approval, changing an idle session’s model, or stopping a run have specific routes and validated payloads. They are not generic remote commands. An underlying provider, profile, or model can still reject an operation.

## Browser view and handoff

The Browser view is bound to the selected session and tab, not to the Mac desktop. Pocket relays a stream of rendered tab frames, shows the currently bound tab, and translates a small set of touch, scroll, and keyboard inputs during an explicit takeover. The user pauses the task first. Leaving control or releasing it ends that handoff. Pocket does not offer an arbitrary script box, network interception, credential retrieval, or a generic daemon proxy.

## File preview

When a session produces a supported regular file in its own artifacts directory, Pocket can show it in Files and link recognized references in the thread. The server validates the paired device, session, and opaque file identifier on each request. It does not follow links or offer arbitrary filesystem paths. Markdown and text are limited to 512 KiB; PDFs to 16 MiB and 200 pages. PDF rendering uses a local worker and canvas only, with no active document scripts, remote embeds, or interactive links.

## Dependencies and boundaries

- **Aside:** installed by the user, with their own authorized account and profile. The bridge relies on local implementation details; treat updates as compatibility changes. It is not a substitute for the documented [Aside CLI/MCP or Remote Control](https://aside.com/developers).
- **Tailscale:** supplies private network reachability and TLS. Pocket still requires independent pairing. Keep both devices in one trusted tailnet and restrict access there.
- **Web Push:** optional and uses the browser’s push service. The Mac and the apps you configure are not guaranteed to be offline.
- **Scope:** a paired device is trusted with the configured local Aside account, not merely one selected session. Pocket is not a multi-tenant service or a security boundary between people sharing that account.
