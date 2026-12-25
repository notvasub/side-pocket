# Security

Side Pocket is a single-user companion, not a hosted or multi-tenant application. Pair **only devices you trust**. A paired device can view sessions and artifacts and act with the configured Aside account’s permissions. A compromised phone, compromised Mac, or untrusted tailnet administrator is outside that boundary.

## Deployment boundary

- Keep Pocket bound to loopback. Use only private Tailscale Serve or local access. Never use Funnel, router port forwarding, or a public reverse proxy.
- Review your tailnet access rules and trust who can reach the Mac. Private routing is not a replacement for Pocket pairing.
- A phone uses a revocable Pocket device credential, not the desktop Aside credential. Keep pairing links, QR codes, cookies, and the Pocket state folder private.
- Pocket uses a bounded adapter rather than exposing arbitrary daemon requests, scripts, or filesystem paths. Remote browser control is for your own authorized session and requires a deliberate handoff. The web apps and model providers you use retain their own security policies.
- Local app data stays subject to the Mac account and software you install. Optional Web Push goes through the browser’s push provider; review what appears in device notification previews.

## Report an issue privately

Use GitHub’s **Report a vulnerability** button in the repository’s Security tab if it is enabled. Otherwise use the maintainer’s established private contact. Do not file a public issue containing a security report, log dump, credentials, screenshots of signed-in pages, identifiers, pairing codes, user content, or hostnames. A synthetic description, affected version, and expected vs. observed behavior are enough to start.

If a phone is lost, revoke it from the Mac with `node dist/server/bin/aside-pocket.js revoke <device-id>`, and remove its tailnet access if appropriate. See [uninstall and rollback](docs/installation.md#upgrade-rollback-and-uninstall).
