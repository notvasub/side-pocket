import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
  '.map': 'application/json',
};

function contentTypeFor(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

export function staticRoutes(webDir: string): Hono {
  const root = path.resolve(webDir);
  const app = new Hono();

  app.get('*', async (c) => {
    // Read the path straight from the request URL so encoded dot segments are
    // not collapsed by URL normalization before the traversal check.
    const url = c.req.url;
    const pathStart = url.indexOf('/', url.indexOf('://') + 3);
    let rawPath = pathStart === -1 ? '/' : url.slice(pathStart);
    const queryOrHash = rawPath.search(/[?#]/);
    if (queryOrHash !== -1) rawPath = rawPath.slice(0, queryOrHash);
    let pathname: string;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      return c.text('Bad Request', 400);
    }
    if (pathname.includes('\0')) return c.text('Bad Request', 400);

    const resolved = path.resolve(root, '.' + pathname);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      return c.text('Not Found', 404);
    }

    let file: string;
    let cachePath: string;
    if (await isFile(resolved)) {
      file = resolved;
      cachePath = pathname;
    } else if (!path.extname(pathname) && !pathname.startsWith('/api/') && !pathname.startsWith('/admin/')) {
      const indexFile = path.join(root, 'index.html');
      if (!(await isFile(indexFile))) {
        return c.text('Web app not built. Run: npm run build', 503);
      }
      file = indexFile;
      cachePath = '/index.html';
    } else {
      return c.text('Not Found', 404);
    }

    const cacheControl = cachePath.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    return c.body(new Uint8Array(await fs.readFile(file)), 200, {
      'Content-Type': contentTypeFor(file),
      'Cache-Control': cacheControl,
    });
  });

  return app;
}
