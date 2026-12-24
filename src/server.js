import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { extractCluster } from './extractor/staticExtractor.js';
import { classifyScripts } from './extractor/classify.js';
import { probeFeature } from './extractor/behavioralProbe.js';
import { replicateFromTrace } from './extractor/behavioralReplicator.js';
import { parseClusterId, verticalSplit } from './extractor/verticalSplit.js';
import { applyOrExport, checkConflicts, computeDiff } from './merge/reconcile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const VAULT_DIR = path.join(ROOT, 'vault');
const PORT = Number(process.env.PORT || 3234);
const execFileAsync = promisify(execFile);
const VALID_EXTRACT_MODES = new Set(['auto', 'static', 'behavioral']);
const SCAN_TIMEOUT_MS = 90000;
const CHROMIUM_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
let isScanning = false;

function buildChildEnv() {
  const existing = process.env.NODE_OPTIONS || '';
  const hasFlag = existing.includes('--dns-result-order=');
  const nodeOptions = hasFlag
    ? existing
    : `${existing} --dns-result-order=ipv4first`.trim();
  return { ...process.env, NODE_OPTIONS: nodeOptions };
}

function validateScanTarget(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
      return null;
    } catch {
      return null;
    }
  }

  // Allow safe local relative paths inside project root (normalize Windows backslashes)
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized.includes('..') && /\.(html?|xhtml)$/i.test(normalized)) {
    const resolved = path.resolve(ROOT, normalized);
    if (resolved.startsWith(ROOT + path.sep)) {
      return normalized;
    }
  }

  return null;
}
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

async function resolveExtractionTarget({ clusterId, slug, source, rootSelector, clustersPath = 'output/clusters.json' }) {
  let resolvedSource = source ? String(source).trim() : null;
  let resolvedRootSelector = rootSelector ? String(rootSelector).trim() : null;
  let resolvedSlug = slug ? slugify(slug) : null;
  let cluster = null;
  let hasClusterInteractivity = true; // default true for direct source+rootSelector calls

  const validClusterId =
    clusterId !== undefined && clusterId !== null && clusterId !== '' && Number.isFinite(Number(clusterId));

  if (validClusterId) {
    const numericId = Number(clusterId);
    const absClusters = path.resolve(ROOT, clustersPath);
    const clustersData = JSON.parse(await readFile(absClusters, 'utf8'));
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

    const memberIds = new Set(cluster.nodeIds || []);
    const clusterNodes = (clustersData.nodes || []).filter((n) => memberIds.has(n.id));
    const rootNodes = clusterNodes.filter((n) => !n.parent || !memberIds.has(n.parent));

    if (!resolvedRootSelector) {
      const primary = rootNodes[0] || clusterNodes[0];
      resolvedRootSelector = primary?.domPath || (primary?.attributes?.id ? `#${primary.attributes.id}` : cluster.roots?.[0] || null);
    }

    if (!resolvedSlug) {
      const sitePrefix = deriveSitePrefix(resolvedSource);
      const rawRoot = cluster.roots?.[0] || `cluster-${cluster.id}`;
      const shortRoot = rawRoot.split('.')[0].replace(/^#/, '');
      resolvedSlug = slugify([sitePrefix, `c${cluster.id}`, shortRoot].filter(Boolean).join('-'));
    }

    // Check whether this cluster actually has JS bindings or interactive controls attached
    const hasStaticJsBindings =
      clusterNodes.some((n) => Array.isArray(n.eventListeners) && n.eventListeners.length > 0) ||
      (clustersData.edges || []).some(
        (e) =>
          (e.type === 'eventBinding' || e.type === 'dataBinding') &&
          (memberIds.has(e.source) || memberIds.has(e.target))
      );

    const hasInteractiveControl = clusterNodes.some((n) => {
      const tag = (n.type || '').toLowerCase();
      const role = (n.attributes?.role || '').toLowerCase();
      const inputType = (n.attributes?.type || '').toLowerCase();
      if (role === 'switch' || role === 'tab') return true;
      if (tag === 'select') return true;
      if (tag === 'input' && inputType !== 'hidden') return true;
      if (tag === 'button' && inputType !== 'submit') return true;
      return false;
    });

    hasClusterInteractivity = hasStaticJsBindings || hasInteractiveControl;
  } else if (!resolvedSlug && resolvedRootSelector) {
    resolvedSlug = slugify(resolvedRootSelector);
  }

  return {
    cluster,
    source: resolvedSource,
    rootSelector: resolvedRootSelector,
    slug: resolvedSlug,
    hasClusterInteractivity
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

  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.route('**/*', (route) => {
      const rType = route.request().resourceType();
      const url = route.request().url();
      if (rType === 'media' || rType === 'websocket' || SKIP_SCRIPT_URL_RE.test(url)) {
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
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
  } finally {
    if (browser) await browser.close().catch(() => {});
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

function validateReconcileTarget(rawTarget) {
  if (rawTarget === undefined || rawTarget === null || rawTarget === '') return null;
  if (typeof rawTarget !== 'string') return false;
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;
  if (isHttpUrl(trimmed)) return trimmed;

  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.includes('..') || path.isAbsolute(trimmed)) {
    return false;
  }
  const resolved = path.resolve(ROOT, normalized);
  if (!resolved.startsWith(ROOT + path.sep)) {
    return false;
  }
  return normalized;
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const { pathname } = reqUrl;
  const method = req.method || 'GET';

  try {
    if (pathname === '/api/scan') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = await readJsonBody(req);
      const target = validateScanTarget(body.target);
      if (!target) {
        sendJson(res, 400, {
          error: 'Invalid target. Enter an http:// or https:// URL, or a relative fixtures/... path.'
        });
        return;
      }
      if (isScanning) {
        sendJson(res, 409, {
          error: 'A scan is already in progress. Please wait for it to finish.'
        });
        return;
      }

      isScanning = true;
      let currentStep = 'scan';
      try {
        const execOpts = {
          cwd: ROOT,
          timeout: SCAN_TIMEOUT_MS,
          maxBuffer: 10 * 1024 * 1024,
          env: buildChildEnv()
        };

        const scanRes = await execFileAsync(
          process.execPath,
          ['src/scanner/domScanner.js', target],
          execOpts
        );

        currentStep = 'cluster';
        const clusterRes = await execFileAsync(
          process.execPath,
          ['src/graph/cluster.js'],
          execOpts
        );

        currentStep = 'validate';
        const validateRes = await execFileAsync(
          process.execPath,
          ['src/utils/validateSchema.js', '--clustered'],
          execOpts
        );

        const clustersFile = path.join(ROOT, 'output', 'clusters.json');
        const clusters = JSON.parse(await readFile(clustersFile, 'utf8'));
        clusters.meta = {
          ...(clusters.meta || {}),
          source: target,
          sourceUrl: target
        };
        await writeFile(clustersFile, JSON.stringify(clusters, null, 2), 'utf8');

        const logs = {
          scan: [scanRes.stdout, scanRes.stderr].filter(Boolean).join('\n').trim(),
          cluster: [clusterRes.stdout, clusterRes.stderr].filter(Boolean).join('\n').trim(),
          validate: [validateRes.stdout, validateRes.stderr].filter(Boolean).join('\n').trim()
        };

        sendJson(res, 200, { ok: true, target, clusters, logs });
      } catch (err) {
        const stderr = (err.stderr || '').toString().trim();
        const detail = stderr || err.message || 'Unknown error';
        console.error(`[${currentStep} error] ${target}: ${detail}`);
        sendJson(res, 500, {
          error: `[${currentStep}] ${detail}`,
          step: currentStep,
          stderr
        });
      } finally {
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
          const result = await verticalSplit({
            clusterId: numericId,
            clustersPath: path.join(ROOT, 'output', 'clusters.json'),
            bundlePath: path.join(ROOT, 'output', 'source-bundle.json')
          });
          sendJson(res, 200, result);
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
          result = await extractCluster({
            clusterId: Number(body.clusterId),
            slug: target.slug || undefined,
            source: target.source || undefined,
            clustersPath: body.clustersPath ? String(body.clustersPath) : undefined
          });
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
  console.log(`Stratum server listening at http://localhost:${PORT}`);
  console.log(`  Viewer:  http://localhost:${PORT}/src/viewer/`);
  console.log(`  Scan:    POST http://localhost:${PORT}/api/scan`);
  console.log(`  Vault:   http://localhost:${PORT}/api/vault`);
  console.log(`  Extract:   GET http://localhost:${PORT}/api/extract?clusterId=C2`);
  console.log(`             POST http://localhost:${PORT}/api/extract`);
  console.log(`  Diff:      POST http://localhost:${PORT}/api/diff`);
  console.log(`  Reconcile: POST http://localhost:${PORT}/api/reconcile`);
});
