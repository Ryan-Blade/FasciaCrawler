import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import louvain from 'graphology-communities-louvain';
import { buildGraph, formatNodeLabel } from './buildGraph.js';

const DEFAULT_INPUT = 'output/topology.json';
const OUTPUT_PATH = 'output/clusters.json';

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

function summarizeDomRoots(members, nodeMap) {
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
      if (node && Array.isArray(node.children)) {
        for (const childId of node.children) {
          if (memberIds.has(childId)) stack.push(childId);
        }
      }
    }
    return count;
  };

  const depth = (node) => {
    let d = 0;
    let cursor = node;
    while (cursor && cursor.parent && nodeMap.has(cursor.parent)) {
      d += 1;
      cursor = nodeMap.get(cursor.parent);
    }
    return d;
  };

  const roots = members.filter((m) => !m.parent || !memberIds.has(m.parent));
  roots.sort((a, b) => subtreeSize(b.id) - subtreeSize(a.id) || depth(a) - depth(b));
  return roots.map((r) => formatNodeLabel(r));
}

async function run() {
  const { inputPath: rawInput, resolution } = parseArgs(process.argv.slice(2));
  const inputPath = path.resolve(process.cwd(), rawInput);
  const outputPath = path.resolve(process.cwd(), OUTPUT_PATH);

  const raw = await readFile(inputPath, 'utf8');
  const topology = JSON.parse(raw);

  const { graph, nodes, edges, stats } = buildGraph(topology);

  const details = louvain.detailed(graph, {
    getEdgeWeight: 'weight',
    resolution
  });

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const communityBuckets = new Map();

  const clusteredNodes = nodes.map((node) => {
    const community = details.communities[node.id];
    if (!communityBuckets.has(community)) communityBuckets.set(community, []);
    communityBuckets.get(community).push(node);
    return {
      ...node,
      label: formatNodeLabel(node),
      community
    };
  });

  const clusters = [...communityBuckets.entries()]
    .map(([communityId, members]) => {
      const sortedMembers = [...members].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
      const roots = summarizeDomRoots(sortedMembers, nodeMap);
      return {
        id: communityId,
        size: sortedMembers.length,
        roots,
        nodeIds: sortedMembers.map((m) => m.id),
        nodes: sortedMembers.map((m) => ({
          id: m.id,
          label: formatNodeLabel(m),
          type: m.type,
          isVisible: m.isVisible,
          domPath: m.domPath
        }))
      };
    })
    .sort((a, b) => b.size - a.size || a.id - b.id);

  // Re-map edge community context for easy downstream inspection
  const clusteredEdges = edges.map((edge) => ({
    ...edge,
    sourceCommunity: details.communities[edge.source],
    targetCommunity: details.communities[edge.target],
    crossCluster: details.communities[edge.source] !== details.communities[edge.target]
  }));

  const crossClusterEdges = clusteredEdges.filter((e) => e.crossCluster).length;
  const modularity = Math.round(details.modularity * 10000) / 10000;

  const output = {
    meta: {
      source: path.relative(process.cwd(), inputPath) || inputPath,
      sourceUrl: topology.meta?.source || topology.meta?.fileUrl || null,
      clusteredAt: new Date().toISOString(),
      modularity,
      communityCount: details.count,
      resolution: details.resolution,
      moves: details.moves,
      nodeCount: clusteredNodes.length,
      edgeCount: clusteredEdges.length,
      intraClusterEdges: clusteredEdges.length - crossClusterEdges,
      crossClusterEdges,
      preFilter: {
        totalPossiblePairs: stats.totalPossiblePairs,
        candidatePairs: stats.candidatePairs,
        savingsPct: stats.preFilterSavingsPct,
        maxDomHops: stats.maxDomHops,
        visualRadius: stats.visualRadius,
        maxClassFrequencyRatio: stats.maxClassFrequencyRatio,
        maxWeakEdgesPerNode: stats.maxWeakEdgesPerNode,
        cappedWeakEdges: stats.cappedWeakEdges,
        ignoredClasses: stats.ignoredClasses
      },
      weights: stats.weights,
      edgeCountsByType: stats.edgeCountsByType
    },
    clusters,
    nodes: clusteredNodes,
    edges: clusteredEdges
  };

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(output, null, 2), 'utf8');

  console.log(`Clustered ${output.meta.source} -> ${path.relative(process.cwd(), outputPath)}`);
  console.log(
    `Pre-filter: ${stats.candidatePairs}/${stats.totalPossiblePairs} pairs (${stats.preFilterSavingsPct}% pruned) | Capped weak edges: ${stats.cappedWeakEdges} | Ignored common classes (>20%): ${stats.ignoredClasses.length} | Edges: ${stats.edgeCount}`
  );
  if (stats.ignoredClasses.length > 0) {
    console.log(`Ignored CSS classes: ${stats.ignoredClasses.join(', ')}`);
  }
  console.log(
    `Edge types: domParent=${stats.edgeCountsByType.domParent}, classShare=${stats.edgeCountsByType.classShare}, eventBinding=${stats.edgeCountsByType.eventBinding}, dataBinding=${stats.edgeCountsByType.dataBinding}, visualNear=${stats.edgeCountsByType.visualNear}`
  );
  console.log(
    `Louvain modularity: ${modularity} | Communities: ${details.count} | Intra-cluster edges: ${output.meta.intraClusterEdges} | Cross-cluster edges: ${crossClusterEdges}`
  );
  console.log('');

  for (const cluster of clusters) {
    const labels = cluster.nodes.map((n) => (n.isVisible ? n.label : `${n.label} (hidden)`));
    console.log(`Cluster ${cluster.id} (${cluster.size} nodes) [roots: ${cluster.roots.slice(0, 4).join(', ')}]:`);
    console.log(`  ${labels.join(', ')}`);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
