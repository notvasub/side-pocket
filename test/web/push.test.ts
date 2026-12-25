// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  disablePush,
  enablePush,
  getPushState,
  isStandalone,
  urlBase64ToUint8Array,
  type PushEnv,
  type PushState
} from '../../web/src/lib/push.js';

const PUBLIC_KEY = 'AQIDBAUGBwgJCgsMDQ4PEA'; // 16 bytes 1..16, unpadded base64url
const PUBLIC_KEY_BYTES = Uint8Array.from({ length: 16 }, (_, i) => i + 1);

interface FakeSubscription {
  endpoint: string;
  toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
  unsubscribe: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
}

function makeSubscription(
  endpoint = 'https://push.example/sub-1',
  p256dh = 'p256dh-key',
  auth = 'auth-key'
): FakeSubscription {
  return {
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh, auth } }),
    unsubscribe: vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  };
}

interface FakeEnvOptions {
  userAgent?: string;
  standalone?: boolean;
  serviceWorker?: boolean;
  pushManagerInWindow?: boolean;
  permission?: NotificationPermission | null;
  requestPermission?: () => Promise<NotificationPermission>;
  existingSubscription?: FakeSubscription | null;
  subscribe?: ReturnType<typeof vi.fn>;
  ready?: Promise<ServiceWorkerRegistration>;
  pushKey?: ReturnType<typeof vi.fn>;
  pushSubscribe?: ReturnType<typeof vi.fn>;
  pushUnsubscribe?: ReturnType<typeof vi.fn>;
}

function makeEnv(opts: FakeEnvOptions = {}) {
  const userAgent = opts.userAgent ?? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)';
  const standalone = opts.standalone ?? false;
  const matchMedia = vi.fn((query: string) => ({
    matches: query === '(display-mode: standalone)' ? standalone : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }));

  const getSubscription = vi
    .fn<() => Promise<FakeSubscription | null>>()
    .mockResolvedValue(opts.existingSubscription ?? null);
  const subscribe =
    opts.subscribe ??
    vi.fn<(options: PushSubscriptionOptionsInit) => Promise<FakeSubscription>>().mockResolvedValue(
      makeSubscription()
    );
  const pushManager = { getSubscription, subscribe };

  const registration = { pushManager };
  const ready =
    opts.ready ??
    (Promise.resolve(registration as unknown as ServiceWorkerRegistration) as Promise<ServiceWorkerRegistration>);

  const fakeWindow: Record<string, unknown> = { matchMedia };
  if (opts.pushManagerInWindow !== false) {
    fakeWindow.PushManager = function PushManager() {};
  }

  const fakeNavigator: Record<string, unknown> = { userAgent };
  if (opts.serviceWorker !== false) {
    fakeNavigator.serviceWorker = { ready };
  }
  if (standalone) {
    fakeNavigator.standalone = true;
  }

  const NotificationCtor =
    opts.permission === null
      ? undefined
      : Object.assign(
          vi.fn(),
          {
            permission: opts.permission ?? 'default',
            requestPermission:
              opts.requestPermission ?? vi.fn<() => Promise<NotificationPermission>>().mockResolvedValue('granted')
          }
        );

  const pushKey =
    opts.pushKey ??
    vi.fn<() => Promise<{ publicKey: string }>>().mockResolvedValue({ publicKey: PUBLIC_KEY });
  const pushSubscribe = opts.pushSubscribe ?? vi.fn().mockResolvedValue(undefined);
  const pushUnsubscribe = opts.pushUnsubscribe ?? vi.fn().mockResolvedValue(undefined);

  const env = {
    window: fakeWindow,
    navigator: fakeNavigator,
    Notification: NotificationCtor,
    api: { pushKey, pushSubscribe, pushUnsubscribe }
  } as unknown as PushEnv;

  return {
    env,
    fakeWindow,
    fakeNavigator,
    matchMedia,
    registration,
    getSubscription,
    subscribe,
    pushKey,
    pushSubscribe,
    pushUnsubscribe,
    NotificationCtor
  };
}

describe('urlBase64ToUint8Array', () => {
  it('decodes standard base64 with padding', () => {
    expect(Array.from(urlBase64ToUint8Array(btoa('hello')))).toEqual([104, 101, 108, 108, 111]);
  });

  it('decodes a 16-byte VAPID-style key', () => {
    expect(Array.from(urlBase64ToUint8Array(PUBLIC_KEY))).toEqual(Array.from(PUBLIC_KEY_BYTES));
  });

  it('decodes unpadded base64url and translates - and _', () => {
    // Bytes [0xfb, 0xff] -> base64 "+/8=" -> base64url "-_8" (unpadded)
    expect(Array.from(urlBase64ToUint8Array('-_8'))).toEqual([0xfb, 0xff]);
    expect(Array.from(urlBase64ToUint8Array('AQID'))).toEqual([1, 2, 3]);
  });
});

describe('isStandalone', () => {
  it('is true when matchMedia display-mode: standalone matches', () => {
    const { env, matchMedia } = makeEnv({ standalone: true });
    expect(isStandalone(env)).toBe(true);
    expect(matchMedia).toHaveBeenCalledWith('(display-mode: standalone)');
  });

  it('is true when navigator.standalone is true (iOS)', () => {
    const { env } = makeEnv({ standalone: false });
    (env.navigator as unknown as { standalone?: boolean }).standalone = true;
    expect(isStandalone(env)).toBe(true);
  });

  it('is false in a normal browser tab', () => {
    const { env } = makeEnv({ standalone: false });
    expect(isStandalone(env)).toBe(false);
  });
});

describe('getPushState', () => {
  it('returns unsupported on desktop without service worker or PushManager', async () => {
    const { env } = makeEnv({ serviceWorker: false, userAgent: 'Mozilla/5.0 (Macintosh)' });
    await expect(getPushState(env)).resolves.toBe('unsupported');
  });

  it('returns unsupported when window lacks PushManager', async () => {
    const { env } = makeEnv({ pushManagerInWindow: false, userAgent: 'Mozilla/5.0 (Macintosh)' });
    await expect(getPushState(env)).resolves.toBe('unsupported');
  });

  it('returns needs-install on iPhone in a browser tab without push support', async () => {
    const { env } = makeEnv({
      serviceWorker: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
      standalone: false
    });
    await expect(getPushState(env)).resolves.toBe('needs-install');
  });

  it('returns needs-install on iPad in a browser tab without push support', async () => {
    const { env } = makeEnv({
      serviceWorker: false,
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
      standalone: false
    });
    await expect(getPushState(env)).resolves.toBe('needs-install');
  });

  it('returns unsupported on iPhone installed as standalone without service worker', async () => {
    const { env } = makeEnv({
      serviceWorker: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      standalone: true
    });
    await expect(getPushState(env)).resolves.toBe('unsupported');
  });

  it('supports iPhone installed as standalone with serviceWorker and PushManager', async () => {
    const { env } = makeEnv({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      standalone: true
    });
    await expect(getPushState(env)).resolves.toBe('default');
  });

  it('returns denied when Notification.permission is denied', async () => {
    const { env, getSubscription } = makeEnv({ permission: 'denied' });
    await expect(getPushState(env)).resolves.toBe('denied');
    expect(getSubscription).not.toHaveBeenCalled();
  });

  it('returns default when there is no subscription', async () => {
    const { env, getSubscription } = makeEnv({ permission: 'default', existingSubscription: null });
    await expect(getPushState(env)).resolves.toBe('default');
    expect(getSubscription).toHaveBeenCalledTimes(1);
  });

  it('returns enabled when a subscription exists', async () => {
    const { env } = makeEnv({ permission: 'granted', existingSubscription: makeSubscription() });
    await expect(getPushState(env)).resolves.toBe('enabled');
  });
});

describe('enablePush', () => {
  it('subscribes with userVisibleOnly and decoded key, then posts the subscription', async () => {
    const sub = makeSubscription('https://push.example/new', 'new-p256dh', 'new-auth');
    const { env, subscribe, pushKey, pushSubscribe, NotificationCtor } = makeEnv({
      permission: 'default',
      existingSubscription: null,
      subscribe: vi
        .fn<(options: PushSubscriptionOptionsInit) => Promise<FakeSubscription>>()
        .mockResolvedValue(sub)
    });

    await expect(enablePush(env)).resolves.toBe('enabled');

    expect(NotificationCtor!.requestPermission).toHaveBeenCalledTimes(1);
    expect(pushKey).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    const options = subscribe.mock.calls[0][0] as PushSubscriptionOptionsInit;
    expect(options.userVisibleOnly).toBe(true);
    expect(Array.from(options.applicationServerKey as Uint8Array)).toEqual(Array.from(PUBLIC_KEY_BYTES));
    expect(pushSubscribe).toHaveBeenCalledWith({
      endpoint: 'https://push.example/new',
      keys: { p256dh: 'new-p256dh', auth: 'new-auth' }
    });
    expect(sub.unsubscribe).not.toHaveBeenCalled();
  });

  it('reuses an existing subscription instead of subscribing again', async () => {
    const existing = makeSubscription('https://push.example/existing', 'old-p256dh', 'old-auth');
    const { env, subscribe, pushSubscribe, getSubscription } = makeEnv({
      permission: 'granted',
      existingSubscription: existing
    });

    await expect(enablePush(env)).resolves.toBe('enabled');

    expect(getSubscription).toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    expect(pushSubscribe).toHaveBeenCalledWith({
      endpoint: 'https://push.example/existing',
      keys: { p256dh: 'old-p256dh', auth: 'old-auth' }
    });
  });

  it('returns unsupported without asking permission when push is unsupported', async () => {
    const { env, NotificationCtor, pushKey } = makeEnv({
      serviceWorker: false,
      pushManagerInWindow: false,
      userAgent: 'Mozilla/5.0 (Macintosh)'
    });
    const state: PushState = await enablePush(env);
    expect(state).toBe('unsupported');
    expect(NotificationCtor!.requestPermission).not.toHaveBeenCalled();
    expect(pushKey).not.toHaveBeenCalled();
  });

  it('returns needs-install without asking permission on iPhone in a tab', async () => {
    const { env, NotificationCtor, pushKey } = makeEnv({
      serviceWorker: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      standalone: false
    });
    await expect(enablePush(env)).resolves.toBe('needs-install');
    expect(NotificationCtor!.requestPermission).not.toHaveBeenCalled();
    expect(pushKey).not.toHaveBeenCalled();
  });

  it('returns denied when the permission request is refused', async () => {
    const { env, subscribe, pushKey, pushSubscribe } = makeEnv({
      permission: 'default',
      requestPermission: vi.fn<() => Promise<NotificationPermission>>().mockResolvedValue('denied')
    });
    await expect(enablePush(env)).resolves.toBe('denied');
    expect(pushKey).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    expect(pushSubscribe).not.toHaveBeenCalled();
  });

  it('returns default when the permission request is dismissed', async () => {
    const { env, subscribe, pushKey, pushSubscribe } = makeEnv({
      permission: 'default',
      requestPermission: vi.fn<() => Promise<NotificationPermission>>().mockResolvedValue('default')
    });
    await expect(enablePush(env)).resolves.toBe('default');
    expect(pushKey).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    expect(pushSubscribe).not.toHaveBeenCalled();
  });

  it('returns denied when permission was already denied', async () => {
    const { env, NotificationCtor, pushKey } = makeEnv({
      permission: 'denied',
      requestPermission: vi.fn<() => Promise<NotificationPermission>>().mockResolvedValue('denied')
    });
    await expect(enablePush(env)).resolves.toBe('denied');
    expect(pushKey).not.toHaveBeenCalled();
    expect(NotificationCtor).toBeDefined();
  });
});

describe('disablePush', () => {
  it('unsubscribes on the server then locally', async () => {
    const order: string[] = [];
    const existing = makeSubscription();
    existing.unsubscribe.mockImplementation(async () => {
      order.push('unsubscribe');
      return true;
    });
    const { env, pushUnsubscribe, getSubscription } = makeEnv({
      permission: 'granted',
      existingSubscription: existing
    });
    pushUnsubscribe.mockImplementation(async () => {
      order.push('pushUnsubscribe');
    });

    await disablePush(env);

    expect(getSubscription).toHaveBeenCalledTimes(1);
    expect(pushUnsubscribe).toHaveBeenCalledWith('https://push.example/sub-1');
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['pushUnsubscribe', 'unsubscribe']);
  });

  it('does nothing when there is no subscription', async () => {
    const { env, pushUnsubscribe, getSubscription } = makeEnv({
      permission: 'default',
      existingSubscription: null
    });
    await disablePush(env);
    expect(getSubscription).toHaveBeenCalledTimes(1);
    expect(pushUnsubscribe).not.toHaveBeenCalled();
  });

  it('does nothing when there is no service worker', async () => {
    const { env, pushUnsubscribe } = makeEnv({ serviceWorker: false });
    await expect(disablePush(env)).resolves.toBeUndefined();
    expect(pushUnsubscribe).not.toHaveBeenCalled();
  });
});
