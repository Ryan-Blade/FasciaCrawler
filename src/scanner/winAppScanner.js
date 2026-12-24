import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');
const PS_SCRIPT = path.join(__dirname, 'winUiaDump.ps1');
const DEFAULT_OUTPUT = 'output/topology.json';
const DEFAULT_MAX_NODES = 2500;
const DEFAULT_MAX_DEPTH = 14;

const UIA_ROLE_MAP = {
  Button: 'button',
  SplitButton: 'button',
  MenuItem: 'button',
  Hyperlink: 'link',
  Edit: 'input',
  Document: 'input',
  ComboBox: 'input',
  Slider: 'input',
  Spinner: 'input',
  CheckBox: 'input',
  RadioButton: 'input',
  Header: 'heading',
  HeaderItem: 'heading',
  TitleBar: 'heading',
  Image: 'image',
  List: 'list',
  DataGrid: 'list',
  Table: 'list',
  Tree: 'list',
  Tab: 'list',
  ListItem: 'listItem',
  DataItem: 'listItem',
  TreeItem: 'listItem',
  TabItem: 'listItem',
  Window: 'dialog',
  Dialog: 'dialog',
  MenuBar: 'nav',
  Menu: 'nav',
  ToolBar: 'nav',
  StatusBar: 'footer',
  Text: 'text',
  Pane: 'container',
  Group: 'container',
  Custom: 'container'
};

const PATTERN_EVENT_MAP = {
  Invoke: 'click',
  Toggle: 'toggle',
  Value: 'input',
  SelectionItem: 'select',
  ExpandCollapse: 'expand'
};

function finiteNum(val) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function mapUiaRole(controlType) {
  return UIA_ROLE_MAP[controlType] || 'container';
}

function buildTokens(rawNode) {
  const tokens = new Set();
  if (rawNode.className) {
    for (const part of String(rawNode.className).split(/[\s.]+/)) {
      const clean = part.trim();
      if (clean && clean.length <= 64) tokens.add(clean);
    }
  }
  if (rawNode.frameworkId) {
    tokens.add(String(rawNode.frameworkId).trim());
  }
  if (rawNode.controlType) {
    tokens.add(String(rawNode.controlType).trim());
  }
  return [...tokens];
}

function buildEvents(patterns) {
  const seen = new Set();
  const events = [];
  for (const pat of Array.isArray(patterns) ? patterns : []) {
    const mapped = PATTERN_EVENT_MAP[pat];
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      events.push({ type: mapped, confidence: 'static' });
    }
  }
  return events;
}

function buildNodeLabel(rawNode) {
  if (rawNode.automationId && String(rawNode.automationId).trim()) {
    return `#${String(rawNode.automationId).trim()}`;
  }
  if (rawNode.name && String(rawNode.name).trim()) {
    const short = String(rawNode.name).trim().replace(/\s+/g, ' ');
    return short.length > 36 ? `${short.slice(0, 34)}…` : short;
  }
  if (rawNode.className && String(rawNode.className).trim()) {
    return `${rawNode.controlType || 'Control'}.${String(rawNode.className).trim().split(/\s+/)[0]}`;
  }
  return rawNode.controlType || rawNode.id || 'Control';
}

async function runPowerShellDump(psArgs) {
  if (process.platform !== 'win32') {
    throw new Error('Windows UI Automation scanning is only supported on Windows (win32).');
  }

  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    PS_SCRIPT,
    ...psArgs
  ];

  const { stdout, stderr } = await execFileAsync('powershell.exe', args, {
    cwd: ROOT,
    timeout: 60000,
    maxBuffer: 25 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8'
  });

  if (stderr && stderr.trim()) {
    console.error(`[winUiaDump stderr] ${stderr.trim()}`);
  }

  const trimmed = String(stdout || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error('winUiaDump.ps1 returned empty output.');
  }

  try {
    return JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Failed to parse winUiaDump.ps1 JSON output: ${err.message}`);
  }
}

export async function listWindows() {
  const result = await runPowerShellDump(['-ListWindows']);
  const arr = Array.isArray(result) ? result : result ? [result] : [];
  return arr.map((item) => ({
    pid: Number(item.pid) || 0,
    processName: String(item.processName || 'unknown'),
    title: String(item.title || '').trim(),
    handle: Number(item.handle) || 0
  }));
}

function normalizeUiaTopology(dump, { maxNodes, maxDepth }) {
  const rawNodes = Array.isArray(dump.nodes) ? dump.nodes : [];
  const winBounds = dump.windowBounds || {};
  const rootRaw = rawNodes[0]?.bounds || {};
  const winX = finiteNum(winBounds.w) > 0 ? finiteNum(winBounds.x) : finiteNum(rootRaw.x);
  const winY = finiteNum(winBounds.h) > 0 ? finiteNum(winBounds.y) : finiteNum(rootRaw.y);
  const winW = finiteNum(winBounds.w) > 0 ? finiteNum(winBounds.w) : finiteNum(rootRaw.w);
  const winH = finiteNum(winBounds.h) > 0 ? finiteNum(winBounds.h) : finiteNum(rootRaw.h);
  const hasRealWindowRect = winW > 0 && winH > 0 && !dump.isMinimized;
  const vpW = hasRealWindowRect ? winW : 1280;
  const vpH = hasRealWindowRect ? winH : 720;

  const nodes = [];
  const nodeById = new Map();
  const pathByIndex = new Array(rawNodes.length).fill('');
  const procName = String(dump.processName || 'unknown');
  const winTitle = String(dump.title || procName).trim() || procName;
  const source = `${procName}:${winTitle}`;

  for (let i = 0; i < rawNodes.length; i += 1) {
    const raw = rawNodes[i];
    const id = `node-${i + 1}`;
    const pIdx = Number.isInteger(raw.parentIndex) ? raw.parentIndex : -1;
    const parentId = pIdx >= 0 && pIdx < i ? `node-${pIdx + 1}` : null;
    const role = mapUiaRole(raw.controlType);
    const label = buildNodeLabel(raw);
    const segment = raw.automationId
      ? `${raw.controlType || 'Control'}#${raw.automationId}`
      : raw.controlType || 'Control';
    const treePath = pIdx >= 0 && pathByIndex[pIdx] ? `${pathByIndex[pIdx]} > ${segment}` : segment;
    pathByIndex[i] = treePath;

    const rawB = raw.bounds || {};
    const bw = Math.max(0, finiteNum(rawB.w));
    const bh = Math.max(0, finiteNum(rawB.h));
    const relX = finiteNum(finiteNum(rawB.x) - winX);
    const relY = finiteNum(finiteNum(rawB.y) - winY);
    const intersectsWindow =
      !hasRealWindowRect ||
      (relX + bw > 0 && relX < winW && relY + bh > 0 && relY < winH);
    const isVisible =
      typeof raw.isVisible === 'boolean'
        ? raw.isVisible && bw > 0 && bh > 0
        : !dump.isMinimized && bw > 0 && bh > 0 && intersectsWindow;
    const bounds =
      bw > 0 && bh > 0 && !dump.isMinimized
        ? { x: relX, y: relY, w: bw, h: bh }
        : { x: 0, y: 0, w: 0, h: 0 };

    const patterns = Array.isArray(raw.patterns) ? raw.patterns : [];

    const record = {
      id,
      role,
      label,
      path: treePath,
      text: raw.name ? String(raw.name).trim() : '',
      parentId,
      childrenIds: [],
      bounds,
      isVisible,
      signals: {
        tokens: buildTokens(raw),
        events: buildEvents(patterns),
        stateKeys: []
      },
      platformRaw: {
        automationId: String(raw.automationId || ''),
        className: String(raw.className || ''),
        frameworkId: String(raw.frameworkId || ''),
        controlType: String(raw.controlType || 'Custom'),
        patterns,
        isEnabled: raw.isEnabled !== false,
        isOffscreen: !isVisible,
        pid: Number(dump.pid) || 0,
        processName: procName
      }
    };

    nodes.push(record);
    nodeById.set(id, record);
    if (parentId !== null) {
      const parentRec = nodeById.get(parentId);
      if (parentRec) parentRec.childrenIds.push(id);
    }
  }

  const edges = [];
  let edgeIdx = 1;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node.parentId === null) continue;
    const parentRec = nodeById.get(node.parentId);
    edges.push({
      id: `edge-${edgeIdx++}`,
      source: node.parentId,
      target: node.id,
      type: 'hierarchy',
      weight: 0.3,
      confidence: 'static',
      evidence: [
        `${parentRec?.label || node.parentId} contains ${node.label} in the UIA control tree`
      ]
    });
  }

  const hiddenCount = nodes.filter((n) => !n.isVisible).length;
  return {
    meta: {
      schemaVersion: '2.0',
      targetKind: 'desktop',
      source,
      viewport: { w: vpW, h: vpH },
      extractedAt: new Date().toISOString(),
      processName: procName,
      pid: Number(dump.pid) || 0,
      windowTitle: winTitle,
      windowHandle: Number(dump.handle) || 0,
      ...(dump.isMinimized ? { isMinimized: true } : {}),
      ...(dump.warning ? { warning: String(dump.warning) } : {}),
      totalRawNodes: Number(dump.totalSeen) || nodes.length,
      sampledNodes: nodes.length,
      maxNodes,
      maxDepth,
      truncated: Boolean(dump.truncated),
      nodeCount: nodes.length,
      visibleNodeCount: nodes.length - hiddenCount,
      hiddenNodeCount: hiddenCount,
      edgeCount: edges.length,
      edgeCountsByType: {
        hierarchy: edges.length,
        eventBinding: 0,
        dataBinding: 0
      }
    },
    nodes,
    edges
  };
}

export async function scanWindowsApp({
  pid = 0,
  title = '',
  maxNodes = DEFAULT_MAX_NODES,
  maxDepth = DEFAULT_MAX_DEPTH,
  outputPath = DEFAULT_OUTPUT
} = {}) {
  const numPid = Number(pid) || 0;
  const cleanTitle = String(title || '').trim();
  if (numPid <= 0 && !cleanTitle) {
    throw new Error('Provide either pid or title to scan a Windows application.');
  }

  const psArgs = [
    '-MaxNodes',
    String(Math.max(50, Number(maxNodes) || DEFAULT_MAX_NODES)),
    '-MaxDepth',
    String(Math.max(1, Number(maxDepth) || DEFAULT_MAX_DEPTH))
  ];
  if (numPid > 0) {
    psArgs.push('-ProcessId', String(numPid));
  } else {
    psArgs.push('-Title', cleanTitle);
  }

  console.error(`[winAppScanner] Dumping UIA tree (${numPid > 0 ? `pid=${numPid}` : `title="${cleanTitle}"`})...`);
  const dump = await runPowerShellDump(psArgs);
  const topology = normalizeUiaTopology(dump, { maxNodes, maxDepth });

  const resolvedOut = path.isAbsolute(outputPath)
    ? outputPath
    : path.resolve(ROOT, outputPath);
  const isLarge = topology.nodes.length > 1000;
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  await writeFile(
    resolvedOut,
    isLarge ? JSON.stringify(topology) : JSON.stringify(topology, null, 2),
    'utf8'
  );

  // Write desktop source-bundle marker so stale web HTML/CSS isn't mixed into desktop vertical split
  const bundlePath = path.join(path.dirname(resolvedOut), 'source-bundle.json');
  const sourceBundle = {
    meta: {
      schemaVersion: '2.0',
      targetKind: 'desktop',
      source: topology.meta.source,
      pid: topology.meta.pid,
      processName: topology.meta.processName,
      windowTitle: topology.meta.windowTitle,
      extractedAt: topology.meta.extractedAt
    },
    styles: [],
    scripts: []
  };
  await writeFile(bundlePath, JSON.stringify(sourceBundle, null, 2), 'utf8');

  console.error(
    `[winAppScanner] Scanned ${topology.meta.source} -> ${path.relative(ROOT, resolvedOut)} (${topology.nodes.length} nodes, ${topology.edges.length} hierarchy edges)`
  );

  return topology;
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const args = process.argv.slice(2);
  let listMode = false;
  let pid = 0;
  let title = '';
  let maxNodes = DEFAULT_MAX_NODES;
  let maxDepth = DEFAULT_MAX_DEPTH;
  let outputPath = DEFAULT_OUTPUT;

  for (const arg of args) {
    if (arg === '--list') listMode = true;
    else if (arg.startsWith('--pid=')) pid = Number(arg.split('=')[1]) || 0;
    else if (arg.startsWith('--title=')) title = arg.slice('--title='.length);
    else if (arg.startsWith('--max-nodes=')) maxNodes = Number(arg.split('=')[1]) || DEFAULT_MAX_NODES;
    else if (arg.startsWith('--max-depth=')) maxDepth = Number(arg.split('=')[1]) || DEFAULT_MAX_DEPTH;
    else if (arg.startsWith('--out=')) outputPath = arg.slice('--out='.length);
  }

  (async () => {
    if (listMode) {
      const apps = await listWindows();
      process.stdout.write(`${JSON.stringify(apps, null, 2)}\n`);
    } else {
      await scanWindowsApp({ pid, title, maxNodes, maxDepth, outputPath });
    }
  })().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
