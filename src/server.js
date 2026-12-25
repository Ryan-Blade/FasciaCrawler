import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeBrowser, withPage } from './browser/pool.js';
import {
  getBlastRadius,
  inspectCluster,
  listDesktopApps,
  scanAndCluster
} from './engine/stratumEngine.js';
import { runStaticExtract } from './extractor/staticExtractor.js';
import { extractStaticHtmlCluster } from './extractor/staticHtmlExtractor.js';
import { exportDesktopBlueprint } from './extractor/desktopBlueprintExporter.js';
import { classifyScripts } from './extractor/classify.js';
import { probeFeature } from './extractor/behavioralProbe.js';
import { replicateFromTrace } from './extractor/behavioralReplicator.js';
import { parseClusterId } from './extractor/verticalSplit.js';
import { applyOrExport, checkConflicts, computeDiff } from './merge/reconcile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const VAULT_DIR = path.join(ROOT, 'vault');
const PORT = Number(process.env.PORT || 3234);
const VALID_EXTRACT_MODES = new Set(['auto', 'static', 'behavioral']);
const extractCache = new Map(); // cacheKey -> { slug, manifestPath, bundlePath, cachedAt }
let isScanning = false;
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

function deriveSitePrefix(sourceUrl) {
  if (!sourceUrl) return '';
  if (isHttpUrl(sourceUrl)) {
    try {
      const host = new URL(sourceUrl).hostname.replace(/^www\./i, '');
      const parts = host.split('.').filter(Boolean);
      const base = parts.length > 2 ? parts.slice(0, -1).join('-') : parts[0];
      return slugify(base);
    } catch {
      return '';
    }
  }
  const baseName = path.basename(sourceUrl, path.extname(sourceUrl));
  return slugify(baseName);
}

function normalizeTargetForCache(target) {
  const raw = String(target || '').trim();
  if (!raw) return '';
  if (isHttpUrl(raw)) {
    try {
      const u = new URL(raw);
      u.hash = '';
      return u.href;
    } catch {
      return raw;
    }
  }
  return path.resolve(ROOT, raw).replace(/\\/g, '/').toLowerCase();
}

export function buildExtractCacheKey({ target, clusterId, mode, slug, clusterNodes = [] } = {}) {
  const normalizedTarget = normalizeTargetForCache(target);
  const normalizedClusterId =
    clusterId !== undefined && clusterId !== null && clusterId !== '' && Number.isFinite(Number(clusterId))
      ? Number(clusterId)
      : null;
  const normalizedMode = String(mode || 'auto').toLowerCase();
  const normalizedSlug = slug ? slugify(slug) : '';
  const sortedSelectors = (Array.isArray(clusterNodes) ? clusterNodes : [])
    .map((n) => String(n?.path || n?.domPath || n?.label || n?.id || '').trim())
    .filter(Boolean)
    .sort();

  const payload = JSON.stringify({
    target: normalizedTarget,
    clusterId: normalizedClusterId,
    mode: normalizedMode,
    slug: normalizedSlug,
    selectors: sortedSelectors
  });
  return createHash('sha256').update(payload).digest('hex');
}

async function verifyCachedExtractEntry(slug) {
  const vaultDir = path.resolve(VAULT_DIR, slug);
  const manifestPath = path.join(vaultDir, 'manifest.json');
  const bundlePath = path.join(vaultDir, 'dist', 'widget.bundle.js');
  try {
    await Promise.all([stat(manifestPath), stat(bundlePath)]);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    return { slug, manifestPath, bundlePath, manifest };
  } catch {
    return null;
  }
}

async function lookupExtractCache(cacheKey) {
  if (!cacheKey) return null;

  // Tier 1: In-memory Map lookup
  const memEntry = extractCache.get(cacheKey);
  if (memEntry) {
    const verified = await verifyCachedExtractEntry(memEntry.slug);
    if (verified) return verified;
    extractCache.delete(cacheKey);
  }

  // Tier 2: Disk persistence lookup across vault/*/manifest.json
  let dirEntries;
  try {
    dirEntries = await readdir(VAULT_DIR, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const dirent of dirEntries) {
    if (!dirent.isDirectory()) continue;
    const slug = dirent.name;
    const manifestPath = path.join(VAULT_DIR, slug, 'manifest.json');
    let manifest;
    try {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    if (manifest?.cacheKey !== cacheKey) continue;

    const verified = await verifyCachedExtractEntry(slug);
    if (verified) {
      extractCache.set(cacheKey, {
        slug: verified.slug,
        manifestPath: verified.manifestPath,
        bundlePath: verified.bundlePath,
        cachedAt: manifest.createdAt || new Date().toISOString()
      });
      return verified;
    }
  }

  return null;
}

function evictExtractCacheBySlug(slug) {
  for (const [key, entry] of extractCache.entries()) {
    if (entry.slug === slug) {
      extractCache.delete(key);
    }
  }
}

async function resolveExtractionTarget({ clusterId, slug, source, rootSelector, clustersPath = 'output/clusters.json' }) {
  let resolvedSource = source ? String(source).trim() : null;
  let resolvedRootSelector = rootSelector ? String(rootSelector).trim() : null;
  let resolvedSlug = slug ? slugify(slug) : null;
  let cluster = null;
  let clustersData = null;
  let clusterNodes = [];
  let hasClusterInteractivity = true; // default true for direct source+rootSelector calls

  const validClusterId =
    clusterId !== undefined && clusterId !== null && clusterId !== '' && Number.isFinite(Number(clusterId));

  if (validClusterId) {
    const numericId = Number(clusterId);
    const absClusters = path.resolve(ROOT, clustersPath);
    clustersData = JSON.parse(await readFile(absClusters, 'utf8'));
    cluster = (clustersData.clusters || []).find((c) => Number(c.id) === numericId);
    if (!cluster) {
      throw new Error(`Cluster ${numericId} not found in ${clustersPath}`);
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

    const hasNodeIdsList = Array.isArray(cluster.nodeIds) && cluster.nodeIds.length > 0;
    const memberIds = hasNodeIdsList
      ? new Set(cluster.nodeIds)
      : new Set(
          (clustersData.nodes || [])
            .filter((n) => Number(n.clusterId) === numericId)
            .map((n) => n.id)
        );
    const clusterNodesList = (clustersData.nodes || []).filter((n) => memberIds.has(n.id));
    clusterNodes = clusterNodesList;
    const rootNodes = clusterNodes.filter((n) => {
      const pid = n.parentId !== undefined ? n.parentId : n.parent;
      return !pid || !memberIds.has(pid);
    });

    if (!resolvedRootSelector) {
      const primary = rootNodes[0] || clusterNodes[0];
      const primaryAttrs = primary?.attributes || primary?.platformRaw?.attributes || {};
      resolvedRootSelector =
        primary?.domPath ||
        primary?.path ||
        (primaryAttrs.id ? `#${primaryAttrs.id}` : cluster.roots?.[0] || cluster.name || null);
    }

    if (!resolvedSlug) {
      const sitePrefix = deriveSitePrefix(resolvedSource);
      const rawRoot = cluster.roots?.[0] || cluster.name || `cluster-${cluster.id}`;
      const shortRoot = rawRoot.split('.')[0].replace(/^#/, '');
      resolvedSlug = slugify([sitePrefix, `c${cluster.id}`, shortRoot].filter(Boolean).join('-'));
    }

    // Check whether this cluster actually has JS bindings or interactive controls attached
    const hasStaticJsBindings =
      clusterNodes.some((n) => {
        const evs = n.eventListeners || n.signals?.events;
        return Array.isArray(evs) && evs.length > 0;
      }) ||
      (clustersData.edges || []).some(
        (e) =>
          (e.type === 'eventBinding' || e.type === 'dataBinding') &&
          (memberIds.has(e.source) || memberIds.has(e.target))
      );

    const hasInteractiveControl = clusterNodes.some((n) => {
      const tag = (n.type || n.platformRaw?.tag || '').toLowerCase();
      const attrs = n.attributes || n.platformRaw?.attributes || {};
      const role = (attrs.role || '').toLowerCase();
      const inputType = (attrs.type || '').toLowerCase();
      if (role === 'button' || role === 'switch' || role === 'tab') return true;
      if (attrs.onclick !== undefined) return true;
      if (tag === 'form' || tag === 'select' || tag === 'textarea' || tag === 'button') return true;
      if (tag === 'input' && inputType !== 'hidden') return true;
      return false;
    });

    hasClusterInteractivity = hasStaticJsBindings || hasInteractiveControl;
  } else if (!resolvedSlug && resolvedRootSelector) {
    resolvedSlug = slugify(resolvedRootSelector);
  }

  return {
    cluster,
    clusterNodes,
    source: resolvedSource,
    rootSelector: resolvedRootSelector,
    slug: resolvedSlug,
    hasClusterInteractivity,
    scanMode: clustersData?.meta?.scanMode || null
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

  return withPage(
    async (page) => {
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

      await page.goto(targetSource, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(800);
      if (pending.length > 0) {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((resolve) => setTimeout(resolve, 3000))
        ]);
      }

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
    },
    {
      viewport: { width: 1280, height: 900 },
      ignoreHTTPSErrors: true,
      blockHeavyResources: true,
      extraBlockedTypes: ['websocket'],
      blockUrlRe: SKIP_SCRIPT_URL_RE
    }
  );
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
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

function buildVaultPaths(slug, hasTrace = false, manifest = null) {
  if (manifest?.targetKind === 'desktop' || manifest?.extractorMode === 'desktop-blueprint') {
    return {
      vaultDir: `vault/${slug}`,
      simulator: `/vault/${slug}/${(manifest.files?.simulator || 'simulator.html').replace(/^\/+/, '')}`,
      uiaManifest: `/vault/${slug}/${(manifest.files?.uiaManifest || 'uia-manifest.json').replace(/^\/+/, '')}`,
      uiaScript: `/vault/${slug}/${(manifest.files?.uiaScript || 'uia-patterns.ps1').replace(/^\/+/, '')}`
    };
  }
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
      if (!hasTrace && manifest.targetKind !== 'desktop') {
        try {
          await stat(path.join(VAULT_DIR, entry.name, 'trace.json'));
          hasTrace = true;
        } catch {
          hasTrace = false;
        }
      }
      items.push({
        ...manifest,
        paths: buildVaultPaths(slug, hasTrace, manifest)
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
    res.writeHead(400, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end('Bad Request');
    return;
  }

  const segments = decoded.split(/[/\\]+/).filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    res.writeHead(403, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end('Forbidden');
    return;
  }

  const resolved = segments.length > 0 ? path.resolve(ROOT, path.join(...segments)) : ROOT;
  if (resolved !== ROOT && !resolved.startsWith(ROOT + path.sep)) {
    res.writeHead(403, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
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
    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end('Not found');
  }
}

function validateReconcileTarget(rawTarget) {
  if (rawTarget === undefined || rawTarget === null || rawTarget === '') return null;
  if (typeof rawTarget !== 'string') return false;
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;
  if (isHttpUrl(trimmed)) return trimmed;

  if (path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed)) {
    return false;
  }
  const segments = trimmed.split(/[/\\]+/).filter((seg) => seg && seg !== '.');
  if (segments.length === 0 || segments.some((seg) => seg === '..')) {
    return false;
  }
  const resolved = path.resolve(ROOT, path.join(...segments));
  if (!resolved.startsWith(ROOT + path.sep)) {
    return false;
  }
  return segments.join('/');
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const { pathname } = reqUrl;
  const method = req.method || 'GET';

  try {
    if (pathname === '/api/apps') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      try {
        const apps = await listDesktopApps();
        sendJson(res, 200, { apps });
      } catch (err) {
        sendJson(res, 500, { error: err.message || 'Failed to list running Windows applications.' });
      }
      return;
    }

    if (pathname === '/api/blast-radius') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const targetId = reqUrl.searchParams.get('id') || reqUrl.searchParams.get('clusterId') || '';
      if (!targetId.trim()) {
        sendJson(res, 400, { error: 'Provide ?id=<clusterIdOrNodeId>.' });
        return;
      }
      try {
        const radius = await getBlastRadius(targetId);
        sendJson(res, 200, radius);
      } catch (err) {
        sendJson(res, err.code === 'NOT_FOUND' ? 404 : 500, { error: err.message });
      }
      return;
    }

    if (pathname === '/api/scan') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = await readJsonBody(req);
      if (isScanning) {
        sendJson(res, 409, {
          error: 'A scan is already in progress. Please wait for it to finish.'
        });
        return;
      }

      isScanning = true;
      const reqLabel = `[perf] /api/scan ${body.kind || 'web'} ${body.target || body.pid || ''}`;
      console.time(reqLabel);
      try {
        const result = await scanAndCluster({
          kind: body.kind,
          target: body.target,
          pid: body.pid,
          title: body.title,
          maxNodes: body.maxNodes,
          rootSelector: body.rootSelector,
          mode: body.mode || 'auto'
        });
        sendJson(res, 200, result);
      } catch (err) {
        const stderr = (err.stderr || '').toString().trim();
        const detail = stderr || err.message || 'Unknown error';
        console.error(`[scan error]: ${detail}`);
        const isValidationErr = /Invalid target|Desktop scan requires/i.test(detail);
        sendJson(res, isValidationErr ? 400 : 500, {
          error: detail,
          stderr
        });
      } finally {
        console.timeEnd(reqLabel);
        isScanning = false;
      }
      return;
    }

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
      if (method === 'GET') {
        const rawClusterId = reqUrl.searchParams.get('clusterId');
        const numericId = parseClusterId(rawClusterId);
        if (numericId === null) {
          sendJson(res, 400, {
            error: 'Provide a valid clusterId query parameter (e.g. GET /api/extract?clusterId=C2).'
          });
          return;
        }
        try {
          const t0 = performance.now();
          const result = await inspectCluster(numericId);
          const extractMs = Math.round(performance.now() - t0);
          sendJson(res, 200, { ...result, extractMs });
        } catch (err) {
          if (err.code === 'CLUSTER_NOT_FOUND') {
            sendJson(res, 404, { error: err.message });
          } else {
            sendJson(res, 500, { error: err.message || 'Vertical split extraction failed' });
          }
        }
        return;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = await readJsonBody(req);
      const reqStart = performance.now();
      const forceExtract = body.force === true;
      const requestedMode = String(body.mode || 'auto').toLowerCase();
      if (!VALID_EXTRACT_MODES.has(requestedMode)) {
        sendJson(res, 400, { error: `Invalid mode "${requestedMode}". Use "auto", "static", or "behavioral".` });
        return;
      }

      // Explicitly allow clusterId === 0 while rejecting undefined, null, empty string, and NaN
      const hasClusterId =
        body.clusterId !== undefined &&
        body.clusterId !== null &&
        body.clusterId !== '' &&
        Number.isFinite(Number(body.clusterId));
      const hasDirectTarget = Boolean(body.source && body.rootSelector);
      if (!hasClusterId && !hasDirectTarget) {
        sendJson(res, 400, { error: 'Provide a valid numeric clusterId (or both source and rootSelector).' });
        return;
      }

      // Branch immediately for desktop UIA targets -> Desktop Component Blueprint export
      if (hasClusterId) {
        try {
          const clustersJson = JSON.parse(
            await readFile(path.join(ROOT, 'output', 'clusters.json'), 'utf8')
          );
          if (clustersJson.meta?.targetKind === 'desktop') {
            const t0 = performance.now();
            const exported = await exportDesktopBlueprint({
              clusterId: Number(body.clusterId),
              slug: body.slug ? String(body.slug) : undefined,
              clustersPath: path.join(ROOT, 'output', 'clusters.json'),
              vaultDir: VAULT_DIR
            });
            const extractMs = Math.round(performance.now() - t0);
            console.error(`[perf] /api/extract (desktop-blueprint) extractMs=${extractMs}`);
            sendJson(res, 200, {
              manifest: exported.manifest,
              paths: buildVaultPaths(exported.manifest.slug, false, exported.manifest),
              modeUsed: 'desktop-blueprint',
              cached: false,
              extractMs,
              classification: {
                mode: 'desktop-blueprint',
                reasons: ['Windows UI Automation target exported as Desktop Component Blueprint']
              }
            });
            return;
          }
        } catch (err) {
          if (err.code !== 'ENOENT') {
            sendJson(res, 500, {
              error: `[desktop-blueprint] ${err.message}`,
              step: 'extract'
            });
            return;
          }
        }
      }

      const target = await resolveExtractionTarget({
        clusterId: hasClusterId ? Number(body.clusterId) : undefined,
        slug: body.slug ? String(body.slug) : undefined,
        source: body.source ? String(body.source) : undefined,
        rootSelector: body.rootSelector ? String(body.rootSelector) : undefined,
        clustersPath: body.clustersPath ? String(body.clustersPath) : undefined
      });

      const cacheKey = buildExtractCacheKey({
        target: target.source,
        clusterId: hasClusterId ? Number(body.clusterId) : null,
        mode: requestedMode,
        slug: body.slug ? String(body.slug) : '',
        clusterNodes: target.clusterNodes
      });

      if (!forceExtract) {
        const cached = await lookupExtractCache(cacheKey);
        if (cached) {
          const extractMs = Math.round(performance.now() - reqStart);
          const modeUsed = cached.manifest.extractorMode || (requestedMode === 'auto' ? 'static' : requestedMode);
          const hasTrace = modeUsed === 'behavioral' || Boolean(cached.manifest.files?.trace);
          console.log(`[perf] /api/extract (cache-hit) cluster=${body.clusterId ?? target.rootSelector}: ${extractMs}ms`);
          sendJson(res, 200, {
            manifest: cached.manifest,
            paths: buildVaultPaths(cached.slug, hasTrace, cached.manifest),
            modeUsed,
            cached: true,
            extractMs,
            classification: null
          });
          return;
        }
      }

      let modeUsed = requestedMode;
      let classification = null;

      if (requestedMode === 'auto') {
        if (hasClusterId && !target.hasClusterInteractivity) {
          modeUsed = 'static';
          classification = {
            mode: 'static',
            reasons: ['Cluster has no interactive JS controls or event/data bindings'],
            skippedScriptScan: true
          };
          console.log(`[classify] cluster ${body.clusterId} -> static (pure HTML/CSS cluster)`);
        } else {
          const scripts = await collectScriptsForClassify(target.source);
          classification = classifyScripts(scripts);
          modeUsed = classification.mode;
          console.log(
            `[classify] ${target.source} -> ${modeUsed}${classification.reasons.length ? ` (${classification.reasons.join('; ')})` : ''}`
          );
        }
      }

      let result;
      let perfMode = 'playwright';
      const extractStart = performance.now();
      const extractLabel = `[perf] /api/extract (${modeUsed}) cluster=${body.clusterId ?? target.rootSelector}`;
      console.time(extractLabel);
      try {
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
          if (requestedMode === 'auto' && target.scanMode === 'static-fast' && !target.hasClusterInteractivity) {
            try {
              result = await extractStaticHtmlCluster({
                clusterId: Number(body.clusterId),
                slug: target.slug || undefined,
                source: target.source || undefined,
                clustersPath: body.clustersPath ? String(body.clustersPath) : undefined
              });
              perfMode = 'static-fast';
              modeUsed = 'static-fast';
            } catch (fastErr) {
              console.error(`[extract] static-fast fallback to Playwright (${fastErr.message})`);
            }
          }
          if (!result) {
            result = await runStaticExtract({
              clusterId: Number(body.clusterId),
              slug: target.slug || undefined,
              source: target.source || undefined,
              clustersPath: body.clustersPath ? String(body.clustersPath) : undefined
            });
            perfMode = 'playwright';
          }
        }
      } catch (err) {
        const detail = err.message || 'Unknown extraction error';
        console.error(`[extract error] (${modeUsed}): ${detail}`);
        sendJson(res, 500, {
          error: `[extract] ${detail}`,
          step: 'extract',
          stderr: err.stderr ? String(err.stderr).trim() : ''
        });
        return;
      } finally {
        console.timeEnd(extractLabel);
      }

      const extractMs = result.extractMs ?? Math.round(performance.now() - extractStart);
      console.log(`[perf] mode=${perfMode} fetch/nav=${result.navMs ?? result.fetchMs ?? 0}ms walk=0ms cluster=0ms extract=${extractMs}ms`);
      const slug = result.manifest.slug;
      const manifestWithCacheKey = { ...result.manifest, cacheKey };
      const savedManifestPath = path.join(VAULT_DIR, slug, 'manifest.json');
      const savedBundlePath = path.join(VAULT_DIR, slug, 'dist', 'widget.bundle.js');
      try {
        await writeFile(savedManifestPath, JSON.stringify(manifestWithCacheKey, null, 2), 'utf8');
        extractCache.set(cacheKey, {
          slug,
          manifestPath: savedManifestPath,
          bundlePath: savedBundlePath,
          cachedAt: new Date().toISOString()
        });
      } catch (err) {
        console.error(`[extract cache] Failed to persist cacheKey for ${slug}: ${err.message}`);
      }
      const hasTrace = modeUsed === 'behavioral' || Boolean(manifestWithCacheKey.files?.trace);
      sendJson(res, 200, {
        manifest: manifestWithCacheKey,
        paths: buildVaultPaths(slug, hasTrace, manifestWithCacheKey),
        modeUsed,
        cached: false,
        extractMs,
        classification
      });
      return;
    }

    if (pathname.startsWith('/api/vault/')) {
      if (method !== 'DELETE') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const rawSlug = pathname.slice('/api/vault/'.length);
      let slug;
      try {
        slug = decodeURIComponent(rawSlug).trim();
      } catch {
        sendJson(res, 400, { error: 'Invalid vault slug' });
        return;
      }
      if (!slug || slug.includes('/') || slug.includes('\\') || !/^[a-z0-9][a-z0-9-]*$/i.test(slug)) {
        sendJson(res, 400, { error: `Invalid vault slug "${slug}"` });
        return;
      }
      const targetDir = path.resolve(VAULT_DIR, slug);
      if (!targetDir.startsWith(VAULT_DIR + path.sep)) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      try {
        await stat(targetDir);
      } catch {
        sendJson(res, 404, { error: `Vault item "${slug}" not found` });
        return;
      }
      await rm(targetDir, { recursive: true, force: true });
      evictExtractCacheBySlug(slug);
      sendJson(res, 200, { deleted: slug });
      return;
    }

    if (pathname === '/api/diff') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = await readJsonBody(req, 5 * 1024 * 1024);
      const target = validateReconcileTarget(body.target);
      if (target === false) {
        sendJson(res, 400, { error: 'Invalid target path. Use an http(s):// URL or a safe relative path inside the project.' });
        return;
      }
      const diff = computeDiff({
        base: body.base || {},
        edited: body.edited || {},
        shadowLinks: Array.isArray(body.shadowLinks) ? body.shadowLinks : [],
        confidenceMap: body.confidenceMap || {}
      });
      const conflict = await checkConflicts({
        target,
        base: body.base || {},
        rootDir: ROOT
      });
      sendJson(res, 200, {
        diff,
        conflict,
        confidenceWarnings: diff.confidenceWarnings,
        affectedShadowLinks: diff.affectedShadowLinks
      });
      return;
    }

    if (pathname === '/api/reconcile') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = await readJsonBody(req, 5 * 1024 * 1024);
      const target = validateReconcileTarget(body.target);
      if (target === false) {
        sendJson(res, 400, { error: 'Invalid target path. Use an http(s):// URL or a safe relative path inside the project.' });
        return;
      }
      const result = await applyOrExport({
        target,
        clusterId: body.clusterId ?? 'component',
        base: body.base || {},
        edited: body.edited || {},
        forceOverwrite: Boolean(body.forceOverwrite),
        exportOnly: Boolean(body.exportOnly),
        shadowLinks: Array.isArray(body.shadowLinks) ? body.shadowLinks : [],
        confidenceMap: body.confidenceMap || {},
        rootDir: ROOT
      });
      const statusCode = result.status === 'conflict' ? 409 : 200;
      sendJson(res, statusCode, result);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: `API endpoint not found: ${method} ${pathname}` });
      return;
    }

    if (pathname.startsWith('/vault/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end('Method not allowed');
        return;
      }
      await serveStaticFile(req, res, pathname, true);
      return;
    }

    if (pathname.startsWith('/output/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end('Method not allowed');
        return;
      }
      await serveStaticFile(req, res, pathname, false);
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
  console.log(`Stratum server listening at http://localhost:${PORT}`);
  console.log(`  Viewer:  http://localhost:${PORT}/src/viewer/`);
  console.log(`  Scan:    POST http://localhost:${PORT}/api/scan`);
  console.log(`  Vault:   http://localhost:${PORT}/api/vault`);
  console.log(`  Extract:   GET http://localhost:${PORT}/api/extract?clusterId=C2`);
  console.log(`             POST http://localhost:${PORT}/api/extract`);
  console.log(`  Diff:      POST http://localhost:${PORT}/api/diff`);
  console.log(`  Reconcile: POST http://localhost:${PORT}/api/reconcile`);
});

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`[server] Received ${signal}; closing shared browser pool and HTTP server...`);
  try {
    await closeBrowser();
  } catch (err) {
    console.error(`[server] Error closing browser pool: ${err.message}`);
  }
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
