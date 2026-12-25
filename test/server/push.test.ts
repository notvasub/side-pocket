import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Revocations } from '../../src/server/auth/revocations.js';
import type { StatusTransition } from '../../src/server/core/liveHub.js';
import { ViewingTracker } from '../../src/server/core/viewing.js';
import { BadRequestError } from '../../src/server/errors.js';
import { PushService, type WebPushLike } from '../../src/server/notify/push.js';
import type { PushSubscriptionInput } from '../../src/shared/types.js';
import type { SessionStatus } from '../../src/shared/types.js';

interface Call {
  sub: PushSubscriptionInput;
  payload: string;
  opts: { vapidDetails: { subject: string; publicKey: string; privateKey: string }; TTL: number };
}

class FakeWebPush implements WebPushLike {
  generated = 0;
  calls: Call[] = [];
  failWith = new Map<string, unknown>();

  generateVAPIDKeys() {
    this.generated += 1;
    return { publicKey: `pub-${this.generated}`, privateKey: `priv-${this.generated}` };
  }

  async sendNotification(
    sub: PushSubscriptionInput,
    payload: string,
    opts: Call['opts']
  ): Promise<unknown> {
    this.calls.push({ sub, payload, opts });
    const err = this.failWith.get(sub.endpoint);
    if (err !== undefined) throw err;
    return { statusCode: 201 };
  }
}

function sub(n: string): PushSubscriptionInput {
  return { endpoint: `https://web.push.apple.com/${n}`, keys: { p256dh: `p-${n}`, auth: `a-${n}` } };
}

function tr(
  partial: Partial<StatusTransition> & { from: SessionStatus; to: SessionStatus }
): StatusTransition {
  return { sessionId: 's1', parentId: null, updatedAt: 1000, ...partial };
}

describe('PushService', () => {
  let dir: string;
  let vapidPath: string;
  let pushPath: string;
  let fake: FakeWebPush;
  let revocations: Revocations;
  let clock: { t: number };
  let viewing: ViewingTracker;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'push-test-'));
    vapidPath = join(dir, 'vapid.json');
    pushPath = join(dir, 'push.json');
    fake = new FakeWebPush();
    revocations = new Revocations();
    clock = { t: 0 };
    viewing = new ViewingTracker({ ttlMs: 30000, now: () => clock.t });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const open = (extra: { isDeviceActive?: (id: string) => boolean } = {}) =>
    PushService.open({ vapidPath, pushPath, revocations, viewing, webPush: fake, ...extra });

  const readSubs = async () =>
    (JSON.parse(await readFile(pushPath, 'utf8')) as { subscriptions: Array<{ deviceId: string; endpoint: string }> })
      .subscriptions;

  it('generates VAPID keys once, reuses on reopen, file mode 0600', async () => {
    const a = await open();
    expect(a.publicKey()).toBe('pub-1');
    const b = await open();
    expect(b.publicKey()).toBe('pub-1');
    expect(fake.generated).toBe(1);
    expect(JSON.parse(await readFile(vapidPath, 'utf8'))).toEqual({
      publicKey: 'pub-1',
      privateKey: 'priv-1'
    });
    expect((await stat(vapidPath)).mode & 0o777).toBe(0o600);
  });

  it('subscribe/unsubscribe persist with mode 0600 and survive reopen', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));
    await svc.subscribe('d2', sub('2'));
    expect((await stat(pushPath)).mode & 0o777).toBe(0o600);
    let subs = await readSubs();
    expect(subs.map((s) => [s.deviceId, s.endpoint])).toEqual([
      ['d1', 'https://web.push.apple.com/1'],
      ['d2', 'https://web.push.apple.com/2']
    ]);

    const reopened = await open();
    expect((await reopened.sendTest('d1')).sent).toBe(1);

    // wrong device cannot remove
    await svc.unsubscribe('d2', sub('1').endpoint);
    expect(await readSubs()).toHaveLength(2);
    await svc.unsubscribe('d1', sub('1').endpoint);
    subs = await readSubs();
    expect(subs.map((s) => s.deviceId)).toEqual(['d2']);
  });

  it('subscribe replaces an existing entry with the same endpoint, even for another device', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));
    await svc.subscribe('d2', sub('1'));
    const subs = await readSubs();
    expect(subs).toHaveLength(1);
    expect(subs[0]?.deviceId).toBe('d2');
  });

  it('drops stored subscriptions on load that are not push-service hosts or belong to unpaired devices', async () => {
    await writeFile(
      pushPath,
      JSON.stringify({
        subscriptions: [
          { deviceId: 'd1', endpoint: 'https://web.push.apple.com/ok', keys: { p256dh: 'p', auth: 'a' }, createdAt: 1 },
          { deviceId: 'd1', endpoint: 'https://internal.corp/x', keys: { p256dh: 'p', auth: 'a' }, createdAt: 1 },
          { deviceId: 'gone', endpoint: 'https://web.push.apple.com/gone', keys: { p256dh: 'p', auth: 'a' }, createdAt: 1 }
        ]
      })
    );
    const svc = await open({ isDeviceActive: (id: string) => id === 'd1' });
    expect((await readSubs()).map((s) => s.endpoint)).toEqual(['https://web.push.apple.com/ok']);
    await svc.handleTransition(tr({ from: 'running', to: 'idle' }));
    expect(fake.calls.map((c) => c.sub.endpoint)).toEqual(['https://web.push.apple.com/ok']);
  });

  it('rejects non-https endpoints', async () => {
    const svc = await open();
    await expect(
      svc.subscribe('d1', { endpoint: 'http://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } })
    ).rejects.toBeInstanceOf(BadRequestError);
    await expect(
      svc.subscribe('d1', { endpoint: 'not a url', keys: { p256dh: 'p', auth: 'a' } })
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  it('rejects https endpoints that are not a known push service (no SSRF)', async () => {
    const svc = await open();
    for (const endpoint of [
      'https://127.0.0.1/x',
      'https://localhost/x',
      'https://internal.corp/x',
      'https://evilpush.apple.com.attacker.net/x',
      'https://notpush.apple.com/x'
    ]) {
      await expect(svc.subscribe('d1', { endpoint, keys: { p256dh: 'p', auth: 'a' } })).rejects.toBeInstanceOf(
        BadRequestError
      );
    }
    for (const endpoint of [
      'https://web.push.apple.com/abc',
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://wns2-par02p.notify.windows.com/w/?token=abc'
    ]) {
      await expect(svc.subscribe('d1', { endpoint, keys: { p256dh: 'p', auth: 'a' } })).resolves.toBeUndefined();
    }
  });

  it('sends the generic payload for each rule and nothing for null', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));

    await svc.handleTransition(tr({ from: 'running', to: 'idle', updatedAt: 1 }));
    await svc.handleTransition(tr({ from: 'running', to: 'suspended', updatedAt: 2 }));
    await svc.handleTransition(tr({ from: 'running', to: 'errored', updatedAt: 3 }));
    expect(fake.calls.map((c) => JSON.parse(c.payload).body)).toEqual([
      'A session finished',
      'A session needs you',
      'A session failed'
    ]);
    expect(JSON.parse(fake.calls[0]!.payload)).toEqual({
      title: 'aside-pocket',
      body: 'A session finished',
      url: '/s/s1',
      tag: 's:s1'
    });
    expect(fake.calls[0]!.opts.TTL).toBe(3600);
    expect(fake.calls[0]!.opts.vapidDetails).toEqual({
      subject: 'mailto:aside-pocket@example.com',
      publicKey: 'pub-1',
      privateKey: 'priv-1'
    });

    fake.calls.length = 0;
    await svc.handleTransition(tr({ from: 'idle', to: 'running', updatedAt: 4 }));
    await svc.handleTransition(tr({ from: 'running', to: 'idle', parentId: 'p', updatedAt: 5 }));
    expect(fake.calls).toHaveLength(0);
  });

  it('dedupes the same transition', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));
    const t = tr({ from: 'running', to: 'idle' });
    await svc.handleTransition(t);
    await svc.handleTransition(t);
    expect(fake.calls).toHaveLength(1);
  });

  it('skips a device viewing the session, others still receive; resumes after viewing TTL', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));
    await svc.subscribe('d2', sub('2'));
    viewing.set('d1', 'sock-1', 's1');

    await svc.handleTransition(tr({ from: 'running', to: 'idle', updatedAt: 1 }));
    expect(fake.calls.map((c) => c.sub.endpoint)).toEqual([sub('2').endpoint]);

    fake.calls.length = 0;
    clock.t = 30001;
    await svc.handleTransition(tr({ from: 'running', to: 'idle', updatedAt: 2 }));
    expect(fake.calls.map((c) => c.sub.endpoint).sort()).toEqual([
      sub('1').endpoint,
      sub('2').endpoint
    ]);
  });

  it('revocation removes that device subscriptions immediately and persists', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));
    await svc.subscribe('d2', sub('2'));
    revocations.revoke('d1');

    // Immediate: no send reaches the revoked device.
    await svc.handleTransition(tr({ from: 'running', to: 'idle' }));
    expect(fake.calls.map((c) => c.sub.endpoint)).toEqual([sub('2').endpoint]);
    expect((await svc.sendTest('d1')).sent).toBe(0);

    await vi.waitFor(async () => {
      expect((await readSubs()).map((s) => s.deviceId)).toEqual(['d2']);
    });
  });

  it('deletes a subscription on 410 (and 404); keeps it on other errors', async () => {
    const svc = await open();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await svc.subscribe('d1', sub('gone'));
    await svc.subscribe('d1', sub('missing'));
    await svc.subscribe('d1', sub('flaky'));
    fake.failWith.set(sub('gone').endpoint, Object.assign(new Error('Gone'), { statusCode: 410 }));
    fake.failWith.set(sub('missing').endpoint, Object.assign(new Error('NF'), { statusCode: 404 }));
    fake.failWith.set(
      sub('flaky').endpoint,
      Object.assign(new Error(`boom ${sub('flaky').endpoint}`), { statusCode: 500 })
    );

    await svc.handleTransition(tr({ from: 'running', to: 'idle' }));
    expect((await readSubs()).map((s) => s.endpoint)).toEqual([sub('flaky').endpoint]);

    const logged = JSON.stringify(errSpy.mock.calls);
    expect(logged).not.toContain('web.push.apple.com');
    expect(logged).not.toContain('p-flaky');
  });

  it('sendTest sends the test payload to that device and returns the count', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));
    await svc.subscribe('d1', sub('2'));
    await svc.subscribe('d2', sub('3'));
    expect(await svc.sendTest('d1')).toEqual({ sent: 2 });
    expect(JSON.parse(fake.calls[0]!.payload)).toEqual({
      title: 'aside-pocket',
      body: 'Test notification',
      url: '/settings',
      tag: 'test'
    });
    expect(await svc.sendTest('nobody')).toEqual({ sent: 0 });
  });

  it('payload never contains a session title', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));
    const t = { ...tr({ from: 'running', to: 'idle' }), title: 'SECRET' } as StatusTransition;
    await svc.handleTransition(t);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.payload).not.toContain('SECRET');
  });

  it('attach routes hub transitions to handleTransition and returns an unsubscribe', async () => {
    const svc = await open();
    await svc.subscribe('d1', sub('1'));
    let listener: ((t: StatusTransition) => void) | undefined;
    const off = svc.attach({
      onStatusTransition: (cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      }
    });
    listener?.(tr({ from: 'running', to: 'idle' }));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    off();
    expect(listener).toBeUndefined();
  });
});
