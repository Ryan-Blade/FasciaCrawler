import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildDesktopSimulatorHtml } from '../viewer/desktopSimulator.js';

function slugify(value) {
  return (
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'desktop-component'
  );
}

const PATTERN_PS_EXAMPLE = {
  Invoke: '$el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()',
  Toggle: '$el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle()',
  Value: '$el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue("...")',
  SelectionItem: '$el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()',
  ExpandCollapse: '$el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()'
};

function buildPowerShellReferenceScript(meta, cluster, nodes) {
  const lines = [
    `<#`,
    `  Stratum Desktop UIA Pattern Reference`,
    `  Source:  ${meta.source || 'desktop'}`,
    `  Cluster: C${cluster.id} · ${cluster.name}`,
    `  Nodes:   ${nodes.length}`,
    `  Note:    Inspectable reference script only (no actions execute automatically).`,
    `#>`,
    `# Add-Type -AssemblyName UIAutomationClient`,
    `# Add-Type -AssemblyName UIAutomationTypes`,
    `# $root = [System.Windows.Automation.AutomationElement]::RootElement`,
    ``
  ];

  for (const n of nodes) {
    const raw = n.platformRaw || {};
    const patterns = Array.isArray(raw.patterns) ? raw.patterns : [];
    const aid = raw.automationId ? `AutomationId="${raw.automationId}"` : `Name="${n.label}"`;
    lines.push(`# [${raw.controlType || n.role}] ${n.label} (${aid}, ${n.bounds?.w || 0}x${n.bounds?.h || 0} @ ${n.bounds?.x || 0},${n.bounds?.y || 0})`);
    if (patterns.length === 0) {
      lines.push(`#   Patterns: (none)`);
    } else {
      lines.push(`#   Patterns: ${patterns.join(', ')}`);
      for (const pat of patterns) {
        if (PATTERN_PS_EXAMPLE[pat]) {
          lines.push(`#   ${pat}: ${PATTERN_PS_EXAMPLE[pat]}`);
        }
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

export async function exportDesktopBlueprint({
  clusterId,
  slug,
  clustersPath = 'output/clusters.json',
  vaultDir = 'vault'
} = {}) {
  const numericId = Number(clusterId);
  if (!Number.isInteger(numericId) || numericId < 0) {
    throw new Error(`Invalid desktop clusterId: ${clusterId}`);
  }

  const absClusters = path.resolve(process.cwd(), clustersPath);
  const clustersData = JSON.parse(await readFile(absClusters, 'utf8'));
  const cluster = (clustersData.clusters || []).find((c) => Number(c.id) === numericId);
  if (!cluster) {
    throw new Error(`Cluster C${numericId} not found in ${clustersPath}`);
  }

  const allNodes = Array.isArray(clustersData.nodes) ? clustersData.nodes : [];
  const allEdges = Array.isArray(clustersData.edges) ? clustersData.edges : [];
  const clusterNodes = allNodes.filter((n) => Number(n.clusterId) === numericId);
  const clusterIds = new Set(clusterNodes.map((n) => n.id));
  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));

  const shadowLinks = allEdges
    .filter((e) => {
      if (e.type !== 'eventBinding' && e.type !== 'dataBinding') return false;
      const a = clusterIds.has(e.source);
      const b = clusterIds.has(e.target);
      return a !== b;
    })
    .map((e) => {
      const localId = clusterIds.has(e.source) ? e.source : e.target;
      const extId = clusterIds.has(e.source) ? e.target : e.source;
      const ext = nodeMap.get(extId);
      return {
        edgeId: e.id,
        type: e.type,
        localNodeId: localId,
        externalNodeId: extId,
        externalLabel: ext?.label || extId,
        externalClusterId: ext?.clusterId ?? -1,
        confidence: e.confidence || 'static'
      };
    });

  const meta = clustersData.meta || {};
  const sourceSlug = slugify(String(meta.processName || meta.source || 'desktop').split(':')[0]);
  const resolvedSlug = slugify(slug || `${sourceSlug}-c${numericId}-${cluster.name}`);
  const outDir = path.resolve(process.cwd(), vaultDir, resolvedSlug);
  await mkdir(outDir, { recursive: true });

  const simulatorHtml = buildDesktopSimulatorHtml({
    clusterTag: `C${numericId}`,
    clusterName: cluster.name,
    source: meta.source || '',
    nodes: clusterNodes,
    theme: 'dark'
  });

  const uiaManifest = {
    schemaVersion: '2.0',
    targetKind: 'desktop',
    source: meta.source || null,
    processName: meta.processName || null,
    pid: meta.pid ?? null,
    viewport: meta.viewport || null,
    cluster: {
      id: numericId,
      tag: `C${numericId}`,
      name: cluster.name,
      nodeCount: clusterNodes.length
    },
    nodes: clusterNodes.map((n) => ({
      id: n.id,
      parentId: n.parentId,
      role: n.role,
      label: n.label,
      path: n.path,
      bounds: n.bounds,
      isVisible: n.isVisible,
      signals: n.signals,
      platformRaw: n.platformRaw
    })),
    shadowLinks,
    exportedAt: new Date().toISOString()
  };

  const psScript = buildPowerShellReferenceScript(meta, cluster, clusterNodes);

  await writeFile(path.join(outDir, 'simulator.html'), simulatorHtml, 'utf8');
  await writeFile(path.join(outDir, 'uia-manifest.json'), JSON.stringify(uiaManifest, null, 2), 'utf8');
  await writeFile(path.join(outDir, 'uia-patterns.ps1'), psScript, 'utf8');

  const manifest = {
    slug: resolvedSlug,
    targetKind: 'desktop',
    tagName: `desktop-c${numericId}-${slugify(cluster.name)}`,
    displayName: `${meta.processName || 'app'} · C${numericId} · ${cluster.name}`,
    clusterId: numericId,
    sourceUrl: meta.source || null,
    rootSelector: cluster.name,
    extractorMode: 'desktop-blueprint',
    confidence: 'static',
    nodeCount: clusterNodes.length,
    shadowLinkCount: shadowLinks.length,
    files: {
      simulator: 'simulator.html',
      uiaManifest: 'uia-manifest.json',
      uiaScript: 'uia-patterns.ps1'
    },
    stats: {
      visualNodes: clusterNodes.filter((n) => n.bounds?.w > 0 && n.bounds?.h > 0 && n.isVisible).length,
      nonVisualNodes: clusterNodes.filter((n) => !(n.bounds?.w > 0 && n.bounds?.h > 0 && n.isVisible)).length,
      patternNodes: clusterNodes.filter((n) => (n.platformRaw?.patterns || []).length > 0).length
    },
    createdAt: new Date().toISOString()
  };

  await writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  console.error(`[desktopBlueprintExporter] Exported C${numericId} blueprint -> vault/${resolvedSlug}`);

  return { manifest, outDir };
}
