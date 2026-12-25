import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClusterId, verticalSplit } from '../extractor/verticalSplit.js';
import { runCluster } from '../graph/cluster.js';
import { runScan } from '../scanner/domScanner.js';
import { assessStaticSsrHtml, fetchRawHtml, scanStaticHtml } from '../scanner/staticHtmlScanner.js';
import { listWindows, scanWindowsApp } from '../scanner/winAppScanner.js';
import { validateTopology } from '../utils/validateSchema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');
const OUTPUT_DIR = path.join(ROOT, 'output');
const TOPOLOGY_PATH = path.join(OUTPUT_DIR, 'topology.json');
const CLUSTERS_PATH = path.join(OUTPUT_DIR, 'clusters.json');
const BUNDLE_PATH = path.join(OUTPUT_DIR, 'source-bundle.json');

function validateLocalRelativePath(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;
  if (path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed)) return null;
  const segments = trimmed.split(/[/\\]+/).filter((seg) => seg && seg !== '.');
  if (segments.length === 0 || segments.some((seg) => seg === '..')) return null;
  const normalized = segments.join('/');
  if (!/\.(html?|xhtml)$/i.test(normalized)) return null;
  const resolved = path.resolve(ROOT, path.join(...segments));
  if (!resolved.startsWith(ROOT + path.sep)) return null;
  return normalized;
}

function validateWebUrl(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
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

export async function listDesktopApps() {
  return listWindows();
}

export async function scanAndCluster({
  kind,
  target,
  pid,
  title,
  maxNodes,
  rootSelector,
  mode = 'auto'
} = {}) {
  const inferredKind =
    kind ||
    (Number(pid) > 0 || (title && !target)
      ? 'desktop'
      : target && !/^https?:\/\//i.test(String(target).trim())
        ? 'local'
        : 'web');

  let resolvedTarget = '';
  let scanLog = '';

  let scanModeUsed = inferredKind === 'desktop' ? 'desktop' : 'playwright';
  let fetchMs = 0;
  let walkMs = 0;

  const scanStart = performance.now();
  if (inferredKind === 'desktop') {
    const numPid = Number(pid) || 0;
    const cleanTitle = String(title || target || '').trim();
    if (numPid <= 0 && !cleanTitle) {
      throw new Error('Desktop scan requires a valid pid or window title.');
    }
    const topo = await scanWindowsApp({
      pid: numPid,
      title: numPid > 0 ? '' : cleanTitle,
      maxNodes: maxNodes || 800,
      outputPath: TOPOLOGY_PATH
    });
    resolvedTarget = topo.meta.source;
    scanLog = `Scanned desktop app ${resolvedTarget} (${topo.nodes.length} nodes, ${topo.edges.length} hierarchy edges)`;
  } else {
    const validated =
      inferredKind === 'local'
        ? validateLocalRelativePath(target)
        : validateWebUrl(target) || validateLocalRelativePath(target);
    if (!validated) {
      throw new Error(
        'Invalid target. Provide an http:// or https:// URL, or a relative HTML path inside the project (e.g. fixtures/sample.html).'
      );
    }
    resolvedTarget = validated;
    const cleanMaxNodes = Number.isInteger(Number(maxNodes)) && Number(maxNodes) > 0 ? Number(maxNodes) : null;
    const cleanRootSel = typeof rootSelector === 'string' && rootSelector.trim() ? rootSelector.trim() : null;
    let scanOut = null;

    // Zero-Browser Static Fast Path in Auto mode: fetch raw HTML directly in Node first
    if (String(mode || 'auto').toLowerCase() !== 'behavioral') {
      try {
        const fetched = await fetchRawHtml(validated);
        if (fetched.ok) {
          const check = assessStaticSsrHtml(fetched.html);
          if (check.isStatic) {
            scanOut = await scanStaticHtml(validated, {
              prefetchedHtml: fetched,
              outputPath: TOPOLOGY_PATH,
              maxNodes: cleanMaxNodes,
              rootSelector: cleanRootSel
            });
            scanModeUsed = 'static-fast';
          } else {
            console.error(`[scan] Static fast path skipped (${check.reason}); falling back to Playwright pool`);
          }
        } else {
          console.error(`[scan] Raw HTML fetch failed (${fetched.reason}); falling back to Playwright pool`);
        }
      } catch (err) {
        console.error(`[scan] Static fast path error (${err.message}); falling back to Playwright pool`);
      }
    }

    if (!scanOut) {
      scanOut = await runScan(validated, {
        outputPath: TOPOLOGY_PATH,
        maxNodes: cleanMaxNodes,
        rootSelector: cleanRootSel
      });
      scanModeUsed = 'playwright';
    }

    fetchMs = scanOut.fetchMs ?? 0;
    walkMs = scanOut.walkMs ?? 0;
    scanLog = `Scanned ${resolvedTarget} [${scanModeUsed}] (${scanOut.topology.nodes.length}/${scanOut.topology.meta?.rawNodeCount ?? scanOut.topology.nodes.length} kept/raw, ${scanOut.topology.edges.length} edges) in ${scanOut.scanMs}ms`;
  }
  const scanMs = Math.round(performance.now() - scanStart);

  const clusterStart = performance.now();
  const clusterResult = await runCluster({
    inputPath: TOPOLOGY_PATH,
    outputPath: CLUSTERS_PATH
  });
  const clusterMs = Math.round(performance.now() - clusterStart);

  const validateStart = performance.now();
  const clusters = clusterResult.output;
  const schemaErrors = validateTopology(clusters, { clustered: true });
  if (schemaErrors.length > 0) {
    throw new Error(`Schema validation failed: ${schemaErrors.slice(0, 5).join('; ')}`);
  }
  const validateMs = Math.round(performance.now() - validateStart);

  clusters.meta = {
    ...(clusters.meta || {}),
    source: resolvedTarget,
    ...(inferredKind === 'desktop' ? {} : { sourceUrl: resolvedTarget })
  };

  const isLarge = Array.isArray(clusters.nodes) && clusters.nodes.length > 1000;
  await writeFile(
    CLUSTERS_PATH,
    isLarge ? JSON.stringify(clusters) : JSON.stringify(clusters, null, 2),
    'utf8'
  );

  console.error(
    `[perf] mode=${scanModeUsed} fetch/nav=${fetchMs}ms walk=${walkMs}ms cluster=${clusterMs}ms extract=0ms`
  );

  const logs = {
    scan: scanLog,
    cluster: `Clustered ${clusters.nodes.length} nodes into ${clusters.clusters.length} communities (${clusterMs}ms)`,
    validate: 'SCHEMA_OK'
  };

  return {
    ok: true,
    kind: inferredKind,
    scanMode: scanModeUsed,
    target: resolvedTarget,
    meta: clusters.meta,
    clustersSummary: clusters.clusters || [],
    graphPath: path.relative(ROOT, CLUSTERS_PATH).replace(/\\/g, '/'),
    clusters,
    scanMs,
    fetchMs,
    walkMs,
    clusterMs,
    validateMs,
    timings: { scanMode: scanModeUsed, fetchMs, walkMs, scanMs, clusterMs, validateMs },
    logs
  };
}

export async function inspectCluster(clusterId) {
  return verticalSplit({
    clusterId,
    clustersPath: CLUSTERS_PATH,
    bundlePath: BUNDLE_PATH
  });
}

export async function getBlastRadius(clusterIdOrNodeId) {
  const raw = String(clusterIdOrNodeId ?? '').trim();
  if (!raw) {
    throw new Error('Provide a clusterId (e.g. C2 or 2) or nodeId (e.g. node-12).');
  }

  const clustersData = JSON.parse(await readFile(CLUSTERS_PATH, 'utf8'));
  const nodes = Array.isArray(clustersData.nodes) ? clustersData.nodes : [];
  const edges = Array.isArray(clustersData.edges) ? clustersData.edges : [];
  const clusters = Array.isArray(clustersData.clusters) ? clustersData.clusters : [];

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const clusterMap = new Map(clusters.map((c) => [Number(c.id), c]));

  let mode = 'cluster';
  let focusNode = null;
  let focusClusterId = null;

  if (nodeMap.has(raw)) {
    mode = 'node';
    focusNode = nodeMap.get(raw);
    focusClusterId = Number.isInteger(focusNode.clusterId) ? focusNode.clusterId : -1;
  } else {
    const parsed = parseClusterId(raw);
    if (parsed === null || !clusterMap.has(parsed)) {
      const err = new Error(`Cluster or node "${raw}" not found in output/clusters.json`);
      err.code = 'NOT_FOUND';
      throw err;
    }
    focusClusterId = parsed;
  }

  const coupledMap = new Map();
  const shadowLinks = [];
  const crossClusterNeighbors = [];
  const MAX_NEIGHBOR_LINKS = 100;
  let totalCrossClusterLinks = 0;

  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i];
    const srcNode = nodeMap.get(edge.source);
    const dstNode = nodeMap.get(edge.target);
    if (!srcNode || !dstNode) continue;

    const srcCluster = Number.isInteger(srcNode.clusterId) ? srcNode.clusterId : -1;
    const dstCluster = Number.isInteger(dstNode.clusterId) ? dstNode.clusterId : -1;
    if (srcCluster === dstCluster) continue;

    let touches = false;
    let direction = 'outgoing';
    let localNode = srcNode;
    let externalNode = dstNode;

    if (mode === 'node') {
      if (edge.source === focusNode.id) {
        touches = true;
        direction = 'outgoing';
      } else if (edge.target === focusNode.id) {
        touches = true;
        direction = 'incoming';
        localNode = dstNode;
        externalNode = srcNode;
      }
    } else if (srcCluster === focusClusterId) {
      touches = true;
      direction = 'outgoing';
    } else if (dstCluster === focusClusterId) {
      touches = true;
      direction = 'incoming';
      localNode = dstNode;
      externalNode = srcNode;
    }

    if (!touches) continue;
    totalCrossClusterLinks += 1;

    const extCid = Number.isInteger(externalNode.clusterId) ? externalNode.clusterId : -1;
    if (!coupledMap.has(extCid)) {
      const meta = clusterMap.get(extCid);
      coupledMap.set(extCid, {
        clusterId: extCid,
        name: meta?.name || `cluster-${extCid}`,
        count: 0,
        byType: {
          hierarchy: 0,
          tokenShare: 0,
          eventBinding: 0,
          dataBinding: 0,
          spatialNear: 0
        }
      });
    }
    const bucket = coupledMap.get(extCid);
    bucket.count += 1;
    if (edge.type in bucket.byType) {
      bucket.byType[edge.type] += 1;
    }

    const linkEntry = {
      edgeId: edge.id,
      type: edge.type,
      direction,
      localNodeId: localNode.id,
      localLabel: localNode.label,
      externalNodeId: externalNode.id,
      externalLabel: externalNode.label,
      externalRole: externalNode.role,
      externalClusterId: extCid,
      weight: edge.weight,
      confidence: edge.confidence,
      evidence: Array.isArray(edge.evidence) ? edge.evidence : []
    };

    if (crossClusterNeighbors.length < MAX_NEIGHBOR_LINKS) {
      crossClusterNeighbors.push(linkEntry);
    }

    if (edge.type === 'eventBinding' || edge.type === 'dataBinding') {
      shadowLinks.push(linkEntry);
    }
  }

  const coupledClusters = [...coupledMap.values()].sort((a, b) => b.count - a.count);

  return {
    targetKind: clustersData.meta?.targetKind || 'web',
    mode,
    id: raw,
    clusterId: focusClusterId,
    clusterName: clusterMap.get(focusClusterId)?.name || `cluster-${focusClusterId}`,
    totalCrossClusterLinks,
    coupledClusters,
    neighbors: crossClusterNeighbors,
    neighborsTruncated: totalCrossClusterLinks > MAX_NEIGHBOR_LINKS,
    shadowLinks
  };
}
