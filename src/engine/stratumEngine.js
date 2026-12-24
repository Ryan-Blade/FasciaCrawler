import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseClusterId, verticalSplit } from '../extractor/verticalSplit.js';
import { listWindows, scanWindowsApp } from '../scanner/winAppScanner.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');
const OUTPUT_DIR = path.join(ROOT, 'output');
const TOPOLOGY_PATH = path.join(OUTPUT_DIR, 'topology.json');
const CLUSTERS_PATH = path.join(OUTPUT_DIR, 'clusters.json');
const BUNDLE_PATH = path.join(OUTPUT_DIR, 'source-bundle.json');
const SCAN_TIMEOUT_MS = 90000;

function buildChildEnv() {
  const existing = process.env.NODE_OPTIONS || '';
  const hasFlag = existing.includes('--dns-result-order=');
  const nodeOptions = hasFlag
    ? existing
    : `${existing} --dns-result-order=ipv4first`.trim();
  return { ...process.env, NODE_OPTIONS: nodeOptions };
}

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
  maxNodes
} = {}) {
  const inferredKind =
    kind ||
    (Number(pid) > 0 || (title && !target)
      ? 'desktop'
      : target && !/^https?:\/\//i.test(String(target).trim())
        ? 'local'
        : 'web');

  const execOpts = {
    cwd: ROOT,
    timeout: SCAN_TIMEOUT_MS,
    maxBuffer: 15 * 1024 * 1024,
    env: buildChildEnv()
  };

  let resolvedTarget = '';
  let scanLog = '';

  if (inferredKind === 'desktop') {
    const numPid = Number(pid) || 0;
    const cleanTitle = String(title || target || '').trim();
    if (numPid <= 0 && !cleanTitle) {
      throw new Error('Desktop scan requires a valid pid or window title.');
    }
    const topo = await scanWindowsApp({
      pid: numPid,
      title: numPid > 0 ? '' : cleanTitle,
      maxNodes: maxNodes || 2500,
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
    const scanArgs = ['src/scanner/domScanner.js', validated, TOPOLOGY_PATH];
    if (Number.isInteger(Number(maxNodes)) && Number(maxNodes) > 0) {
      scanArgs.push(`--max-nodes=${Number(maxNodes)}`);
    }
    const scanRes = await execFileAsync(process.execPath, scanArgs, execOpts);
    scanLog = [scanRes.stderr, scanRes.stdout].filter(Boolean).join('\n').trim();
  }

  const clusterRes = await execFileAsync(
    process.execPath,
    ['src/graph/cluster.js', TOPOLOGY_PATH],
    execOpts
  );
  const validateRes = await execFileAsync(
    process.execPath,
    ['src/utils/validateSchema.js', '--clustered'],
    execOpts
  );

  const clusters = JSON.parse(await readFile(CLUSTERS_PATH, 'utf8'));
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

  const logs = {
    scan: scanLog,
    cluster: [clusterRes.stderr, clusterRes.stdout].filter(Boolean).join('\n').trim(),
    validate: [validateRes.stderr, validateRes.stdout].filter(Boolean).join('\n').trim()
  };

  return {
    ok: true,
    kind: inferredKind,
    target: resolvedTarget,
    meta: clusters.meta,
    clustersSummary: clusters.clusters || [],
    graphPath: path.relative(ROOT, CLUSTERS_PATH).replace(/\\/g, '/'),
    clusters,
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
