# Contributing

Keep changes small and test them without using someone else’s accounts, sessions, browser tabs, or files. For new UI examples or test data, invent the names and content from scratch. Data captured from a real daemon, even from a deleted session, does not belong in a pull request.

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Node.js 24 LTS is the release baseline. Some artifact-confinement and launchd behavior can only be validated on macOS. Linux runs are useful for build and protocol-independent tests; they do not establish Mac hardware, real Aside or Tailscale compatibility.

See [the architecture](docs/architecture.md) and [security policy](SECURITY.md). For an ordinary bug, include the Pocket commit, host OS and architecture, Aside and CLI versions, and steps using mock or empty sessions. Keep location, account IDs, tailnet names, tokens and all private content out of reports. If something changes pairing, the mobile viewport, file access, or browser control, include a narrowly scoped regression test.
