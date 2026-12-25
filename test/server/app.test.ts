import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceStore } from '../../src/server/auth/devices.js';
import type { AppEnv } from '../../src/server/auth/middleware.js';
import { PairingCodes } from '../../src/server/auth/pairing.js';
import { RateLimiter } from '../../src/server/auth/rateLimit.js';
import { Revocations } from '../../src/server/auth/revocations.js';
import { ConflictError, TabAccessError } from '../../src/server/errors.js';
import { createApp, type PushApi } from '../../src/server/http/app.js';
import { samplePdf } from '../fixtures/samplePdf.js';
import type { SessionsService } from '../../src/server/core/sessions.js';

const ORIGIN = 'https://pocket.example.ts.net';
const LOCAL_ORIGIN = 'http://127.0.0.1:8787';
const ADMIN_KEY = 'test-admin-key-0123456789';
const ADMIN = { 'X-Aside-Pocket-Admin': ADMIN_KEY };

interface Harness {
  app: Hono<AppEnv>;
  dir: string;
  clock: { now: number };
  revoked: string[];
  devices: DeviceStore;
  pairing: PairingCodes;
  sessions: { list: ReturnType<typeof vi.fn>; modelOptions: ReturnType<typeof vi.fn>; changeModel: ReturnType<typeof vi.fn>; listArtifacts: ReturnType<typeof vi.fn>; previewArtifact: ReturnType<typeof vi.fn>; artifactPdf: ReturnType<typeof vi.fn> };
  control: { grab: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>; act: ReturnType<typeof vi.fn> };
  push: {
    publicKey: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
    unsubscribe: ReturnType<typeof vi.fn>;
    sendTest: ReturnType<typeof vi.fn>;
  };
}

let h: Harness;

async function setup(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'ap-app-'));
  const clock = { now: 1_000_000 };
  const revocations = new Revocations();
  const revoked: string[] = [];
  revocations.onRevoke((id) => revoked.push(id));
  const devices = await DeviceStore.open(join(dir, 'devices.json'), { revocations, now: () => clock.now });
  const pairing = new PairingCodes({ ttlMs: 600_000, now: () => clock.now });
  const sessions = {
    list: vi.fn().mockResolvedValue([]),
    modelOptions: vi.fn().mockResolvedValue({ current: null, models: [], blockedReason: null }),
    changeModel: vi.fn().mockResolvedValue({ id: 's1', modelLabel: 'target' }),
    listArtifacts: vi.fn().mockResolvedValue([]),
    previewArtifact: vi.fn().mockResolvedValue({ name: 'Fixture.md', text: '# Fixture' }),
    artifactPdf: vi.fn().mockResolvedValue(samplePdf())
  };
  const control = {
    grab: vi.fn().mockResolvedValue(undefined),
    release: vi.fn().mockResolvedValue(undefined),
    act: vi.fn().mockResolvedValue({ ok: true })
  };
  const push = {
    publicKey: vi.fn().mockReturnValue('pub-key'),
    subscribe: vi.fn().mockResolvedValue(undefined),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
    sendTest: vi.fn().mockResolvedValue({ sent: 2 })
  };
  const app = createApp({
    origins: [LOCAL_ORIGIN, ORIGIN],
    serverVersion: '9.9.9',
    sessions: sessions as unknown as SessionsService,
    control,
    devices,
    pairing,
    adminKey: ADMIN_KEY,
    push: push as unknown as PushApi,
    pairLimiter: new RateLimiter({ limit: 5, windowMs: 60_000, now: () => clock.now }),
    authFailLimiter: new RateLimiter({ limit: 100, windowMs: 60_000, now: () => clock.now }),
    secureCookie: true
  });
  return { app, dir, clock, revoked, devices, pairing, sessions, control, push };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return h.app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
    body: JSON.stringify(body)
  });
}

async function pairDevice(name = 'phone'): Promise<{ cookie: string; id: string }> {
  const { code } = h.pairing.create();
  const res = await post('/api/pair', { code, deviceName: name });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie')!;
  const cookie = setCookie.split(';')[0]!;
  const body = (await res.json()) as { device: { id: string } };
  return { cookie, id: body.device.id };
}

beforeEach(async () => {
  h = await setup();
});

afterEach(async () => {
  await rm(h.dir, { recursive: true, force: true });
});

describe('security headers', () => {
  it('are set on success, error and 404 responses', async () => {
    for (const res of [
      await h.app.request('/api/sessions'),
      await h.app.request('/nope'),
      await h.app.request('/admin/devices', { headers: ADMIN })
    ]) {
      expect(res.headers.get('content-security-policy')).toBe(
        "default-src 'self'; img-src 'self' blob: data:; connect-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
      );
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    }
  });
});

describe('auth gates', () => {
  it('uses the existing paired-device gate for files and never accepts a path as an artifact ID', async () => {
    const base = '/api/sessions/s1/artifacts';
    const id = 'a'.repeat(64);
    expect((await h.app.request(base)).status).toBe(401);
    expect((await h.app.request(`${base}/${id}`)).status).toBe(401);
    expect(h.sessions.listArtifacts).not.toHaveBeenCalled();
    expect(h.sessions.previewArtifact).not.toHaveBeenCalled();
    const { cookie } = await pairDevice();
    const list = await h.app.request(base, { headers: { cookie } });
    expect(list.status).toBe(200);
    expect(list.headers.get('cache-control')).toBe('private, no-store');
    expect(await list.json()).toEqual([]);
    expect(h.sessions.listArtifacts).toHaveBeenCalledExactlyOnceWith('s1');
    expect((await h.app.request(`${base}/invalid%2Ffile.md`, { headers: { cookie } })).status).toBe(404);
    expect(h.sessions.previewArtifact).not.toHaveBeenCalled();
    const file = await h.app.request(`${base}/${id}`, { headers: { cookie } });
    expect(file.status).toBe(200);
    expect(file.headers.get('cache-control')).toBe('private, no-store');
    expect(file.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await file.json()).toEqual({ name: 'Fixture.md', text: '# Fixture' });
    expect(h.sessions.previewArtifact).toHaveBeenCalledExactlyOnceWith('s1', id);
  });

  it('gates PDFs, requires a PDF API fetch, and sends verified types as non-inline uncacheable data', async () => {
    const id = 'a'.repeat(64);
    const path = `/api/sessions/s1/artifacts/${id}/pdf`;
    const accept = 'application/pdf';
    expect((await h.app.request(path, { headers: { accept } })).status).toBe(401);
    expect(h.sessions.artifactPdf).not.toHaveBeenCalled();
    const { cookie } = await pairDevice();
    expect((await h.app.request('/api/sessions/s1/artifacts/invalid%2Ffile.pdf/pdf', { headers: { cookie, accept } })).status).toBe(404);
    expect((await h.app.request(path, { headers: { cookie, accept: 'text/html,*/*' } })).status).toBe(406);
    expect(h.sessions.artifactPdf).not.toHaveBeenCalled();
    const response = await h.app.request(path, { headers: { cookie, accept } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(samplePdf());
    expect(h.sessions.artifactPdf).toHaveBeenCalledExactlyOnceWith('s1', id);
  });

  it('model routes require a paired device and the same trusted origin as session sends', async () => {
    const path = '/api/sessions/s1/model';
    const req = { modelId: 'second/target', effort: 'off',
      expected: { id: 'first/current', effort: 'low', speed: 'standard' } };
    expect((await h.app.request(path)).status).toBe(401);
    expect((await post(path, req)).status).toBe(401);
    expect(h.sessions.modelOptions).not.toHaveBeenCalled();
    expect(h.sessions.changeModel).not.toHaveBeenCalled();
    const { cookie } = await pairDevice();
    expect((await post(path, req, { cookie, origin: 'https://not-the-pocket.example' })).status).toBe(403);
    expect((await post(path, { ...req, permissionMode: 'full-access' }, { cookie })).status).toBe(400);
    expect((await post(path, { ...req, expected: { ...req.expected, profileId: 'other' } }, { cookie })).status).toBe(400);
    expect(h.sessions.changeModel).not.toHaveBeenCalled();
    expect((await h.app.request(path, { headers: { cookie } })).status).toBe(200);
    expect(h.sessions.modelOptions).toHaveBeenCalledExactlyOnceWith('s1');
    const updated = await post(path, req, { cookie });
    expect(await updated.json()).toEqual({ id: 's1', modelLabel: 'target' });
    expect(h.sessions.changeModel).toHaveBeenCalledExactlyOnceWith('s1', req);
  });

  it('GET /api/sessions without cookie -> 401', async () => {
    const res = await h.app.request('/api/sessions');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: 'Device not authorized' } });
    expect(h.sessions.list).not.toHaveBeenCalled();
  });

  it('POST without Origin -> 403 forbidden_origin', async () => {
    const { cookie } = await pairDevice();
    const res = await h.app.request('/api/push/test', { method: 'POST', headers: { cookie } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('forbidden_origin');
    expect(h.push.sendTest).not.toHaveBeenCalled();
  });

  it('POST /api/pair without Origin -> 403', async () => {
    const { code } = h.pairing.create();
    const res = await h.app.request('/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'x' })
    });
    expect(res.status).toBe(403);
  });

  it('unknown /api route with device -> 404 not_found JSON', async () => {
    const { cookie } = await pairDevice();
    const res = await h.app.request('/api/does-not-exist', { headers: { cookie } });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_found');
  });
});

describe('pairing', () => {
  it('happy path sets HttpOnly SameSite=Strict cookie that authorizes /api/me', async () => {
    const { code } = h.pairing.create();
    const res = await post('/api/pair', { code, deviceName: 'My Phone' });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie')!;
    expect(setCookie).toMatch(/^ap_dev=/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Secure');
    const body = (await res.json()) as { device: { id: string; name: string } };
    expect(body.device.name).toBe('My Phone');
    expect(Object.keys(body.device).sort()).toEqual(['id', 'name']);

    const me = await h.app.request('/api/me', { headers: { cookie: setCookie.split(';')[0]! } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ device: body.device, serverVersion: '9.9.9' });
  });

  it('reused code -> 410 used', async () => {
    const { code } = h.pairing.create();
    expect((await post('/api/pair', { code, deviceName: 'a' })).status).toBe(200);
    const res = await post('/api/pair', { code, deviceName: 'b' });
    expect(res.status).toBe(410);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('used');
  });

  it('expired code -> 410 expired', async () => {
    const { code } = h.pairing.create();
    h.clock.now += 700_000;
    const res = await post('/api/pair', { code, deviceName: 'a' });
    expect(res.status).toBe(410);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('expired');
  });

  it('invalid code -> 400 invalid_code', async () => {
    const res = await post('/api/pair', { code: 'ZZZZZZZZ', deviceName: 'a' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_code');
  });

  it('bad body -> 400 invalid_input', async () => {
    const res = await post('/api/pair', { code: '' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_input');
  });

  it('6th pair attempt in a minute -> 429', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await post('/api/pair', { code: 'ZZZZZZZZ', deviceName: 'a' })).status).toBe(400);
    }
    const res = await post('/api/pair', { code: 'ZZZZZZZZ', deviceName: 'a' });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
  });
});

describe('admin routes', () => {
  it('reject missing or wrong key', async () => {
    expect((await h.app.request('/admin/devices')).status).toBe(401);
    const res = await h.app.request('/admin/devices', { headers: { 'X-Aside-Pocket-Admin': 'wrong' } });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(ADMIN_KEY);
    const pair = await h.app.request('/admin/pair', { method: 'POST', headers: { 'X-Aside-Pocket-Admin': 'wrong' } });
    expect(pair.status).toBe(401);
  });

  it('reject any Origin header even with the right key', async () => {
    const res = await h.app.request('/admin/devices', { headers: { ...ADMIN, origin: ORIGIN } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('forbidden_origin');
  });

  it('POST /admin/pair returns code, expiresAt and https url', async () => {
    const res = await h.app.request('/admin/pair', { method: 'POST', headers: ADMIN });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: string; expiresAt: number; url: string };
    expect(body.code).toMatch(/^[0-9A-Z]{8}$/);
    expect(body.expiresAt).toBe(1_000_000 + 600_000);
    expect(body.url).toBe(`${ORIGIN}/pair#code=${body.code}`);
    // The code works.
    expect((await post('/api/pair', { code: body.code, deviceName: 'p' })).status).toBe(200);
  });

  it('GET /admin/devices lists and POST /admin/revoke revokes (204) or 404', async () => {
    const { id } = await pairDevice('tablet');
    const list = await h.app.request('/admin/devices', { headers: ADMIN });
    const devices = (await list.json()) as { id: string; name: string }[];
    expect(devices.map((d) => d.id)).toEqual([id]);
    expect(JSON.stringify(devices)).not.toContain('tokenHash');

    const rev = await h.app.request('/admin/revoke', {
      method: 'POST',
      headers: { ...ADMIN, 'content-type': 'application/json' },
      body: JSON.stringify({ id })
    });
    expect(rev.status).toBe(204);
    expect(h.revoked).toEqual([id]);

    const again = await h.app.request('/admin/revoke', {
      method: 'POST',
      headers: { ...ADMIN, 'content-type': 'application/json' },
      body: JSON.stringify({ id })
    });
    expect(again.status).toBe(404);
  });
});

describe('logout', () => {
  it('revokes the device, clears the cookie and the old cookie stops working', async () => {
    const { cookie, id } = await pairDevice();
    const res = await post('/api/logout', {}, { cookie });
    expect(res.status).toBe(204);
    expect(h.revoked).toEqual([id]);
    const cleared = res.headers.get('set-cookie')!;
    expect(cleared).toMatch(/^ap_dev=;/);
    expect(cleared).toContain('Max-Age=0');
    const me = await h.app.request('/api/me', { headers: { cookie } });
    expect(me.status).toBe(401);
  });
});

describe('control', () => {
  it('grab and release call the service with device.id', async () => {
    const { cookie, id } = await pairDevice();
    const grab = await post('/api/sessions/s1/control', { action: 'grab', targetId: 't1' }, { cookie });
    expect(grab.status).toBe(204);
    expect(h.control.grab).toHaveBeenCalledWith(id, 's1', 't1');
    const release = await post('/api/sessions/s1/control', { action: 'release', targetId: 't1' }, { cookie });
    expect(release.status).toBe(204);
    expect(h.control.release).toHaveBeenCalledWith(id, 's1', 't1');
  });

  it('rejects a malformed session id with 400', async () => {
    const { cookie } = await pairDevice();
    const res = await post('/api/sessions/bad%20id/control', { action: 'grab', targetId: 't1' }, { cookie });
    expect(res.status).toBe(400);
    expect(h.control.grab).not.toHaveBeenCalled();
  });

  it('grab conflict -> 409 grab_held', async () => {
    h.control.grab.mockRejectedValue(new ConflictError('grab_held', 'Another device controls this tab'));
    const { cookie } = await pairDevice();
    const res = await post('/api/sessions/s1/control', { action: 'grab', targetId: 't1' }, { cookie });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('grab_held');
  });

  it('act calls the service with device.id and returns {ok:true}', async () => {
    const { cookie, id } = await pairDevice();
    const req = { sessionId: 's1', targetId: 't1', frameW: 100, frameH: 200, action: 'click', x: 5, y: 6 };
    const res = await post('/api/control', req, { cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.control.act).toHaveBeenCalledWith(id, req);
  });

  it('ConflictError no_grab -> 409 no_grab', async () => {
    h.control.act.mockRejectedValue(new ConflictError('no_grab', 'Grab the tab first'));
    const { cookie } = await pairDevice();
    const res = await post(
      '/api/control',
      { sessionId: 's1', targetId: 't1', frameW: 1, frameH: 1, action: 'back' },
      { cookie }
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('no_grab');
  });

  it('TabAccessError -> 403 tab_access', async () => {
    h.control.act.mockRejectedValue(new TabAccessError());
    const { cookie } = await pairDevice();
    const res = await post(
      '/api/control',
      { sessionId: 's1', targetId: 't1', frameW: 1, frameH: 1, action: 'reload' },
      { cookie }
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('tab_access');
  });

  it('invalid control body -> 400 invalid_input', async () => {
    const { cookie } = await pairDevice();
    const res = await post('/api/control', { action: 'explode' }, { cookie });
    expect(res.status).toBe(400);
    expect(h.control.act).not.toHaveBeenCalled();
  });
});

describe('push', () => {
  it('key, subscribe, unsubscribe and test call the stub with device.id', async () => {
    const { cookie, id } = await pairDevice();

    const key = await h.app.request('/api/push/key', { headers: { cookie } });
    expect(await key.json()).toEqual({ publicKey: 'pub-key' });

    const subscription = { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } };
    const sub = await post('/api/push/subscribe', { subscription }, { cookie });
    expect(sub.status).toBe(204);
    expect(h.push.subscribe).toHaveBeenCalledWith(id, subscription);

    const unsub = await post('/api/push/unsubscribe', { endpoint: subscription.endpoint }, { cookie });
    expect(unsub.status).toBe(204);
    expect(h.push.unsubscribe).toHaveBeenCalledWith(id, subscription.endpoint);

    const test = await post('/api/push/test', {}, { cookie });
    expect(test.status).toBe(200);
    expect(await test.json()).toEqual({ sent: 2 });
    expect(h.push.sendTest).toHaveBeenCalledWith(id);
  });

  it('push routes require a device', async () => {
    expect((await h.app.request('/api/push/key')).status).toBe(401);
  });
});

describe('session routes', () => {
  it('GET /api/sessions calls sessions.list', async () => {
    const { cookie } = await pairDevice();
    h.sessions.list.mockResolvedValue([{ id: 's1' }]);
    const res = await h.app.request('/api/sessions?scope=all&q=hello', { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: 's1' }]);
    expect(h.sessions.list).toHaveBeenCalledWith('all', 'hello');
  });
});
