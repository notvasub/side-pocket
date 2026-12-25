import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import type { SpawnCli } from '../../src/server/daemon/token.js';
import { startServer } from '../../src/server/main.js';
import { FakeDaemon } from '../support/fakeDaemon.js';

const fakeCliPath = fileURLToPath(new URL('../support/fakeAsideCli.mjs', import.meta.url));

const children: ChildProcess[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  }
});

const spawnCli: SpawnCli = (args, env) => {
  const child = spawn(process.execPath, [fakeCliPath, ...args], { env, stdio: 'ignore' });
  children.push(child);
  return child;
};

async function boot() {
  const fake = await FakeDaemon.start();
  cleanups.push(() => fake.close());
  // Background daemon calls at startup must never fail the test.
  fake.setHandler('sessions.listPreviewItems', () => []);
  fake.setHandler('sessions.list', () => []);
  fake.setHandler('repl.close', () => ({}));
  const home = await mkdtemp(join(tmpdir(), 'ap-home-'));
  const webDir = await mkdtemp(join(tmpdir(), 'ap-web-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  cleanups.push(() => rm(webDir, { recursive: true, force: true }));
  await writeFile(join(webDir, 'index.html'), '<!doctype html><title>pocket</title>');
  const env = {
    ASIDE_POCKET_HOME: home,
    ASIDE_DAEMON_URL: fake.url,
    ASIDE_POCKET_WEB_DIR: webDir,
    ASIDE_BIN: 'unused'
  };
  const running = await startServer({ env, port: 0, spawnCli });
  return { running, home, fake };
}

describe('startServer', () => {
  it('boots, serves API/static/admin, rejects unknown upgrades, and closes cleanly', async () => {
    const { running, home } = await boot();
    let closed = false;
    cleanups.push(async () => {
      if (!closed) await running.close();
    });

    const me = await fetch(`${running.url}/api/me`);
    expect(me.status).toBe(401);
    expect(me.headers.get('content-type')).toContain('application/json');
    await me.json();

    const index = await fetch(`${running.url}/`);
    expect(index.status).toBe(200);
    expect(await index.text()).toBe('<!doctype html><title>pocket</title>');

    const wsUrl = running.url.replace('http://', 'ws://');
    const outcome = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`${wsUrl}/nope`);
      ws.on('open', () => resolve('open'));
      ws.on('error', () => resolve('error'));
      ws.on('close', () => resolve('close'));
    });
    expect(outcome).not.toBe('open');

    const key = (await readFile(join(home, 'admin.key'), 'utf8')).trim();
    const pair = await fetch(`${running.url}/admin/pair`, {
      method: 'POST',
      headers: { 'X-Aside-Pocket-Admin': key }
    });
    expect(pair.status).toBe(200);
    const body = (await pair.json()) as { code: string };
    expect(typeof body.code).toBe('string');
    expect(body.code.length).toBeGreaterThan(0);

    await running.close();
    closed = true;
    await expect(fetch(`${running.url}/api/me`)).rejects.toThrow();
  });
});
