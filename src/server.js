import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { extractCluster } from './extractor/staticExtractor.js';
import { classifyScripts } from './extractor/classify.js';
import { probeFeature } from './extractor/behavioralProbe.js';
import { replicateFromTrace } from './extractor/behavioralReplicator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const VAULT_DIR = path.join(ROOT, 'vault');
const PORT = Number(process.env.PORT || 3234);
const VALID_EXTRACT_MODES = new Set(['auto', 'static', 'behavioral']);
const MAX_EXTERNAL_SCRIPT_BYTES = 250 * 1024;
const SKIP_SCRIPT_URL_RE = /(google-analytics|googletagmanager|gtag|analytics|doubleclick|facebook\.net|connect\.facebook|hotjar|segment\.io|clarity\.ms|sentry|mixpanel|amplitude|intercom|adsbygoogle|telemetry|beacon)/i;

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'widget';
}

async function resolveExtractionTarget({ clusterId, slug, source, rootSelector, clustersPath = 'output/clusters.json' }) {
  let resolvedSource = source ? String(source).trim() : null;
  let resolvedRootSelector = rootSelector ? String(rootSelector).trim() : null;
  let resolvedSlug = slug ? slugify(slug) : null;
  let cluster = null;

  if (clusterId !== undefined && clusterId !== null && !Number.isNaN(Number(clusterId))) {
    const absClusters = path.resolve(ROOT, clustersPath);
    const clustersData = JSON.parse(await readFile(absClusters, 'utf8'));
    cluster = (clustersData.clusters || []).find((c) => Number(c.id) === Number(clusterId));
    if (!cluster) {
      throw new Error(`Cluster ${clusterId} not found in ${clustersPath}`);
    }

    if (!resolvedSource) {
      const metaSrc = clustersData.meta?.source || '';
      if (isHttpUrl(metaSrc)) {
        resolvedSource = metaSrc;
      } else if (metaSrc.toLowerCase().endsWith('.json')) {
        const topo = JSON.parse(await readFile(path.resolve(ROOT, metaSrc), 'utf8'));
        resolvedSource = topo.meta?.source || topo.meta?.fileUrl || null;
      } else if (metaSrc) {
        resolvedSource = metaSrc;
      }
    }

    if (!resolvedRootSelector) {
      const memberIds = new Set(cluster.nodeIds || []);
      const clusterNodes = (clustersData.nodes || []).filter((n) => memberIds.has(n.id));
      const rootNodes = clusterNodes.filter((n) => !n.parent || !memberIds.has(n.parent));
      const primary = rootNodes[0] || clusterNodes[0];
      resolvedRootSelector = primary?.attributes?.id
        ? `#${primary.attributes.id}`
        : (primary?.domPath || cluster.roots?.[0] || null);
    }

    if (!resolvedSlug) {
      const rootLabel = cluster.roots?.[0] || `cluster-${cluster.id}`;
      resolvedSlug = slugify(`c${cluster.id}-${rootLabel}`);
    }
  } else if (!resolvedSlug && resolvedRootSelector) {
    resolvedSlug = slugify(resolvedRootSelector);
  }

  return {
    cluster,
    source: resolvedSource,
    rootSelector: resolvedRootSelector,
    slug: resolvedSlug
  };
}

async function collectScriptsForClassify(targetSource) {
  if (!targetSource) return [];
  if (!isHttpUrl(targetSource)) {
    const abs = path.resolve(ROOT, targetSource);
    const html = await readFile(abs, 'utf8');
    return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
      (m, idx) => ({ code: m[1] || '', label: `inline script #${idx + 1}` })
    );
  }

  const origin = new URL(targetSource).origin;
  const externalScripts = [];
  const seen = new Set();
  const pending = [];

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('response', (response) => {
      const url = response.url();
      if (seen.has(url) || SKIP_SCRIPT_URL_RE.test(url)) return;
      try {
        if (new URL(url).origin !== origin) return;
      } catch {
        return;
      }
      if (response.status() < 200 || response.status() >= 300) return;
      const ct = (response.headers()['content-type'] || '').toLowerCase();
      if (!ct.includes('javascript') && !ct.includes('ecmascript') && response.request()?.resourceType?.() !== 'script') {
        return;
      }
      const cl = Number(response.headers()['content-length'] || 0);
      if (cl > MAX_EXTERNAL_SCRIPT_BYTES) return;
      seen.add(url);
      pending.push(
        (async () => {
          try {
            const text = await response.text();
            if (Buffer.byteLength(text, 'utf8') <= MAX_EXTERNAL_SCRIPT_BYTES) {
              externalScripts.push({ code: text, label: url });
            }
          } catch {
            // ignore unreadable response
          }
        })()
      );
    });

    await page.goto(targetSource, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1000);
    if (pending.length > 0) await Promise.allSettled(pending);

    const inlineScripts = await page.evaluate(() =>
      Array.from(document.querySelectorAll('script'))
        .filter((s) => {
          if (s.hasAttribute('src')) return false;
          const t = (s.getAttribute('type') || '').trim().toLowerCase();
          return t === '' || t === 'text/javascript' || t === 'application/javascript' || t === 'module';
        })
        .map((s, idx) => ({ code: s.textContent || '', label: `inline script #${idx + 1}` }))
    );

    return [...inlineScripts, ...externalScripts];
  } finally {
    await browser.close();
  }
}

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

function buildVaultPaths(slug, hasTrace = false) {
  return {
    vaultDir: `vault/${slug}`,
    markup: `/vault/${slug}/source/markup.html`,
    styles: `/vault/${slug}/source/styles.css`,
    behavior: `/vault/${slug}/source/behavior.js`,
    bundle: `/vault/${slug}/dist/widget.bundle.js`,
    ...(hasTrace ? { trace: `/vault/${slug}/trace.json` } : {})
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
      let hasTrace = Boolean(manifest.files?.trace);
      if (!hasTrace) {
        try {
          await stat(path.join(VAULT_DIR, entry.name, 'trace.json'));
          hasTrace = true;
        } catch {
          hasTrace = false;
        }
      }
      items.push({
        ...manifest,
        paths: buildVaultPaths(slug, hasTrace)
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
      const requestedMode = String(body.mode || 'auto').toLowerCase();
      if (!VALID_EXTRACT_MODES.has(requestedMode)) {
        sendJson(res, 400, { error: `Invalid mode "${requestedMode}". Use "auto", "static", or "behavioral".` });
        return;
      }

      const hasClusterId =
        body.clusterId !== undefined && body.clusterId !== null && !Number.isNaN(Number(body.clusterId));
      const hasDirectTarget = Boolean(body.source && body.rootSelector);
      if (!hasClusterId && !hasDirectTarget) {
        sendJson(res, 400, { error: 'Provide a valid numeric clusterId (or both source and rootSelector).' });
        return;
      }

      const target = await resolveExtractionTarget({
        clusterId: hasClusterId ? Number(body.clusterId) : undefined,
        slug: body.slug ? String(body.slug) : undefined,
        source: body.source ? String(body.source) : undefined,
        rootSelector: body.rootSelector ? String(body.rootSelector) : undefined,
        clustersPath: body.clustersPath ? String(body.clustersPath) : undefined
      });

      let modeUsed = requestedMode;
      let classification = null;

      if (requestedMode === 'auto') {
        const scripts = await collectScriptsForClassify(target.source);
        classification = classifyScripts(scripts);
        modeUsed = classification.mode;
        console.log(
          `[classify] ${target.source} -> ${modeUsed}${classification.reasons.length ? ` (${classification.reasons.join('; ')})` : ''}`
        );
      }

      let result;
      if (modeUsed === 'behavioral') {
        if (!target.source || !target.rootSelector) {
          sendJson(res, 400, { error: 'Behavioral extraction requires a resolvable source and rootSelector.' });
          return;
        }
        await probeFeature({
          source: target.source,
          rootSelector: target.rootSelector,
          slug: target.slug
        });
        result = await replicateFromTrace(target.slug);
      } else {
        if (!hasClusterId) {
          sendJson(res, 400, { error: 'Static extraction requires a numeric clusterId.' });
          return;
        }
        result = await extractCluster({
          clusterId: Number(body.clusterId),
          slug: target.slug || undefined,
          source: target.source || undefined,
          clustersPath: body.clustersPath ? String(body.clustersPath) : undefined
        });
      }

      const slug = result.manifest.slug;
      const hasTrace = modeUsed === 'behavioral' || Boolean(result.manifest.files?.trace);
      sendJson(res, 200, {
        manifest: result.manifest,
        paths: buildVaultPaths(slug, hasTrace),
        modeUsed,
        classification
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
