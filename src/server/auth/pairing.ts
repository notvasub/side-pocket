import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 8;

interface Entry {
  code: string;
  expiresAt: number;
  used: boolean;
}

function normalize(code: string): string {
  return code
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class PairingCodes {
  readonly #ttlMs: number;
  readonly #maxOutstanding: number;
  readonly #now: () => number;
  #entries: Entry[] = [];

  constructor(opts: { ttlMs?: number; maxOutstanding?: number; now?: () => number } = {}) {
    this.#ttlMs = opts.ttlMs ?? 600_000;
    this.#maxOutstanding = opts.maxOutstanding ?? 3;
    this.#now = opts.now ?? Date.now;
  }

  #sweep(now: number): void {
    // Used codes stay remembered past expiry; expired codes linger one extra TTL so
    // consume() can answer 'expired' (and 'used') instead of 'invalid'.
    this.#entries = this.#entries.filter((e) => e.expiresAt + this.#ttlMs > now);
  }

  create(): { code: string; expiresAt: number } {
    const now = this.#now();
    this.#sweep(now);
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
    const outstanding = this.#entries.filter((e) => !e.used && e.expiresAt > now);
    while (outstanding.length >= this.#maxOutstanding) {
      const oldest = outstanding.shift()!;
      this.#entries = this.#entries.filter((e) => e !== oldest);
    }
    const expiresAt = now + this.#ttlMs;
    this.#entries.push({ code, expiresAt, used: false });
    return { code, expiresAt };
  }

  consume(code: string): 'ok' | 'expired' | 'used' | 'invalid' {
    const now = this.#now();
    this.#sweep(now);
    const given = normalize(typeof code === 'string' ? code : '');
    let found: Entry | undefined;
    for (const e of this.#entries) {
      if (safeEqual(e.code, given)) found = e;
    }
    if (!found) return 'invalid';
    if (found.used) return 'used';
    if (found.expiresAt <= now) return 'expired';
    found.used = true;
    return 'ok';
  }
}

export async function ensureAdminKey(path: string): Promise<string> {
  try {
    const existing = (await readFile(path, 'utf8')).trim();
    if (existing !== '') {
      await chmod(path, 0o600);
      return existing;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const key = randomBytes(32).toString('base64url');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${key}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return key;
}
