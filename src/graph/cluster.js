import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import louvain from 'graphology-communities-louvain';
import { buildGraph, DEFAULT_MIN_EDGE_WEIGHT, formatNodeLabel } from './buildGraph.js';

const DEFAULT_INPUT = 'output/topology.json';
const OUTPUT_PATH = 'output/clusters.json';

const CLUSTER_COLORS = [
  '#38bdf8',
  '#a78bfa',
  '#34d399',
  '#fbbf24',
  '#f87171',
  '#fb923c',
  '#22d3ee',
  '#e879f9',
  '#4ade80',
  '#facc15',
  '#60a5fa',
  '#f472b6'
];

function round4(n) {
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

function parseArgs(argv) {
  let inputPath = DEFAULT_INPUT;
  let resolution = 1;
  let minEdgeWeight = DEFAULT_MIN_EDGE_WEIGHT;

  for (const arg of argv) {
    if (arg.startsWith('--resolution=')) {
      const parsed = Number(arg.split('=')[1]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --resolution value: ${arg}`);
      }
      resolution = parsed;
    } else if (arg.startsWith('--min-weight=')) {
      const parsed = Number(arg.split('=')[1]);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        throw new Error(`Invalid --min-weight value: ${arg}`);
      }
      minEdgeWeight = parsed;
    } else if (!arg.startsWith('--')) {
      inputPath = arg;
    }
  }

  return { inputPath, resolution, minEdgeWeight };
}

function summarizeClusterRoots(members, nodeMap) {
  const memberIds = new Set(members.map((m) => m.id));
  const sizeCache = new Map();
  const depthCache = new Map();

  const subtreeSize = (rootId) => {
    if (sizeCache.has(rootId)) return sizeCache.get(rootId);
    let count = 0;
    const stack = [rootId];
    const seen = new Set();
    while (stack.length > 0) {
      const id = stack.pop();
      if (seen.has(id) || !memberIds.has(id)) continue;
      seen.add(id);
      count += 1;
      const node = nodeMap.get(id);
      if (node && Array.isArray(node.childrenIds)) {
        for (let i = 0; i < node.childrenIds.length; i += 1) {
          const childId = node.childrenIds[i];
          if (memberIds.has(childId)) stack.push(childId);
        }
      }
    }
    sizeCache.set(rootId, count);
    return count;
  };

  const depth = (node) => {
    if (depthCache.has(node.id)) return depthCache.get(node.id);
    let d = 0;
    let cursor = node;
    const visited = new Set();
    while (cursor && cursor.parentId && nodeMap.has(cursor.parentId) && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      d += 1;
      cursor = nodeMap.get(cursor.parentId);
    }
    depthCache.set(node.id, d);
    return d;
  };

  const roots = members.filter((m) => !m.parentId || !memberIds.has(m.parentId));
  roots.sort((a, b) => subtreeSize(b.id) - subtreeSize(a.id) || depth(a) - depth(b));
  return roots.map((r) => formatNodeLabel(r));
}

function compactNodeForOutput(node, clusterId, isLarge) {
  const out = {
    id: node.id,
    role: node.role,
    label: node.label,
    path: node.path,
    parentId: node.parentId,
    childrenIds: Array.isArray(node.childrenIds) ? node.childrenIds : [],
    bounds: node.bounds,
    isVisible: node.isVisible,
    signals: {
      tokens: Array.isArray(node.signals?.tokens) ? node.signals.tokens : [],
      events: Array.isArray(node.signals?.events) ? node.signals.events : [],
      stateKeys: Array.isArray(node.signals?.stateKeys) ? node.signals.stateKeys : []
    },
    clusterId
  };

  if (typeof node.text === 'string' && node.text.length > 0) {
    out.text = isLarge && node.text.length > 120 ? `${node.text.slice(0, 117)}...` : node.text;
  }

  if (Number.isInteger(node.repeatCount) && node.repeatCount > 1) {
    out.repeatCount = node.repeatCount;
  }

  if (node.platformRaw && typeof node.platformRaw === 'object') {
    const raw = {};
    if (node.platformRaw.tag) raw.tag = node.platformRaw.tag;
    if (node.platformRaw.attributes && typeof node.platformRaw.attributes === 'object') {
      const attrs = {};
      for (const [k, v] of Object.entries(node.platformRaw.attributes)) {
        if (v === '' || v === null || v === undefined) continue;
        attrs[k] = isLarge && typeof v === 'string' && v.length > 140 ? `${v.slice(0, 137)}...` : v;
      }
      if (Object.keys(attrs).length > 0) raw.attributes = attrs;
    }
    if (node.platformRaw.computedStyle && typeof node.platformRaw.computedStyle === 'object') {
      const style = {};
      for (const [k, v] of Object.entries(node.platformRaw.computedStyle)) {
        if (v !== '' && v !== null && v !== undefined) style[k] = v;
      }
      if (Object.keys(style).length > 0) raw.computedStyle = style;
    }
    if (Object.keys(raw).length > 0) out.platformRaw = raw;
  }

  return out;
}

function computeCommunityModularity(edges, communities, resolution) {
  const intraWeight = new Map();
  const degreeWeight = new Map();
  let totalWeight = 0;

  for (const edge of edges) {
    const w = Number.isFinite(edge.weight) ? edge.weight : 0;
    totalWeight += w;
    const cSrc = communities[edge.source];
    const cDst = communities[edge.target];
    degreeWeight.set(cSrc, (degreeWeight.get(cSrc) || 0) + w);
    degreeWeight.set(cDst, (degreeWeight.get(cDst) || 0) + w);
    if (cSrc === cDst) {
      intraWeight.set(cSrc, (intraWeight.get(cSrc) || 0) + w);
    }
  }

  const perCluster = new Map();
  if (totalWeight <= 0) return perCluster;

  const twoM = 2 * totalWeight;
  for (const [communityId, dC] of degreeWeight.entries()) {
    const lC = intraWeight.get(communityId) || 0;
    const qC = lC / totalWeight - resolution * Math.pow(dC / twoM, 2);
    perCluster.set(communityId, round4(qC));
  }
  return perCluster;
}

/**
 * Callable in-process clustering API. Reads v2 topology JSON, runs O(n) buildGraph
 * + Louvain clustering, writes output/clusters.json (compact when > 1,000 nodes).
 */
export async function runCluster(opts = {}) {
  const t0 = performance.now();
  const rawInput = opts.inputPath || DEFAULT_INPUT;
  const rawOutput = opts.outputPath || OUTPUT_PATH;
  const resolution =
    Number.isFinite(Number(opts.resolution)) && Number(opts.resolution) > 0
      ? Number(opts.resolution)
      : 1;
  const minEdgeWeight =
    opts.minEdgeWeight !== undefined && Number.isFinite(Number(opts.minEdgeWeight)) && Number(opts.minEdgeWeight) >= 0
      ? Number(opts.minEdgeWeight)
      : DEFAULT_MIN_EDGE_WEIGHT;
  const inputPath = path.resolve(process.cwd(), rawInput);
  const outputPath = path.resolve(process.cwd(), rawOutput);

  const raw = await readFile(inputPath, 'utf8');
  const topology = JSON.parse(raw);

  const { graph, nodes, excludedRootNodes, edges, stats } = buildGraph(topology, { minEdgeWeight });

  const details = louvain.detailed(graph, {
    getEdgeWeight: 'weight',
    resolution
  });

  const clusteredNodeMap = new Map(nodes.map((n) => [n.id, n]));
  const perClusterModularity = computeCommunityModularity(
    edges,
    details.communities,
    details.resolution
  );

  // Post-Louvain cleanup: merge singleton/tiny clusters (size <= 2 && modularity === 0)
  // into their nearest DOM parent cluster or nearest connected neighbor cluster.
  let mergedTinyClusters = 0;
  const countByComm = new Map();
  for (const node of nodes) {
    const cid = details.communities[node.id] ?? 0;
    countByComm.set(cid, (countByComm.get(cid) || 0) + 1);
  }
  const adjByNode = new Map();
  for (const e of edges) {
    if (!adjByNode.has(e.source)) adjByNode.set(e.source, []);
    if (!adjByNode.has(e.target)) adjByNode.set(e.target, []);
    adjByNode.get(e.source).push({ id: e.target, w: e.weight || 0 });
    adjByNode.get(e.target).push({ id: e.source, w: e.weight || 0 });
  }
  const isTinyZero = (cid) => (countByComm.get(cid) || 0) <= 2 && (perClusterModularity.get(cid) ?? 0) === 0;
  const tinyCids = [...countByComm.keys()].filter(isTinyZero);
  if (tinyCids.length > 0 && countByComm.size > 1) {
    const largestNonTiny = [...countByComm.entries()]
      .filter(([cid]) => !isTinyZero(cid))
      .sort((a, b) => b[1] - a[1])[0]?.[0];

    for (const tinyCid of tinyCids) {
      const members = nodes.filter((n) => (details.communities[n.id] ?? 0) === tinyCid);
      if (members.length === 0) continue;

      let targetCid = null;
      // 1. Walk up DOM parentId to find nearest parent in a different (ideally non-tiny) cluster
      for (const m of members) {
        let cursor = m.parentId ? clusteredNodeMap.get(m.parentId) : null;
        const visited = new Set([m.id]);
        while (cursor && !visited.has(cursor.id)) {
          visited.add(cursor.id);
          const pCid = details.communities[cursor.id];
          if (pCid !== undefined && pCid !== tinyCid) {
            targetCid = pCid;
            if (!isTinyZero(pCid)) break;
          }
          cursor = cursor.parentId ? clusteredNodeMap.get(cursor.parentId) : null;
        }
        if (targetCid !== null && !isTinyZero(targetCid)) break;
      }

      // 2. Fallback: nearest connected neighbor cluster across edges (highest total weight)
      if (targetCid === null) {
        const weightByCid = new Map();
        for (const m of members) {
          for (const nb of adjByNode.get(m.id) || []) {
            const nCid = details.communities[nb.id];
            if (nCid !== undefined && nCid !== tinyCid) {
              weightByCid.set(nCid, (weightByCid.get(nCid) || 0) + nb.w);
            }
          }
        }
        const ranked = [...weightByCid.entries()].sort((a, b) => b[1] - a[1]);
        if (ranked.length > 0) targetCid = ranked[0][0];
      }

      // 3. Fallback: largest surviving cluster (avoids orphaned 1-node confetti)
      if (targetCid === null && largestNonTiny !== undefined && largestNonTiny !== tinyCid) {
        targetCid = largestNonTiny;
      }

      if (targetCid !== null && targetCid !== tinyCid) {
        for (const m of members) {
          details.communities[m.id] = targetCid;
        }
        countByComm.set(targetCid, (countByComm.get(targetCid) || 0) + members.length);
        countByComm.delete(tinyCid);
        mergedTinyClusters += 1;
      }
    }
  }

  const finalPerClusterModularity =
    mergedTinyClusters > 0
      ? computeCommunityModularity(edges, details.communities, details.resolution)
      : perClusterModularity;

  const communityBuckets = new Map();
  const clusterIdByNodeId = new Map();

  for (const node of nodes) {
    const clusterId = Number.isInteger(details.communities[node.id])
      ? details.communities[node.id]
      : 0;
    clusterIdByNodeId.set(node.id, clusterId);
    if (!communityBuckets.has(clusterId)) communityBuckets.set(clusterId, []);
    communityBuckets.get(clusterId).push(node);
  }

  for (const rootNode of excludedRootNodes) {
    clusterIdByNodeId.set(rootNode.id, -1);
  }

  // Strip verbose empty fields; compact JSON when nodes.length > 1000
  const rawNodes = Array.isArray(topology.nodes) ? topology.nodes : [];
  const isLargeOutput = rawNodes.length > 1000;
  const outputNodes = rawNodes.map((node) =>
    compactNodeForOutput(node, clusterIdByNodeId.get(node.id) ?? -1, isLargeOutput)
  );

  const clusters = [...communityBuckets.entries()]
    .map(([communityId, members]) => {
      const sortedMembers = [...members].sort((a, b) =>
        a.id.localeCompare(b.id, undefined, { numeric: true })
      );
      const roots = summarizeClusterRoots(sortedMembers, clusteredNodeMap);
      const name = roots[0] || `cluster-${communityId}`;
      const color = CLUSTER_COLORS[Math.abs(communityId) % CLUSTER_COLORS.length];
      return {
        id: communityId,
        name,
        color,
        nodeCount: sortedMembers.length,
        modularity: finalPerClusterModularity.get(communityId) ?? 0
      };
    })
    .sort((a, b) => b.nodeCount - a.nodeCount || a.id - b.id);

  let crossClusterEdges = 0;
  const clusteredEdges = edges.map((edge) => {
    const sourceClusterId = clusterIdByNodeId.get(edge.source) ?? -1;
    const targetClusterId = clusterIdByNodeId.get(edge.target) ?? -1;
    const crossCluster = sourceClusterId !== targetClusterId;
    if (crossCluster) crossClusterEdges += 1;
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: edge.type,
      weight: edge.weight,
      confidence: edge.confidence,
      evidence:
        isLargeOutput && Array.isArray(edge.evidence) && edge.evidence.length > 2
          ? edge.evidence.slice(0, 2)
          : edge.evidence,
      sourceClusterId,
      targetClusterId,
      crossCluster
    };
  });

  const modularity = round4(details.modularity);

  const output = {
    meta: {
      ...(topology.meta || {}),
      clusteredAt: new Date().toISOString(),
      effectiveWeights: stats.effectiveWeights,
      modularity,
      prunedPercent: stats.prunedPercent,
      communityCount: clusters.length,
      mergedTinyClusters,
      resolution: details.resolution,
      moves: details.moves,
      nodeCount: outputNodes.length,
      rawNodeCount: topology.meta?.rawNodeCount ?? topology.meta?.totalRawNodes ?? outputNodes.length,
      keptNodeCount: topology.meta?.keptNodeCount ?? outputNodes.length,
      clusteredNodeCount: nodes.length,
      excludedRootCount: excludedRootNodes.length,
      edgeCount: clusteredEdges.length,
      intraClusterEdges: clusteredEdges.length - crossClusterEdges,
      crossClusterEdges,
      preFilter: {
        totalPossiblePairs: stats.totalPossiblePairs,
        candidatePairs: stats.candidatePairs,
        prunedPercent: stats.prunedPercent,
        maxTreeDistance: stats.maxTreeDistance,
        spatialCellSizePx: stats.spatialCellSizePx,
        spatialTopKNeighbors: stats.spatialTopKNeighbors,
        spatialMaxChecksPerNode: stats.spatialMaxChecksPerNode,
        maxTokenFrequencyAbsolute: stats.maxTokenFrequencyAbsolute,
        maxTokenFrequencyRatio: stats.maxTokenFrequencyRatio,
        maxTokenNeighborsPerNode: stats.maxTokenNeighborsPerNode,
        maxTokenCount: stats.maxTokenCount,
        maxWeakEdgesPerNode: stats.maxWeakEdgesPerNode,
        minEdgeWeight: stats.minEdgeWeight,
        filteredBelowMinWeight: stats.filteredBelowMinWeight,
        cappedWeakEdges: stats.cappedWeakEdges,
        ignoredTokens: stats.ignoredTokens.slice(0, 100)
      },
      edgeCountsByType: stats.edgeCountsByType
    },
    nodes: outputNodes,
    edges: clusteredEdges,
    clusters
  };

  await mkdir(path.dirname(outputPath), { recursive: true });
  const serialized = isLargeOutput ? JSON.stringify(output) : JSON.stringify(output, null, 2);
  await writeFile(outputPath, serialized, 'utf8');

  const elapsedMs = Math.round(performance.now() - t0);
  const rssMB = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const ew = stats.effectiveWeights;
  console.error(`[cluster] nodes=${outputNodes.length} edges=${clusteredEdges.length} modularity=${modularity} time=${elapsedMs}ms`);
  console.error(`Clustered ${path.relative(process.cwd(), inputPath) || inputPath} -> ${path.relative(process.cwd(), outputPath)} (${isLargeOutput ? 'compact' : 'pretty'} JSON, ${elapsedMs}ms, ${rssMB} MB RSS)`);
  console.error(
    `Effective weights: w1=${ew.w1}, w2=${ew.w2}, w3=${ew.w3}, w4=${ew.w4}, w5=${ew.w5}`
  );
  console.error(
    `Pre-filter: ${stats.candidatePairs}/${stats.totalPossiblePairs} pairs (${stats.prunedPercent}% pruned) | Dropped (<${stats.minEdgeWeight}): ${stats.filteredBelowMinWeight} | Capped weak edges: ${stats.cappedWeakEdges} | Ignored common tokens (>${stats.maxTokenCount}): ${stats.ignoredTokens.length} | Edges: ${stats.edgeCount}`
  );
  if (stats.ignoredTokens.length > 0) {
    const preview = stats.ignoredTokens.slice(0, 20).join(', ');
    const more = stats.ignoredTokens.length > 20 ? ` (+${stats.ignoredTokens.length - 20} more)` : '';
    console.error(`Ignored tokens: ${preview}${more}`);
  }
  console.error(
    `Edge types: hierarchy=${stats.edgeCountsByType.hierarchy}, tokenShare=${stats.edgeCountsByType.tokenShare}, eventBinding=${stats.edgeCountsByType.eventBinding}, dataBinding=${stats.edgeCountsByType.dataBinding}, spatialNear=${stats.edgeCountsByType.spatialNear}`
  );
  console.error(
    `Louvain modularity: ${modularity} | Communities: ${clusters.length} (merged ${mergedTinyClusters} tiny/singleton) | Intra-cluster edges: ${output.meta.intraClusterEdges} | Cross-cluster edges: ${crossClusterEdges}`
  );
  console.error('');

  for (const cluster of clusters) {
    console.error(
      `Cluster ${cluster.id} "${cluster.name}" (${cluster.nodeCount} nodes, color=${cluster.color}, modularity=${cluster.modularity})`
    );
  }

  return { output, outputPath, clusterMs: elapsedMs };
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const parsed = parseArgs(process.argv.slice(2));
  runCluster(parsed).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
