import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Config {
  port: number;
  host: string;
  origins: string[];
  home: string;
  asideBin: string;
  accountId: number;
  daemonUrl: string;
  webDir: string;
  vapidSubject: string;
  paths: {
    adminKey: string;
    devices: string;
    vapid: string;
    push: string;
    envFile: string;
  };
}

export class ConfigError extends Error {}

const DEFAULT_PORT = 8790;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_DAEMON_URL = 'http://127.0.0.1:21420';
const DEFAULT_VAPID_SUBJECT = 'mailto:aside-pocket@example.com';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const DAEMON_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function parseBoundedInt(name: string, raw: string | undefined, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === '') return fallback;
  if (!/^\d+$/.test(trimmed)) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function expandHome(value: string, homedir: string): string {
  if (value === '~') return homedir;
  if (value.startsWith('~/')) return join(homedir, value.slice(2));
  return value;
}

function validateOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new ConfigError(`Invalid origin: ${origin}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`Origin must use http or https: ${origin}`);
  }
  if (url.origin !== origin) {
    throw new ConfigError(`Origin must be a bare origin without path, query or trailing slash: ${origin}`);
  }
  return origin;
}

function validateVapidSubject(raw: string): string {
  const value = raw.trim();
  if (/^mailto:[^@\s]+@[^@\s]+$/.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('ASIDE_POCKET_VAPID_SUBJECT must be a mailto: address or an https URL');
  }
  if (url.protocol !== 'https:') {
    throw new ConfigError('ASIDE_POCKET_VAPID_SUBJECT must be a mailto: address or an https URL');
  }
  return value;
}

function validateDaemonUrl(raw: string): string {
  const stripped = raw.trim().replace(/\/+$/, '');
  if (stripped === '') {
    throw new ConfigError('ASIDE_DAEMON_URL must be a http URL on a loopback host');
  }
  let url: URL;
  try {
    url = new URL(stripped);
  } catch {
    throw new ConfigError(`Invalid ASIDE_DAEMON_URL: ${raw}`);
  }
  if (url.protocol !== 'http:' || !DAEMON_HOSTS.has(url.hostname)) {
    throw new ConfigError('ASIDE_DAEMON_URL must be a http URL on a loopback host');
  }
  return stripped;
}

export function parseEnvFile(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (/^export\s+/.test(line)) line = line.replace(/^export\s+/, '');
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (key === '') continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    result[key] = value;
  }
  return result;
}

export function findRepoRoot(startFile: string): string {
  let dir = dirname(resolve(startFile));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new ConfigError(`Could not find repository root from ${startFile}`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { ensureHome?: boolean; homedir?: string } = {}): Config {
  const homedir = opts.homedir ?? osHomedir();
  const ensureHome = opts.ensureHome ?? true;

  const rawHome = env.ASIDE_POCKET_HOME;
  const home = rawHome !== undefined && rawHome !== '' ? expandHome(rawHome, homedir) : join(homedir, '.aside-pocket');

  const paths = {
    adminKey: join(home, 'admin.key'),
    devices: join(home, 'devices.json'),
    vapid: join(home, 'vapid.json'),
    push: join(home, 'push.json'),
    envFile: join(home, 'env'),
  };

  const effective: Record<string, string> = {};
  if (existsSync(paths.envFile)) {
    const parsed = parseEnvFile(readFileSync(paths.envFile, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (key.startsWith('ASIDE_')) effective[key] = value;
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) effective[key] = value;
  }

  const get = (name: string): string | undefined => {
    const value = effective[name];
    return value === undefined ? undefined : value;
  };

  const port = parseBoundedInt('ASIDE_POCKET_PORT', get('ASIDE_POCKET_PORT'), 1, 65535, DEFAULT_PORT);

  const rawHost = get('ASIDE_POCKET_HOST');
  const host = rawHost === undefined || rawHost.trim() === '' ? DEFAULT_HOST : rawHost.trim();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ConfigError('ASIDE_POCKET_HOST must be a loopback address');
  }

  const extraOriginsRaw = get('ASIDE_POCKET_ORIGINS') ?? '';
  const extraOrigins = extraOriginsRaw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const origins: string[] = [];
  for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...extraOrigins]) {
    const valid = validateOrigin(origin);
    if (!origins.includes(valid)) origins.push(valid);
  }

  const rawAsideBin = get('ASIDE_BIN');
  const asideBin = rawAsideBin !== undefined && rawAsideBin !== '' ? rawAsideBin : join(homedir, '.local/bin/aside');

  const accountId = parseBoundedInt('ASIDE_ACCOUNT_ID', get('ASIDE_ACCOUNT_ID'), 0, Number.MAX_SAFE_INTEGER, 0);

  const rawDaemonUrl = get('ASIDE_DAEMON_URL');
  const daemonUrl = validateDaemonUrl(rawDaemonUrl === undefined || rawDaemonUrl.trim() === '' ? DEFAULT_DAEMON_URL : rawDaemonUrl);

  const rawWebDir = get('ASIDE_POCKET_WEB_DIR');
  const webDir = rawWebDir !== undefined && rawWebDir !== '' ? rawWebDir : join(findRepoRoot(fileURLToPath(import.meta.url)), 'dist/web');

  const rawVapidSubject = get('ASIDE_POCKET_VAPID_SUBJECT');
  const vapidSubject =
    rawVapidSubject === undefined || rawVapidSubject.trim() === ''
      ? DEFAULT_VAPID_SUBJECT
      : validateVapidSubject(rawVapidSubject);

  if (ensureHome) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
  }

  return { port, host, origins, home, asideBin, accountId, daemonUrl, webDir, vapidSubject, paths };
}
