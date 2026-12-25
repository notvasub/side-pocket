import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as webpush from 'web-push';
import type { PushSubscriptionInput } from '../../shared/types.js';
import type { Revocations } from '../auth/revocations.js';
import type { LiveHub, StatusTransition } from '../core/liveHub.js';
import type { ViewingTracker } from '../core/viewing.js';
import { BadRequestError } from '../errors.js';
import type { PushApi } from '../http/app.js';
import { Deduper, dedupeKey, notificationFor, type PushPayload } from './rules.js';

export interface WebPushLike {
  generateVAPIDKeys(): { publicKey: string; privateKey: string };
  sendNotification(
    sub: PushSubscriptionInput,
    payload: string,
    opts: {
      vapidDetails: { subject: string; publicKey: string; privateKey: string };
      TTL: number;
    }
  ): Promise<unknown>;
}

export interface PushServiceOptions {
  vapidPath: string;
  pushPath: string;
  revocations: Pick<Revocations, 'onRevoke'>;
  viewing: Pick<ViewingTracker, 'isViewing'>;
  /** Default: the 'web-push' module. */
  webPush?: WebPushLike;
  /** Default: 'mailto:aside-pocket@example.com'. */
  subject?: string;
  /**
   * Whether a device is still paired. Subscriptions of unknown devices are dropped on load (a crash
   * between the device-store and push-store writes during revocation must not resurrect them) and
   * skipped at send time. Default: every device is active.
   */
  isDeviceActive?: (deviceId: string) => boolean;
}

interface StoredSubscription {
  deviceId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: number;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

const DEFAULT_SUBJECT = 'mailto:aside-pocket@example.com';
const TTL_SECONDS = 3600;

async function readJson(path: string): Promise<unknown | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (raw.trim() === '') return undefined;
  return JSON.parse(raw) as unknown;
}

async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  const fh = await open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(data, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, path);
  await chmod(path, 0o600);
}

function isVapid(v: unknown): v is VapidKeys {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.publicKey === 'string' &&
    o.publicKey !== '' &&
    typeof o.privateKey === 'string' &&
    o.privateKey !== ''
  );
}

function isStored(v: unknown): v is StoredSubscription {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  const keys = o.keys as Record<string, unknown> | null | undefined;
  return (
    typeof o.deviceId === 'string' &&
    typeof o.endpoint === 'string' &&
    typeof o.createdAt === 'number' &&
    typeof keys === 'object' &&
    keys !== null &&
    typeof keys.p256dh === 'string' &&
    typeof keys.auth === 'string'
  );
}

function statusCodeOf(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { statusCode?: unknown }).statusCode;
    if (typeof code === 'number') return code;
  }
  return undefined;
}

/** Hostnames of the Web Push services browsers use (Apple, Google/FCM, Mozilla, Microsoft). */
export const PUSH_SERVICE_HOST_SUFFIXES = [
  'push.apple.com',
  'fcm.googleapis.com',
  'android.googleapis.com',
  'push.services.mozilla.com',
  'notify.windows.com'
] as const;

export function isPushServiceHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return PUSH_SERVICE_HOST_SUFFIXES.some((s) => host === s || host.endsWith('.' + s));
}

export class PushService implements PushApi {
  readonly #vapid: VapidKeys;
  readonly #pushPath: string;
  readonly #viewing: Pick<ViewingTracker, 'isViewing'>;
  readonly #isDeviceActive: (deviceId: string) => boolean;
  readonly #webPush: WebPushLike;
  readonly #subject: string;
  readonly #deduper = new Deduper();
  #subs: StoredSubscription[];
  #writeChain: Promise<void> = Promise.resolve();

  private constructor(
    opts: PushServiceOptions,
    vapid: VapidKeys,
    subs: StoredSubscription[],
    webPush: WebPushLike
  ) {
    this.#vapid = vapid;
    this.#pushPath = opts.pushPath;
    this.#viewing = opts.viewing;
    this.#isDeviceActive = opts.isDeviceActive ?? (() => true);
    this.#webPush = webPush;
    this.#subject = opts.subject ?? DEFAULT_SUBJECT;
    this.#subs = subs;
  }

  static async open(opts: PushServiceOptions): Promise<PushService> {
    const webPush: WebPushLike = opts.webPush ?? (webpush as unknown as WebPushLike);

    let vapid: VapidKeys;
    const storedVapid = await readJson(opts.vapidPath);
    if (isVapid(storedVapid)) {
      vapid = { publicKey: storedVapid.publicKey, privateKey: storedVapid.privateKey };
    } else {
      const generated = webPush.generateVAPIDKeys();
      vapid = { publicKey: generated.publicKey, privateKey: generated.privateKey };
      await writeAtomic(opts.vapidPath, JSON.stringify(vapid));
    }

    const storedSubs = await readJson(opts.pushPath);
    const rawList = (storedSubs as { subscriptions?: unknown } | undefined)?.subscriptions;
    const subs: StoredSubscription[] = [];
    const isActive = opts.isDeviceActive ?? (() => true);
    let dropped = false;
    if (Array.isArray(rawList)) {
      for (const s of rawList) {
        if (isStored(s)) {
          // Re-validate stored entries: endpoints saved before the host allowlist existed, or by a
          // device revoked during a crash, must not receive notifications.
          let host = '';
          try {
            const u = new URL(s.endpoint);
            host = u.protocol === 'https:' ? u.hostname : '';
          } catch {
            host = '';
          }
          if (!host || !isPushServiceHost(host) || !isActive(s.deviceId)) {
            dropped = true;
            continue;
          }
          subs.push({
            deviceId: s.deviceId,
            endpoint: s.endpoint,
            keys: { p256dh: s.keys.p256dh, auth: s.keys.auth },
            createdAt: s.createdAt
          });
        }
      }
    }

    if (dropped) await writeAtomic(opts.pushPath, JSON.stringify({ subscriptions: subs }));
    const service = new PushService(opts, vapid, subs, webPush);
    opts.revocations.onRevoke((deviceId) => {
      service.removeDevice(deviceId).catch(() => {
        console.error('failed to remove push subscriptions for revoked device');
      });
    });
    return service;
  }

  publicKey(): string {
    return this.#vapid.publicKey;
  }

  #persist(): Promise<void> {
    const next = this.#writeChain.then(() =>
      writeAtomic(this.#pushPath, JSON.stringify({ subscriptions: this.#subs }))
    );
    this.#writeChain = next.catch(() => {});
    return next;
  }

  async subscribe(deviceId: string, sub: PushSubscriptionInput): Promise<void> {
    let url: URL;
    try {
      url = new URL(sub.endpoint);
    } catch {
      throw new BadRequestError('Invalid push endpoint');
    }
    if (url.protocol !== 'https:') {
      throw new BadRequestError('Push endpoint must use https');
    }
    // Only real Web Push services: a paired device must not make the bridge POST to arbitrary
    // (e.g. internal) HTTPS hosts.
    if (!isPushServiceHost(url.hostname)) {
      throw new BadRequestError('Push endpoint is not a known push service');
    }
    this.#subs = this.#subs.filter((s) => s.endpoint !== sub.endpoint);
    this.#subs.push({
      deviceId,
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      createdAt: Date.now()
    });
    await this.#persist();
  }

  async unsubscribe(deviceId: string, endpoint: string): Promise<void> {
    const before = this.#subs.length;
    this.#subs = this.#subs.filter((s) => !(s.endpoint === endpoint && s.deviceId === deviceId));
    if (this.#subs.length === before) return;
    await this.#persist();
  }

  async removeDevice(deviceId: string): Promise<void> {
    // In-memory removal is synchronous so no send can target this device afterwards.
    const before = this.#subs.length;
    this.#subs = this.#subs.filter((s) => s.deviceId !== deviceId);
    if (this.#subs.length === before) return;
    await this.#persist();
  }

  async #deliver(targets: StoredSubscription[], payload: PushPayload): Promise<number> {
    if (targets.length === 0) return 0;
    const body = JSON.stringify(payload);
    const opts = {
      vapidDetails: {
        subject: this.#subject,
        publicKey: this.#vapid.publicKey,
        privateKey: this.#vapid.privateKey
      },
      TTL: TTL_SECONDS
    };
    const dead: StoredSubscription[] = [];
    let sent = 0;
    await Promise.all(
      targets.map(async (s) => {
        try {
          await this.#webPush.sendNotification(
            { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } },
            body,
            opts
          );
          sent += 1;
        } catch (err) {
          const code = statusCodeOf(err);
          if (code === 404 || code === 410) {
            dead.push(s);
          } else {
            console.error('push send failed', code ?? 'unknown');
          }
        }
      })
    );
    if (dead.length > 0) {
      const before = this.#subs.length;
      this.#subs = this.#subs.filter(
        (s) => !dead.some((d) => d.endpoint === s.endpoint && d.deviceId === s.deviceId)
      );
      if (this.#subs.length !== before) {
        try {
          await this.#persist();
        } catch {
          console.error('failed to persist push subscriptions');
        }
      }
    }
    return sent;
  }

  async sendTest(deviceId: string): Promise<{ sent: number }> {
    const payload: PushPayload = {
      title: 'aside-pocket',
      body: 'Test notification',
      url: '/settings',
      tag: 'test'
    };
    const targets = this.#subs.filter((s) => s.deviceId === deviceId);
    return { sent: await this.#deliver(targets, payload) };
  }

  async handleTransition(t: StatusTransition): Promise<void> {
    const payload = notificationFor(t);
    if (payload === null) return;
    if (!this.#deduper.firstTime(dedupeKey(t))) return;
    const targets = this.#subs.filter(
      (s) => this.#isDeviceActive(s.deviceId) && !this.#viewing.isViewing(s.deviceId, t.sessionId)
    );
    await this.#deliver(targets, payload);
  }

  attach(hub: Pick<LiveHub, 'onStatusTransition'>): () => void {
    return hub.onStatusTransition((t) => {
      this.handleTransition(t).catch(() => {
        console.error('push notification handling failed');
      });
    });
  }
}
