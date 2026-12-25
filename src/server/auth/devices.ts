import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Revocations } from './revocations.js';

export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
}

export type PublicDevice = Omit<Device, 'tokenHash'>;

const PERSIST_INTERVAL_MS = 60_000;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function toPublic(d: Device): PublicDevice {
  return { id: d.id, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt };
}

export class DeviceStore {
  readonly #path: string;
  readonly #revocations: Pick<Revocations, 'revoke'>;
  readonly #now: () => number;
  readonly #devices = new Map<string, Device>();
  #lastPersistAt = Number.NEGATIVE_INFINITY;
  #writeChain: Promise<void> = Promise.resolve();

  private constructor(path: string, revocations: Pick<Revocations, 'revoke'>, now: () => number) {
    this.#path = path;
    this.#revocations = revocations;
    this.#now = now;
  }

  static async open(
    path: string,
    opts: { revocations: Pick<Revocations, 'revoke'>; now?: () => number },
  ): Promise<DeviceStore> {
    const store = new DeviceStore(path, opts.revocations, opts.now ?? Date.now);
    let raw: string | undefined;
    try {
      raw = await readFile(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (raw !== undefined && raw.trim() !== '') {
      const parsed = JSON.parse(raw) as { devices?: Device[] };
      for (const d of parsed.devices ?? []) {
        store.#devices.set(d.id, {
          id: d.id,
          name: d.name,
          tokenHash: d.tokenHash,
          createdAt: d.createdAt,
          lastSeenAt: d.lastSeenAt,
        });
      }
    }
    return store;
  }

  #persist(): Promise<void> {
    this.#lastPersistAt = this.#now();
    const next = this.#writeChain.then(async () => {
      const data = JSON.stringify({ devices: [...this.#devices.values()] });
      const tmp = `${this.#path}.tmp`;
      await mkdir(dirname(this.#path), { recursive: true });
      const fh = await open(tmp, 'w', 0o600);
      try {
        await fh.writeFile(data, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, this.#path);
      await chmod(this.#path, 0o600);
    });
    // Keep the chain alive after a failure; callers awaiting `next` still see the error.
    this.#writeChain = next.catch(() => {});
    return next;
  }

  async create(name: string): Promise<{ device: PublicDevice; token: string }> {
    const token = randomBytes(32).toString('base64url');
    const now = this.#now();
    const device: Device = {
      id: randomUUID(),
      name,
      tokenHash: hashToken(token),
      createdAt: now,
      lastSeenAt: now,
    };
    this.#devices.set(device.id, device);
    await this.#persist();
    return { device: toPublic(device), token };
  }

  authenticate(token: string): PublicDevice | null {
    if (typeof token !== 'string' || token === '') return null;
    const given = Buffer.from(hashToken(token), 'hex');
    let match: Device | null = null;
    for (const d of this.#devices.values()) {
      const stored = Buffer.from(d.tokenHash, 'hex');
      if (stored.length === given.length && timingSafeEqual(stored, given)) match = d;
    }
    if (!match) return null;
    const now = this.#now();
    match.lastSeenAt = now;
    if (now - this.#lastPersistAt >= PERSIST_INTERVAL_MS) {
      this.#persist().catch(() => {
        console.error('failed to persist device store');
      });
    }
    return toPublic(match);
  }

  list(): PublicDevice[] {
    return [...this.#devices.values()].map(toPublic);
  }

  get(id: string): PublicDevice | null {
    const d = this.#devices.get(id);
    return d ? toPublic(d) : null;
  }

  async revoke(id: string): Promise<boolean> {
    if (!this.#devices.delete(id)) return false;
    // Close sockets and drop push subscriptions first: revocation must take effect even if the
    // file write below fails (the in-memory record is already gone, so authenticate() fails now).
    this.#revocations.revoke(id);
    await this.#persist();
    return true;
  }
}
