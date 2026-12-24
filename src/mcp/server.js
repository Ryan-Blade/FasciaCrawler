import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import {
  getBlastRadius,
  inspectCluster,
  listDesktopApps,
  scanAndCluster
} from '../engine/stratumEngine.js';

function jsonResult(payload) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2)
      }
    ]
  };
}

function errorResult(toolName, err) {
  const message = err?.message || String(err);
  console.error(`[stratum-mcp] ${toolName} failed: ${message}`);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `Error in ${toolName}: ${message}`
      }
    ]
  };
}

function summarizeLayerConfidence(layer) {
  const items = Array.isArray(layer?.items) ? layer.items : [];
  let staticCount = 0;
  let inferredCount = 0;
  let behavioralCount = 0;
  for (let i = 0; i < items.length; i += 1) {
    const conf = items[i]?.confidence;
    if (conf === 'behavioral') behavioralCount += 1;
    else if (conf === 'inferred') inferredCount += 1;
    else staticCount += 1;
  }
  return {
    total: items.length,
    static: staticCount,
    inferred: inferredCount,
    behavioral: behavioralCount
  };
}

function summarizeClustersForScan(scanResult) {
  const data = scanResult?.clusters || {};
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  const edges = Array.isArray(data.edges) ? data.edges : [];
  const clusters = Array.isArray(scanResult?.clustersSummary) ? scanResult.clustersSummary : [];

  const roleCountsByCluster = new Map();
  const nodeClusterById = new Map();
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    const cid = Number.isInteger(n.clusterId) ? n.clusterId : -1;
    nodeClusterById.set(n.id, cid);
    if (cid < 0) continue;
    let roleMap = roleCountsByCluster.get(cid);
    if (!roleMap) {
      roleMap = new Map();
      roleCountsByCluster.set(cid, roleMap);
    }
    const role = n.role || 'container';
    roleMap.set(role, (roleMap.get(role) || 0) + 1);
  }

  const crossLinksByCluster = new Map();
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    const srcCid =
      Number.isInteger(e.sourceClusterId) ? e.sourceClusterId : nodeClusterById.get(e.source) ?? -1;
    const dstCid =
      Number.isInteger(e.targetClusterId) ? e.targetClusterId : nodeClusterById.get(e.target) ?? -1;
    if (srcCid === dstCid) continue;
    if (srcCid >= 0) crossLinksByCluster.set(srcCid, (crossLinksByCluster.get(srcCid) || 0) + 1);
    if (dstCid >= 0) crossLinksByCluster.set(dstCid, (crossLinksByCluster.get(dstCid) || 0) + 1);
  }

  const meta = scanResult?.meta || {};
  return {
    meta: {
      schemaVersion: meta.schemaVersion,
      targetKind: meta.targetKind,
      source: meta.source,
      viewport: meta.viewport,
      extractedAt: meta.extractedAt,
      ...(meta.totalRawNodes !== undefined ? { totalRawNodes: meta.totalRawNodes } : {}),
      ...(meta.sampledNodes !== undefined ? { sampledNodes: meta.sampledNodes } : {}),
      ...(meta.warning ? { warning: meta.warning } : {})
    },
    graphPath: scanResult?.graphPath || 'output/clusters.json',
    modularity: meta.modularity ?? 0,
    nodeCount: meta.nodeCount ?? nodes.length,
    edgeCount: meta.edgeCount ?? edges.length,
    clusters: clusters.map((c) => {
      const roleMap = roleCountsByCluster.get(Number(c.id)) || new Map();
      const topRoles = [...roleMap.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([role, count]) => `${role} (${count})`);
      return {
        clusterId: `C${c.id}`,
        name: c.name,
        nodeCount: c.nodeCount ?? 0,
        topRoles,
        crossClusterLinks: crossLinksByCluster.get(Number(c.id)) || 0
      };
    })
  };
}

const server = new McpServer({
  name: 'stratum-engine',
  version: '2.0.0'
});

server.registerTool(
  'stratum_list_apps',
  {
    description:
      'Lists currently open Windows desktop applications (pid, processName, title) available for UIA topology scanning.',
    inputSchema: z.object({})
  },
  async () => {
    try {
      const apps = await listDesktopApps();
      return jsonResult({
        count: apps.length,
        apps: apps.map(({ pid, processName, title }) => ({ pid, processName, title }))
      });
    } catch (err) {
      return errorResult('stratum_list_apps', err);
    }
  }
);

server.registerTool(
  'stratum_scan_target',
  {
    description:
      'Scans a web URL, Windows desktop app, or local HTML file, runs O(n) graph clustering and v2 schema validation, and returns a compact cluster summary.',
    inputSchema: z.object({
      kind: z.enum(['web', 'desktop', 'local']),
      target: z.string().optional(),
      pid: z.number().int().optional()
    })
  },
  async ({ kind, target, pid }) => {
    try {
      const result = await scanAndCluster({ kind, target, pid });
      return jsonResult(summarizeClustersForScan(result));
    } catch (err) {
      return errorResult('stratum_scan_target', err);
    }
  }
);

server.registerTool(
  'stratum_inspect_cluster',
  {
    description:
      'Extracts the vertical layer breakdown (structure, style, behavior, data), confidence tags, and cross-cluster shadowLinks for a single clusterId (e.g. C2 or 2).',
    inputSchema: z.object({
      clusterId: z.string()
    })
  },
  async ({ clusterId }) => {
    try {
      const result = await inspectCluster(clusterId);
      const layers = result.layers || {
        structure: result.structure,
        style: result.style,
        behavior: result.behavior,
        data: result.data
      };
      return jsonResult({
        meta: result.meta,
        cluster: result.cluster,
        confidence: {
          structure: summarizeLayerConfidence(layers.structure),
          style: summarizeLayerConfidence(layers.style),
          behavior: summarizeLayerConfidence(layers.behavior),
          data: summarizeLayerConfidence(layers.data)
        },
        layers,
        shadowLinks: result.shadowLinks || []
      });
    } catch (err) {
      return errorResult('stratum_inspect_cluster', err);
    }
  }
);

server.registerTool(
  'stratum_blast_radius',
  {
    description:
      'Computes all affected cross-cluster neighbors, edge types (eventBinding, dataBinding, hierarchy, tokenShare, spatialNear), and plain-English evidence for a clusterId or nodeId.',
    inputSchema: z.object({
      id: z.string()
    })
  },
  async ({ id }) => {
    try {
      const radius = await getBlastRadius(id);
      return jsonResult(radius);
    } catch (err) {
      return errorResult('stratum_blast_radius', err);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[stratum-mcp] stratum-engine v2.0.0 listening on stdio');
}

main().catch((err) => {
  console.error(`[stratum-mcp] fatal startup error: ${err?.stack || err}`);
  process.exit(1);
});
