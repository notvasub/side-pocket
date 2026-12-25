# Install with a coding agent

Paste this into a coding agent running locally on **your Mac**:

> Set up Side Pocket from the repository I provided. Read https://github.com/notvasub/side-pocket/blob/main/docs/agent-install.md and follow the linked installation guide. Inspect what’s already installed before changing anything. Keep Pocket on my private Tailscale network, show me the exact proposed routing and startup changes before applying them, and let me enter sign-in and pairing codes myself.

## Contract for the agent

1. Verify you are on the user’s Mac in the intended repository. Check Git, Node 24 LTS, Aside and the installed CLI, and Tailscale. Direct the user to vendors’ official installers if needed. Do not download a third-party bootstrap or alter Aside’s security, subscription, or login configuration.
2. Run `bash scripts/setup.sh`. If `doctor` fails, stop at the failed prerequisite rather than trying private credentials or alternate authentication. Explain what the person can check in their own install.
3. Read `tailscale serve status` and `tailscale funnel status`. Show the exact new unused HTTPS port, loopback destination, and config-file change before the user approves them. Never enable Funnel, replace existing routes, change the tailnet’s access rules, or use a non-loopback bind. Review an existing Pocket LaunchAgent before offering auto-start. Do not restart an in-use installation.
4. Validate that the local and tailnet routes show the pairing screen and reject unpaired API requests. Let the user add Pocket to their Home Screen and enter the one-time code there. Do not request or retain the one-time link, QR, cookie, model credentials, or provider token.
5. Confirm only what was verified. Give the user their private HTTPS URL and update/rollback steps. Any demo content must be synthetic; do not open, copy, or send existing sessions or browser content as part of setup.

This guide is local setup, not approval to publish a repository, install an operating-system package without consent, grant new privileges, or expose an account to the internet.
