import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import louvain from 'graphology-communities-louvain';
import { buildGraph, formatNodeLabel } from './buildGraph.js';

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

  for (const arg of argv) {
    if (arg.startsWith('--resolution=')) {
      const parsed = Number(arg.split('=')[1]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --resolution value: ${arg}`);
      }
      resolution = parsed;
    } else if (!arg.startsWith('--')) {
      inputPath = arg;
    }
  }

  return { inputPath, resolution };
}

function summarizeClusterRoots(members, nodeMap) {
  const memberIds = new Set(members.map((m) => m.id));

  const subtreeSize = (rootId) => {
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
        for (const childId of node.childrenIds) {
          if (memberIds.has(childId)) stack.push(childId);
        }
      }
    }
    return count;
  };

  const depth = (node) => {
    let d = 0;
    let cursor = node;
    while (cursor && cursor.parentId && nodeMap.has(cursor.parentId)) {
      d += 1;
      cursor = nodeMap.get(cursor.parentId);
    }
    return d;
  };

  const roots = members.filter((m) => !m.parentId || !memberIds.has(m.parentId));
  roots.sort((a, b) => subtreeSize(b.id) - subtreeSize(a.id) || depth(a) - depth(b));
  return roots.map((r) => formatNodeLabel(r));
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

async function run() {
  const { inputPath: rawInput, resolution } = parseArgs(process.argv.slice(2));
  const inputPath = path.resolve(process.cwd(), rawInput);
  const outputPath = path.resolve(process.cwd(), OUTPUT_PATH);

  const raw = await readFile(inputPath, 'utf8');
  const topology = JSON.parse(raw);

  const { graph, nodes, excludedRootNodes, edges, stats } = buildGraph(topology);

  const details = louvain.detailed(graph, {
    getEdgeWeight: 'weight',
    resolution
  });

  const clusteredNodeMap = new Map(nodes.map((n) => [n.id, n]));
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

  const perClusterModularity = computeCommunityModularity(
    edges,
    details.communities,
    details.resolution
  );

  // Preserve original topology.nodes order and fields, adding finite integer clusterId
  const outputNodes = (Array.isArray(topology.nodes) ? topology.nodes : []).map((node) => ({
    ...node,
    clusterId: clusterIdByNodeId.get(node.id) ?? -1
  }));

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
        modularity: perClusterModularity.get(communityId) ?? 0
      };
    })
    .sort((a, b) => b.nodeCount - a.nodeCount || a.id - b.id);

  const clusteredEdges = edges.map((edge) => ({
    ...edge,
    sourceClusterId: clusterIdByNodeId.get(edge.source) ?? -1,
    targetClusterId: clusterIdByNodeId.get(edge.target) ?? -1,
    crossCluster:
      (clusterIdByNodeId.get(edge.source) ?? -1) !== (clusterIdByNodeId.get(edge.target) ?? -1)
  }));

  const crossClusterEdges = clusteredEdges.filter((e) => e.crossCluster).length;
  const modularity = round4(details.modularity);

  const output = {
    meta: {
      ...(topology.meta || {}),
      clusteredAt: new Date().toISOString(),
      effectiveWeights: stats.effectiveWeights,
      modularity,
      prunedPercent: stats.prunedPercent,
      communityCount: details.count,
      resolution: details.resolution,
      moves: details.moves,
      nodeCount: outputNodes.length,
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
        spatialRadius: stats.spatialRadius,
        maxTokenFrequencyRatio: stats.maxTokenFrequencyRatio,
        maxWeakEdgesPerNode: stats.maxWeakEdgesPerNode,
        cappedWeakEdges: stats.cappedWeakEdges,
        ignoredTokens: stats.ignoredTokens
      },
      edgeCountsByType: stats.edgeCountsByType
    },
    nodes: outputNodes,
    edges: clusteredEdges,
    clusters
  };

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(output, null, 2), 'utf8');

  const ew = stats.effectiveWeights;
  console.log(`Clustered ${path.relative(process.cwd(), inputPath) || inputPath} -> ${path.relative(process.cwd(), outputPath)}`);
  console.log(
    `Effective weights: w1=${ew.w1}, w2=${ew.w2}, w3=${ew.w3}, w4=${ew.w4}, w5=${ew.w5}`
  );
  console.log(
    `Pre-filter: ${stats.candidatePairs}/${stats.totalPossiblePairs} pairs (${stats.prunedPercent}% pruned) | Capped weak edges: ${stats.cappedWeakEdges} | Ignored common tokens (>20%): ${stats.ignoredTokens.length} | Edges: ${stats.edgeCount}`
  );
  if (stats.ignoredTokens.length > 0) {
    console.log(`Ignored tokens: ${stats.ignoredTokens.join(', ')}`);
  }
  console.log(
    `Edge types: hierarchy=${stats.edgeCountsByType.hierarchy}, tokenShare=${stats.edgeCountsByType.tokenShare}, eventBinding=${stats.edgeCountsByType.eventBinding}, dataBinding=${stats.edgeCountsByType.dataBinding}, spatialNear=${stats.edgeCountsByType.spatialNear}`
  );
  console.log(
    `Louvain modularity: ${modularity} | Communities: ${details.count} | Intra-cluster edges: ${output.meta.intraClusterEdges} | Cross-cluster edges: ${crossClusterEdges}`
  );
  console.log('');

  for (const cluster of clusters) {
    console.log(
      `Cluster ${cluster.id} "${cluster.name}" (${cluster.nodeCount} nodes, color=${cluster.color}, modularity=${cluster.modularity})`
    );
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
