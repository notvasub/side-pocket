import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { staticRoutes } from '../../src/server/http/static.js';

let webDir: string;

function writeWeb(files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(webDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
}

beforeEach(() => {
  webDir = mkdtempSync(join(tmpdir(), 'aside-pocket-static-'));
  writeWeb({
    'index.html': '<!doctype html><title>app</title>',
    'sw.js': 'self.addEventListener("fetch", () => {});',
    'assets/app-abc.js': 'console.log("app");',
    'manifest.webmanifest': '{"name":"Aside Pocket"}',
  });
});

afterEach(() => {
  rmSync(webDir, { recursive: true, force: true });
});

describe('staticRoutes', () => {
  it('serves index.html for / with no-cache', async () => {
    const res = await staticRoutes(webDir).request('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe('<!doctype html><title>app</title>');
  });

  it('falls back to index.html for extensionless SPA routes', async () => {
    const res = await staticRoutes(webDir).request('/s/123');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe('<!doctype html><title>app</title>');
  });

  it('serves assets with an immutable cache header', async () => {
    const res = await staticRoutes(webDir).request('/assets/app-abc.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await res.text()).toBe('console.log("app");');
  });

  it('serves the manifest with the right content type', async () => {
    const res = await staticRoutes(webDir).request('/manifest.webmanifest');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/manifest+json');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe('{"name":"Aside Pocket"}');
  });

  it('serves sw.js with no-cache', async () => {
    const res = await staticRoutes(webDir).request('/sw.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript');
    expect(res.headers.get('cache-control')).toBe('no-cache');
  });

  it('returns 404 for a missing file with an extension', async () => {
    const res = await staticRoutes(webDir).request('/missing.js');
    expect(res.status).toBe(404);
  });

  it('returns 404 for /api/x without SPA fallback', async () => {
    const res = await staticRoutes(webDir).request('/api/x');
    expect(res.status).toBe(404);
  });

  it('rejects path traversal attempts', async () => {
    const app = staticRoutes(webDir);
    // Note: WHATWG Request normalizes literal/encoded dot segments (e.g. /%2e%2e/),
    // so traversal is exercised with encoded separators that survive normalization.
    expect((await app.request('/%2e%2e%2f%2e%2e%2fetc/passwd')).status).toBe(404);
    expect((await app.request('/..%2f..%2f..%2fetc/passwd')).status).toBe(404);
    expect((await app.request('/..%2fpackage.json')).status).toBe(404);
    expect((await app.request('/assets/..%2f..%2fpackage.json')).status).toBe(404);
  });

  it('decodes percent-encoded file names within the root', async () => {
    writeWeb({ 'assets/my file.js': 'ok' });
    const res = await staticRoutes(webDir).request('/assets/my%20file.js');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('returns 400 on malformed percent-encoding', async () => {
    const res = await staticRoutes(webDir).request('/%E0%A4%A');
    expect(res.status).toBe(400);
  });

  it('returns 503 when index.html is missing', async () => {
    rmSync(join(webDir, 'index.html'));
    const res = await staticRoutes(webDir).request('/');
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('Web app not built. Run: npm run build');
  });
});
