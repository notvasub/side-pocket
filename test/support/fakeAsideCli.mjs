// Fake `aside` CLI used by server tests. Mimics just enough of the real CLI's
// daemon token-minting flow: GET challenge, POST session, then linger until killed.
// Env:
//   DAEMON_BASE_URL    base URL of the fake daemon (required for network modes)
//   FAKE_ASIDE_MODE    ok (default) | hang | exit1 | nopost | badsig
//   FAKE_ASIDE_ARGS_FILE  if set, write JSON.stringify(process.argv.slice(2)) there first
import { writeFileSync } from 'node:fs';

const base = process.env.DAEMON_BASE_URL;
const mode = process.env.FAKE_ASIDE_MODE || 'ok';

const argsFile = process.env.FAKE_ASIDE_ARGS_FILE;
if (argsFile) {
  writeFileSync(argsFile, JSON.stringify(process.argv.slice(2)));
}

if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'exit1') {
  process.exit(1);
} else {
  let challengeId;
  try {
    const challengeRes = await fetch(`${base}/auth/daemon/challenge?clientKind=cli`);
    if (!challengeRes.ok) process.exit(2);
    const challengeBody = await challengeRes.json();
    challengeId = challengeBody.challengeId;
  } catch {
    process.exit(2);
  }

  if (mode === 'nopost') {
    process.exit(0);
  }

  try {
    await fetch(`${base}/auth/daemon/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId,
        signedChallenge: mode === 'badsig' ? 'bad' : 'test-signature'
      })
    });
  } catch {
    process.exit(2);
  }

  // Stay alive until the caller kills us, like the real CLI does after minting.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  process.exit(0);
}
