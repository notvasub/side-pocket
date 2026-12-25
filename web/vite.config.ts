import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// PDF.js uses these fixed, licensed support-file names only on demand. Do not
// add fonts to the initial shell or give the PDF worker an external URL.
function localPdfAssets(): Plugin {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('pdfjs-dist/package.json');
  const packageRoot = dirname(manifest);
  const version: string = JSON.parse(readFileSync(manifest, 'utf8')).version;
  const root = `assets/pdfjs-${version}/`;
  const files = new Map<string, string>([['LICENSE', join(packageRoot, 'LICENSE')]]);
  for (const folder of ['standard_fonts', 'cmaps', 'iccs']) {
    for (const entry of readdirSync(join(packageRoot, folder), { withFileTypes: true })) {
      if (entry.isFile()) files.set(`${folder}/${entry.name}`, join(packageRoot, folder, entry.name));
    }
  }
  return {
    name: 'pocket-pdf-assets',
    configureServer(server) {
      server.middlewares.use('/' + root.replace(/\/$/, ''), (req, res, next) => {
        const name = req.url?.slice(1);
        const file = name && files.get(name);
        if (!file) return next();
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [name, path] of files) {
        this.emitFile({ type: 'asset', fileName: root + name, source: readFileSync(path) });
      }
    }
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), localPdfAssets()],
  publicDir: 'public',
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': { target: 'http://127.0.0.1:8790', ws: true }
    }
  }
});
