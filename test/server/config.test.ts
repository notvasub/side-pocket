import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, findRepoRoot, loadConfig, parseEnvFile } from '../../src/server/config.js';
import { AppError, BadRequestError, ConflictError, NotFoundError, TabAccessError } from '../../src/server/errors.js';

const testFile = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(testFile), '../..');

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'aside-pocket-config-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hasAncestorPackageJson(start: string): boolean {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

describe('loadConfig', () => {
  it('returns defaults for an empty env', () => {
    const cfg = loadConfig({}, { ensureHome: false, homedir: tmp });
    expect(cfg.port).toBe(8790);
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.origins).toEqual(['http://127.0.0.1:8790', 'http://localhost:8790']);
    expect(cfg.home).toBe(join(tmp, '.aside-pocket'));
    expect(cfg.asideBin).toBe(join(tmp, '.local/bin/aside'));
    expect(cfg.accountId).toBe(0);
    expect(cfg.daemonUrl).toBe('http://127.0.0.1:21420');
    expect(cfg.webDir).toBe(join(repoRoot, 'dist/web'));
    expect(cfg.paths).toEqual({
      adminKey: join(tmp, '.aside-pocket', 'admin.key'),
      devices: join(tmp, '.aside-pocket', 'devices.json'),
      vapid: join(tmp, '.aside-pocket', 'vapid.json'),
      push: join(tmp, '.aside-pocket', 'push.json'),
      envFile: join(tmp, '.aside-pocket', 'env'),
    });
    expect(existsSync(join(tmp, '.aside-pocket'))).toBe(false);
  });

  it('honors overrides of every variable', () => {
    const customHome = join(tmp, 'custom-home');
    const customWeb = join(tmp, 'web-dist');
    const cfg = loadConfig(
      {
        ASIDE_POCKET_PORT: '9123',
        ASIDE_POCKET_HOST: '::1',
        ASIDE_POCKET_ORIGINS: 'https://mac.tail.ts.net, http://127.0.0.1:9123 , https://mac.tail.ts.net',
        ASIDE_POCKET_HOME: customHome,
        ASIDE_BIN: '/opt/aside/bin/aside',
        ASIDE_ACCOUNT_ID: '42',
        ASIDE_DAEMON_URL: 'http://localhost:21500/',
        ASIDE_POCKET_WEB_DIR: customWeb,
      },
      { ensureHome: false, homedir: tmp },
    );
    expect(cfg.port).toBe(9123);
    expect(cfg.host).toBe('::1');
    expect(cfg.origins).toEqual(['http://127.0.0.1:9123', 'http://localhost:9123', 'https://mac.tail.ts.net']);
    expect(cfg.home).toBe(customHome);
    expect(cfg.asideBin).toBe('/opt/aside/bin/aside');
    expect(cfg.accountId).toBe(42);
    expect(cfg.daemonUrl).toBe('http://localhost:21500');
    expect(cfg.webDir).toBe(customWeb);
    expect(cfg.paths.envFile).toBe(join(customHome, 'env'));
  });

  it('expands a leading ~/ in ASIDE_POCKET_HOME', () => {
    const cfg = loadConfig({ ASIDE_POCKET_HOME: '~/pocket-home' }, { ensureHome: false, homedir: tmp });
    expect(cfg.home).toBe(join(tmp, 'pocket-home'));
    expect(cfg.paths.adminKey).toBe(join(tmp, 'pocket-home', 'admin.key'));
  });

  it('allows localhost and ::1 hosts', () => {
    expect(loadConfig({ ASIDE_POCKET_HOST: 'localhost' }, { ensureHome: false, homedir: tmp }).host).toBe('localhost');
    expect(loadConfig({ ASIDE_POCKET_HOST: '::1' }, { ensureHome: false, homedir: tmp }).host).toBe('::1');
  });

  it('rejects non-loopback hosts', () => {
    for (const host of ['0.0.0.0', '192.0.2.10']) {
      expect(() => loadConfig({ ASIDE_POCKET_HOST: host }, { ensureHome: false, homedir: tmp })).toThrow(ConfigError);
    }
  });

  it('rejects invalid ports and account ids', () => {
    for (const port of ['0', '65536', 'abc', '87.5', '-1', '99999999999999999999']) {
      expect(() => loadConfig({ ASIDE_POCKET_PORT: port }, { ensureHome: false, homedir: tmp })).toThrow(ConfigError);
    }
    for (const id of ['-1', 'abc', '1.5']) {
      expect(() => loadConfig({ ASIDE_ACCOUNT_ID: id }, { ensureHome: false, homedir: tmp })).toThrow(ConfigError);
    }
  });

  it('validates configured origins', () => {
    expect(() =>
      loadConfig({ ASIDE_POCKET_ORIGINS: 'https://mac.tail.ts.net/x' }, { ensureHome: false, homedir: tmp }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ASIDE_POCKET_ORIGINS: 'https://mac.tail.ts.net/' }, { ensureHome: false, homedir: tmp }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ASIDE_POCKET_ORIGINS: 'ftp://mac.tail.ts.net' }, { ensureHome: false, homedir: tmp }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ASIDE_POCKET_ORIGINS: 'not a url' }, { ensureHome: false, homedir: tmp }),
    ).toThrow(ConfigError);
    const cfg = loadConfig(
      { ASIDE_POCKET_ORIGINS: 'https://mac.tail.ts.net' },
      { ensureHome: false, homedir: tmp },
    );
    expect(cfg.origins).toContain('https://mac.tail.ts.net');
  });

  it('reads the VAPID subject from the env file and validates it', () => {
    expect(loadConfig({}, { ensureHome: false, homedir: tmp }).vapidSubject).toBe('mailto:aside-pocket@example.com');
    const home = join(tmp, '.aside-pocket');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'env'), 'ASIDE_POCKET_VAPID_SUBJECT=https://mac.tail.ts.net\n');
    expect(loadConfig({}, { ensureHome: false, homedir: tmp }).vapidSubject).toBe('https://mac.tail.ts.net');
    expect(
      loadConfig({ ASIDE_POCKET_VAPID_SUBJECT: 'mailto:me@example.org' }, { ensureHome: false, homedir: tmp }).vapidSubject,
    ).toBe('mailto:me@example.org');
    for (const bad of ['http://mac.tail.ts.net', 'mailto:nobody', 'not a url']) {
      expect(() => loadConfig({ ASIDE_POCKET_VAPID_SUBJECT: bad }, { ensureHome: false, homedir: tmp })).toThrow(ConfigError);
    }
  });

  it('validates the daemon URL', () => {
    expect(() =>
      loadConfig({ ASIDE_DAEMON_URL: 'http://10.0.0.1:21420' }, { ensureHome: false, homedir: tmp }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ASIDE_DAEMON_URL: 'https://127.0.0.1:21420' }, { ensureHome: false, homedir: tmp }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ASIDE_DAEMON_URL: 'not a url' }, { ensureHome: false, homedir: tmp }),
    ).toThrow(ConfigError);
    expect(
      loadConfig({ ASIDE_DAEMON_URL: 'http://[::1]:21420/' }, { ensureHome: false, homedir: tmp }).daemonUrl,
    ).toBe('http://[::1]:21420');
    expect(
      loadConfig({ ASIDE_DAEMON_URL: 'http://127.0.0.1:21420///' }, { ensureHome: false, homedir: tmp }).daemonUrl,
    ).toBe('http://127.0.0.1:21420');
  });

  it('merges ASIDE_* keys from home/env underneath process env and ignores other keys', () => {
    const home = join(tmp, '.aside-pocket');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, 'env'),
      [
        '# comment',
        '',
        'ASIDE_POCKET_PORT=9000',
        'ASIDE_BIN="/file/bin/aside"',
        "ASIDE_POCKET_ORIGINS='https://mac.tail.ts.net'",
        'export ASIDE_ACCOUNT_ID=7',
        'ASIDE_DAEMON_URL=http://localhost:21429',
        'SOME_OTHER_KEY=ignored',
        'UNRELATED_TOKEN=do-not-use',
      ].join('\n'),
    );
    const fromFile = loadConfig({}, { ensureHome: false, homedir: tmp });
    expect(fromFile.port).toBe(9000);
    expect(fromFile.asideBin).toBe('/file/bin/aside');
    expect(fromFile.accountId).toBe(7);
    expect(fromFile.daemonUrl).toBe('http://localhost:21429');
    expect(fromFile.origins).toContain('https://mac.tail.ts.net');
    expect(fromFile.origins).toContain('http://127.0.0.1:9000');

    const fromEnv = loadConfig(
      { ASIDE_POCKET_PORT: '9001', ASIDE_BIN: '/env/bin/aside' },
      { ensureHome: false, homedir: tmp },
    );
    expect(fromEnv.port).toBe(9001);
    expect(fromEnv.asideBin).toBe('/env/bin/aside');
    expect(fromEnv.accountId).toBe(7);
    expect(fromEnv.daemonUrl).toBe('http://localhost:21429');
  });

  it('creates the home directory with mode 0700 by default', () => {
    const home = join(tmp, 'nested', 'home');
    const cfg = loadConfig({ ASIDE_POCKET_HOME: home }, { homedir: tmp });
    expect(cfg.home).toBe(home);
    expect(statSync(home).isDirectory()).toBe(true);
    expect(statSync(home).mode & 0o777).toBe(0o700);

    const existing = join(tmp, 'existing-home');
    mkdirSync(existing, { mode: 0o755 });
    loadConfig({ ASIDE_POCKET_HOME: existing }, { homedir: tmp });
    expect(statSync(existing).mode & 0o777).toBe(0o700);
  });

  it('does not create the home directory when ensureHome is false', () => {
    const home = join(tmp, 'absent');
    loadConfig({ ASIDE_POCKET_HOME: home }, { ensureHome: false, homedir: tmp });
    expect(existsSync(home)).toBe(false);
  });
});

describe('parseEnvFile', () => {
  it('parses KEY=VALUE lines, comments, export and one pair of quotes', () => {
    const parsed = parseEnvFile(
      [
        '# a comment',
        '',
        '  ASIDE_A=plain  ',
        'export ASIDE_B="quoted value"',
        "ASIDE_C='single'",
        'ASIDE_D=""',
        'ASIDE_E="only-left',
        'ASIDE_F=a=b=c',
        'ASIDE_G = spaced ',
      ].join('\r\n'),
    );
    expect(parsed).toEqual({
      ASIDE_A: 'plain',
      ASIDE_B: 'quoted value',
      ASIDE_C: 'single',
      ASIDE_D: '',
      ASIDE_E: '"only-left',
      ASIDE_F: 'a=b=c',
      ASIDE_G: 'spaced',
    });
  });
});

describe('findRepoRoot', () => {
  it('finds the repo root from this test file', () => {
    const root = findRepoRoot(testFile);
    expect(root).toBe(repoRoot);
    expect(existsSync(join(root, 'package.json'))).toBe(true);
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toContain('"name": "aside-pocket"');
  });

  it('throws ConfigError when no ancestor has package.json', () => {
    if (hasAncestorPackageJson(tmp)) return;
    expect(() => findRepoRoot(join(tmp, 'deep', 'file.ts'))).toThrow(ConfigError);
  });
});

describe('errors', () => {
  it('carry HTTP status and code', () => {
    const notFound = new NotFoundError();
    expect(notFound).toBeInstanceOf(AppError);
    expect(notFound).toBeInstanceOf(Error);
    expect(notFound.status).toBe(404);
    expect(notFound.code).toBe('not_found');
    expect(notFound.message).toBe('Not found');
    expect(notFound.name).toBe('NotFoundError');

    const tab = new TabAccessError();
    expect(tab.status).toBe(403);
    expect(tab.code).toBe('tab_access');
    expect(tab.message).toBe('Tab is not part of this session');
    expect(tab.name).toBe('TabAccessError');

    const customTab = new TabAccessError('nope');
    expect(customTab.message).toBe('nope');

    const conflict = new ConflictError('already_paired', 'Already paired');
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe('already_paired');
    expect(conflict.message).toBe('Already paired');
    expect(conflict.name).toBe('ConflictError');

    const bad = new BadRequestError('Bad input');
    expect(bad.status).toBe(400);
    expect(bad.code).toBe('invalid_input');
    expect(bad.message).toBe('Bad input');
    expect(bad.name).toBe('BadRequestError');
    expect(new BadRequestError('Bad', 'custom').code).toBe('custom');

    const base = new AppError(418, 'teapot', 'short and stout');
    expect(base.status).toBe(418);
    expect(base.code).toBe('teapot');
    expect(base.name).toBe('AppError');
  });
});
