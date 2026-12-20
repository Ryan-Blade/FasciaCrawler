import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractCluster } from './extractor/staticExtractor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const VAULT_DIR = path.join(ROOT, 'vault');
const PORT = Number(process.env.PORT || 3234);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

function buildVaultPaths(slug) {
  return {
    vaultDir: `vault/${slug}`,
    markup: `/vault/${slug}/source/markup.html`,
    styles: `/vault/${slug}/source/styles.css`,
    behavior: `/vault/${slug}/source/behavior.js`,
    bundle: `/vault/${slug}/dist/widget.bundle.js`
  };
}

async function listVaultItems() {
  let entries;
  try {
    entries = await readdir(VAULT_DIR, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  const items = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(VAULT_DIR, entry.name, 'manifest.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      const slug = manifest.slug || entry.name;
      items.push({
        ...manifest,
        paths: buildVaultPaths(slug)
      });
    } catch {
      // Skip incomplete or invalid vault directories
    }
  }

  items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return items;
}

async function serveStaticFile(req, res, pathname, allowCrossOrigin = false) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  const resolved = path.resolve(ROOT, `.${decoded}`);
  if (!resolved.startsWith(ROOT + path.sep) && resolved !== ROOT) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  try {
    const info = await stat(resolved);
    const target = info.isDirectory() ? path.join(resolved, 'index.html') : resolved;
    const ext = path.extname(target).toLowerCase();
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    };
    if (allowCrossOrigin) {
      headers['Access-Control-Allow-Origin'] = '*';
      headers['Cross-Origin-Resource-Policy'] = 'cross-origin';
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(target).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const { pathname } = reqUrl;
  const method = req.method || 'GET';

  try {
    if (pathname === '/api/vault') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const items = await listVaultItems();
      sendJson(res, 200, { items });
      return;
    }

    if (pathname === '/api/extract') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = await readJsonBody(req);
      const clusterId = body.clusterId;
      if (clusterId === undefined || clusterId === null || Number.isNaN(Number(clusterId))) {
        sendJson(res, 400, { error: 'clusterId must be a valid number' });
        return;
      }

      const result = await extractCluster({
        clusterId: Number(clusterId),
        slug: body.slug ? String(body.slug) : undefined,
        source: body.source ? String(body.source) : undefined,
        clustersPath: body.clustersPath ? String(body.clustersPath) : undefined
      });

      const slug = result.manifest.slug;
      sendJson(res, 200, {
        manifest: result.manifest,
        paths: buildVaultPaths(slug)
      });
      return;
    }

    if (pathname.startsWith('/vault/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method not allowed');
        return;
      }
      await serveStaticFile(req, res, pathname, true);
      return;
    }

    if (pathname === '/' && (method === 'GET' || method === 'HEAD')) {
      res.writeHead(302, { Location: '/src/viewer/index.html' });
      res.end();
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      await serveStaticFile(req, res, pathname, false);
      return;
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
  } catch (err) {
    console.error(`[server error] ${method} ${pathname}:`, err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Stratum server listening at http://127.0.0.1:${PORT}`);
  console.log(`  Viewer:  http://127.0.0.1:${PORT}/src/viewer/index.html`);
  console.log(`  Vault:   http://127.0.0.1:${PORT}/api/vault`);
  console.log(`  Extract: POST http://127.0.0.1:${PORT}/api/extract`);
});
