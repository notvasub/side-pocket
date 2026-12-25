import { chmod, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeviceStore } from '../../src/server/auth/devices.js';
import {
  clearDeviceCookie,
  deviceCookie,
  deviceFromCookieHeader,
  type AppEnv,
  checkOrigin,
  clientIp,
  requireDevice,
  requireOrigin,
} from '../../src/server/auth/middleware.js';
import { PairingCodes, ensureAdminKey } from '../../src/server/auth/pairing.js';
import { RateLimiter } from '../../src/server/auth/rateLimit.js';
import { Revocations } from '../../src/server/auth/revocations.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ap-auth-'));
});
afterEach(async () => {
  // A successful authentication can flush a background last-seen update.
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
});

const mode = async (p: string) => (await stat(p)).mode & 0o777;

describe('DeviceStore', () => {
  it('creates a device whose token authenticates; stores only a hash with 0600', async () => {
    const path = join(dir, 'devices.json');
    const store = await DeviceStore.open(path, { revocations: new Revocations() });
    const { device, token } = await store.create('phone');
    expect(store.authenticate(token)?.id).toBe(device.id);
    expect(store.get(device.id)?.name).toBe('phone');
    expect(store.list()).toHaveLength(1);
    expect(await mode(path)).toBe(0o600);
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain(token);
    const stored = JSON.parse(raw).devices[0];
    expect(stored.tokenHash).not.toBe(token);
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(device)).not.toContain('tokenHash');
  });

  it('rejects wrong tokens and reloads from disk', async () => {
    const path = join(dir, 'devices.json');
    const store = await DeviceStore.open(path, { revocations: new Revocations() });
    const { token } = await store.create('a');
    expect(store.authenticate('nope')).toBeNull();
    expect(store.authenticate('')).toBeNull();
    const again = await DeviceStore.open(path, { revocations: new Revocations() });
    expect(again.authenticate(token)).not.toBeNull();
  });

  it('missing file is empty', async () => {
    const store = await DeviceStore.open(join(dir, 'none.json'), { revocations: new Revocations() });
    expect(store.list()).toEqual([]);
  });

  it('revoke removes device and emits exactly once', async () => {
    const rev = new Revocations();
    const seen: string[] = [];
    rev.onRevoke((id) => seen.push(id));
    const store = await DeviceStore.open(join(dir, 'd.json'), { revocations: rev });
    const { device, token } = await store.create('x');
    expect(await store.revoke(device.id)).toBe(true);
    expect(store.authenticate(token)).toBeNull();
    expect(seen).toEqual([device.id]);
    expect(await store.revoke(device.id)).toBe(false);
    expect(await store.revoke('unknown')).toBe(false);
    expect(seen).toEqual([device.id]);
  });

  it('revoke takes effect even when the device file cannot be written', async () => {
    const rev = new Revocations();
    const seen: string[] = [];
    rev.onRevoke((id) => seen.push(id));
    const sub = join(dir, 'ro');
    await mkdir(sub);
    const store = await DeviceStore.open(join(sub, 'd.json'), { revocations: rev });
    const { device, token } = await store.create('x');
    await chmod(sub, 0o500); // writes into the folder now fail
    try {
      await expect(store.revoke(device.id)).rejects.toBeTruthy();
    } finally {
      await chmod(sub, 0o700);
    }
    expect(seen).toEqual([device.id]);
    expect(store.authenticate(token)).toBeNull();
  });

  it('persists lastSeenAt at most once per 60s', async () => {
    let t = 1_000_000;
    const path = join(dir, 'd.json');
    const store = await DeviceStore.open(path, { revocations: new Revocations(), now: () => t });
    const { token, device } = await store.create('x');
    t += 10_000;
    store.authenticate(token);
    expect(store.get(device.id)?.lastSeenAt).toBe(t);
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(await readFile(path, 'utf8')).devices[0].lastSeenAt).toBe(1_000_000);
    t += 60_000;
    store.authenticate(token);
    await new Promise((r) => setTimeout(r, 50));
    expect(JSON.parse(await readFile(path, 'utf8')).devices[0].lastSeenAt).toBe(t);
  });
});

describe('PairingCodes', () => {
  it('creates 8-char Crockford codes, single use', () => {
    const p = new PairingCodes();
    const { code } = p.create();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(p.consume(code)).toBe('ok');
    expect(p.consume(code)).toBe('used');
    expect(p.consume('ZZZZZZZZ')).toBe('invalid');
  });

  it('expires via injected clock', () => {
    let t = 0;
    const p = new PairingCodes({ now: () => t });
    const { code, expiresAt } = p.create();
    expect(expiresAt).toBe(600_000);
    t = 600_001;
    expect(p.consume(code)).toBe('expired');
  });

  it('normalizes input', () => {
    const p = new PairingCodes();
    const { code } = p.create();
    const dashed = `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase();
    expect(p.consume(dashed)).toBe('ok');
    const q2 = new PairingCodes({ maxOutstanding: 1000 });
    let found = '';
    for (let i = 0; i < 500 && !/[10]/.test(found); i++) found = q2.create().code;
    const variant = found.replace(/1/g, 'l').replace(/0/g, 'o');
    expect(q2.consume(variant)).toBe('ok');
  });

  it('4th outstanding code evicts the oldest', () => {
    const p = new PairingCodes();
    const a = p.create().code;
    const b = p.create().code;
    const c = p.create().code;
    const d = p.create().code;
    expect(p.consume(a)).toBe('invalid');
    expect(p.consume(b)).toBe('ok');
    expect(p.consume(c)).toBe('ok');
    expect(p.consume(d)).toBe('ok');
  });
});

describe('ensureAdminKey', () => {
  it('creates 0600 file and is stable', async () => {
    const path = join(dir, 'admin.key');
    const k1 = await ensureAdminKey(path);
    expect(k1.length).toBeGreaterThanOrEqual(40);
    expect(await mode(path)).toBe(0o600);
    expect(await ensureAdminKey(path)).toBe(k1);
  });
});

describe('middleware', () => {
  const ORIGIN = 'https://pocket.example.ts.net';
  const loopbackEnv = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };

  async function setup() {
    const store = await DeviceStore.open(join(dir, 'd.json'), { revocations: new Revocations() });
    const { token, device } = await store.create('p');
    const limiter = new RateLimiter({ limit: 20, windowMs: 60_000 });
    const app = new Hono<AppEnv>();
    app.use('*', requireOrigin([ORIGIN]));
    app.use('*', requireDevice({ devices: store, authFailLimiter: limiter }));
    app.post('/x', (c) => c.json({ id: c.get('device').id }));
    app.get('/x', (c) => c.json({ id: c.get('device').id }));
    return { app, token, device };
  }

  it('checkOrigin is exact match', () => {
    expect(checkOrigin(ORIGIN, [ORIGIN])).toBe(true);
    expect(checkOrigin(`${ORIGIN}/`, [ORIGIN])).toBe(false);
    expect(checkOrigin(undefined, [ORIGIN])).toBe(false);
    expect(checkOrigin(null, [ORIGIN])).toBe(false);
  });

  it('POST without Origin -> 403; wrong Origin -> 403', async () => {
    const { app, token } = await setup();
    const headers = { cookie: `ap_dev=${token}` };
    const r1 = await app.request('/x', { method: 'POST', headers }, loopbackEnv);
    expect(r1.status).toBe(403);
    expect((await r1.json()).error.code).toBe('forbidden_origin');
    const r2 = await app.request('/x', { method: 'POST', headers: { ...headers, origin: 'https://evil.example' } }, loopbackEnv);
    expect(r2.status).toBe(403);
  });

  it('allowed Origin + valid cookie -> 200 with device', async () => {
    const { app, token, device } = await setup();
    const res = await app.request(
      '/x',
      { method: 'POST', headers: { origin: ORIGIN, cookie: `other=1; ap_dev=${token}` } },
      loopbackEnv,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: device.id });
    const get = await app.request('/x', { headers: { cookie: `ap_dev=${token}` } }, loopbackEnv);
    expect(get.status).toBe(200);
  });

  it('no cookie -> 401; 21 failures from one client -> 429', async () => {
    const { app } = await setup();
    const h = { origin: ORIGIN, 'x-forwarded-for': '100.64.0.9' };
    const first = await app.request('/x', { method: 'POST', headers: h }, loopbackEnv);
    expect(first.status).toBe(401);
    expect((await first.json()).error.code).toBe('unauthorized');
    for (let i = 0; i < 19; i++) {
      expect((await app.request('/x', { method: 'POST', headers: h }, loopbackEnv)).status).toBe(401);
    }
    const limited = await app.request('/x', { method: 'POST', headers: h }, loopbackEnv);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe('rate_limited');
    // different client unaffected
    const other = await app.request(
      '/x',
      { method: 'POST', headers: { ...h, 'x-forwarded-for': '100.64.0.10' } },
      loopbackEnv,
    );
    expect(other.status).toBe(401);
  });

  it('deviceFromCookieHeader works for WS upgrades', async () => {
    const { token, device } = await setup();
    const store = await DeviceStore.open(join(dir, 'd.json'), { revocations: new Revocations() });
    expect(deviceFromCookieHeader(`a=b; ap_dev=${token}`, store)?.id).toBe(device.id);
    expect(deviceFromCookieHeader('ap_dev=bad', store)).toBeNull();
    expect(deviceFromCookieHeader(undefined, store)).toBeNull();
  });

  describe('clientIp', () => {
    async function ipFor(headers: Record<string, string>, remote?: string) {
      const app = new Hono();
      app.get('/', (c) => c.text(clientIp(c)));
      const env = remote ? { incoming: { socket: { remoteAddress: remote } } } : undefined;
      return (await app.request('/', { headers }, env)).text();
    }
    it('uses LAST X-Forwarded-For entry when peer is loopback', async () => {
      expect(await ipFor({ 'x-forwarded-for': '6.6.6.6, 100.64.0.7' }, '127.0.0.1')).toBe('100.64.0.7');
      expect(await ipFor({ 'x-forwarded-for': '6.6.6.6, 100.64.0.7' }, '::1')).toBe('100.64.0.7');
      expect(await ipFor({ 'x-forwarded-for': '6.6.6.6, 100.64.0.7' }, '::ffff:127.0.0.1')).toBe('100.64.0.7');
    });
    it('ignores X-Forwarded-For from non-loopback peers', async () => {
      expect(await ipFor({ 'x-forwarded-for': '6.6.6.6' }, '100.64.0.5')).toBe('100.64.0.5');
    });
    it("falls back to 'unknown'", async () => {
      expect(await ipFor({})).toBe('unknown');
      expect(await ipFor({ 'x-forwarded-for': '6.6.6.6' })).toBe('unknown');
    });
  });

  it('cookie helpers', () => {
    const c = deviceCookie('tok', false);
    expect(c).toBe('ap_dev=tok; Path=/; HttpOnly; SameSite=Strict; Max-Age=15552000');
    expect(c).not.toContain('Secure');
    expect(deviceCookie('tok', true)).toContain('; Secure');
    expect(clearDeviceCookie(false)).toContain('Max-Age=0');
    expect(clearDeviceCookie(true)).toContain('Secure');
  });
});
