export const CLUSTER_COLORS = [
  '#38bdf8', // sky
  '#a78bfa', // violet
  '#34d399', // emerald
  '#fbbf24', // amber
  '#fb7185', // rose
  '#2dd4bf', // teal
  '#f97316', // orange
  '#818cf8', // indigo
  '#f472b6', // pink
  '#a3e635'  // lime
];

export const EDGE_TYPES = [
  'hierarchy',
  'tokenShare',
  'eventBinding',
  'dataBinding',
  'spatialNear'
];

export const EDGE_TYPE_INDEX = Object.fromEntries(
  EDGE_TYPES.map((name, idx) => [name, idx])
);

export const EDGE_LABELS = {
  hierarchy: 'DOM',
  tokenShare: 'Class',
  eventBinding: 'Event',
  dataBinding: 'Data',
  spatialNear: 'Visual'
};

export const EDGE_COLORS = {
  hierarchy: '#64748b',
  tokenShare: '#a78bfa',
  eventBinding: '#f97316',
  dataBinding: '#22c55e',
  spatialNear: '#38bdf8'
};

export const WEIGHT_DEFS = [
  { key: 'w1', edgeType: 'hierarchy', label: 'w1 Hierarchy', typeIndex: 0 },
  { key: 'w2', edgeType: 'tokenShare', label: 'w2 Token Share', typeIndex: 1 },
  { key: 'w3', edgeType: 'eventBinding', label: 'w3 Event Binding', typeIndex: 2 },
  { key: 'w4', edgeType: 'dataBinding', label: 'w4 Data Binding', typeIndex: 3 },
  { key: 'w5', edgeType: 'spatialNear', label: 'w5 Spatial Near', typeIndex: 4 }
];

const WEIGHT_KEYS = WEIGHT_DEFS.map((d) => d.key);

export const ROLE_COLORS = {
  button: '#f97316',
  link: '#38bdf8',
  input: '#a78bfa',
  heading: '#fbbf24',
  image: '#f472b6',
  list: '#2dd4bf',
  listItem: '#14b8a6',
  dialog: '#fb7185',
  nav: '#60a5fa',
  footer: '#94a3b8',
  text: '#cbd5e1',
  container: '#64748b'
};

const VIEW_HINTS = {
  zoom: 'Scroll to zoom, drag to pan, click a cluster to fly in, double-click to dissect. Click a node to inspect.',
  ring: 'Hover an arc to trace one cluster. Click an arc to open in Zoom; double-click to dissect.',
  mat: 'Diagonal blocks are clusters. Off-diagonal cells show cross-cluster leaks. Click diagonal to zoom; double-click to dissect.',
  spatial: 'Real page bounds (dashed box = meta.viewport). Click smallest inner box or hidden pill to inspect. Scroll to zoom, drag to pan.'
};

const EXPAND_RADIUS_PX = 78;
const INTRA_EDGE_RADIUS_PX = 140;
const TAU = Math.PI * 2;
const HALF_PI = Math.PI / 2;

function hexToRgb(color, fallback = [56, 189, 248]) {
  const raw = String(color || '').trim();
  const m3 = raw.match(/^#([0-9a-f]{3})$/i);
  if (m3) {
    return m3[1].split('').map((ch) => parseInt(ch + ch, 16));
  }
  const m6 = raw.match(/^#([0-9a-f]{6})$/i);
  if (m6) {
    const h = m6[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  return fallback;
}

function rgba(color, alpha) {
  const [r, g, b] = hexToRgb(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function shortLabel(node) {
  const raw = node?.label || node?.role || node?.path || node?.id || 'node';
  return raw.length > 22 ? `${raw.slice(0, 20)}…` : raw;
}

function getRoleColor(role) {
  return ROLE_COLORS[role] || '#64748b';
}

function fmt(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function escapeTipHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pointToSegmentDistSq(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return (px - x1) ** 2 + (py - y1) ** 2;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return (px - projX) ** 2 + (py - projY) ** 2;
}

function computeWeightedEdgeFromSignals(signals, weights) {
  let total = 0;
  let dominantIdx = 0;
  let best = -1;
  const contributions = {};

  for (const def of WEIGHT_DEFS) {
    const raw = Number(signals?.[def.key] ?? 0);
    const w = Number(weights[def.key] ?? 0);
    const contrib = raw * w;
    contributions[def.edgeType] = contrib;
    total += contrib;
    if (contrib > best) {
      best = contrib;
      dominantIdx = def.typeIndex;
    }
  }

  return {
    weight: Math.min(1, Math.max(0, Math.round(total * 10000) / 10000)),
    typeIndex: dominantIdx,
    contributions
  };
}

/**
 * Real v2 clusters.json -> typed-array Stratum Graph Lab structure:
 * { n, k, sz, st, cl, E, es, ed, et, ew, dg, off, nb, Q, nm, colors,
 *   nodeByIndex, edgeByIndex, clusterByIndex, nodeIndexById, edgeIndexById, clusterIndexById }
 */
function adaptClustersV2(clustersData) {
  const rawNodes = Array.isArray(clustersData?.nodes) ? clustersData.nodes : [];
  const rawEdges = Array.isArray(clustersData?.edges) ? clustersData.edges : [];
  const rawClusters = Array.isArray(clustersData?.clusters) ? clustersData.clusters : [];

  const referencedIds = new Set();
  for (const edge of rawEdges) {
    if (edge?.source) referencedIds.add(edge.source);
    if (edge?.target) referencedIds.add(edge.target);
  }

  // Gather clustered nodes plus any excluded node actually referenced by an edge
  const includedNodes = rawNodes.filter((node) => {
    if (!node || !node.id) return false;
    return (Number.isInteger(node.clusterId) && node.clusterId >= 0) || referencedIds.has(node.id);
  });

  const clusterMetaById = new Map();
  for (const c of rawClusters) {
    if (c && Number.isInteger(c.id)) clusterMetaById.set(c.id, c);
  }

  const presentClusterIds = new Set();
  for (const node of includedNodes) {
    presentClusterIds.add(Number.isInteger(node.clusterId) ? node.clusterId : -1);
  }
  const orderedClusterIds = [...presentClusterIds].sort((a, b) => {
    // Keep normal >=0 clusters ordered numerically first; place any -1 bucket last
    if (a < 0 && b >= 0) return 1;
    if (b < 0 && a >= 0) return -1;
    return a - b;
  });

  const k = orderedClusterIds.length;
  const clusterIndexById = new Map();
  const clusterByIndex = orderedClusterIds.map((cid, cIdx) => {
    clusterIndexById.set(cid, cIdx);
    const meta = clusterMetaById.get(cid);
    const color =
      meta?.color ||
      (cid < 0 ? '#64748b' : CLUSTER_COLORS[Math.abs(cid) % CLUSTER_COLORS.length]);
    return {
      id: cid,
      name: meta?.name || (cid < 0 ? 'root' : `Cluster ${cid}`),
      color,
      nodeCount: meta?.nodeCount ?? 0,
      modularity: meta?.modularity ?? 0
    };
  });

  // Group and order nodes contiguously by clusterId
  const buckets = Array.from({ length: k }, () => []);
  for (const node of includedNodes) {
    const cid = Number.isInteger(node.clusterId) ? node.clusterId : -1;
    const cIdx = clusterIndexById.get(cid);
    if (cIdx !== undefined) buckets[cIdx].push(node);
  }

  const n = includedNodes.length;
  const sz = new Int32Array(k);
  const st = new Int32Array(k + 1);
  const cl = new Uint16Array(n);
  const nodeByIndex = new Array(n);
  const nodeIndexById = new Map();

  let p = 0;
  for (let c = 0; c < k; c += 1) {
    st[c] = p;
    const members = buckets[c];
    sz[c] = members.length;
    clusterByIndex[c].nodeCount = members.length;
    for (let j = 0; j < members.length; j += 1) {
      const node = members[j];
      cl[p] = c;
      nodeByIndex[p] = node;
      nodeIndexById.set(node.id, p);
      p += 1;
    }
  }
  st[k] = p;

  // Keep only edges whose endpoints exist in the adapted node table
  const validEdges = [];
  for (const edge of rawEdges) {
    const u = nodeIndexById.get(edge?.source);
    const v = nodeIndexById.get(edge?.target);
    if (u === undefined || v === undefined || u === v) continue;
    validEdges.push({ edge, u, v });
  }

  const E = validEdges.length;
  const es = new Int32Array(E);
  const ed = new Int32Array(E);
  const et = new Uint8Array(E);
  const ew = new Float32Array(E);
  const baseEt = new Uint8Array(E);
  const baseEw = new Float32Array(E);
  const dg = new Uint16Array(n);
  const edgeByIndex = new Array(E);
  const edgeIndexById = new Map();

  for (let e = 0; e < E; e += 1) {
    const { edge, u, v } = validEdges[e];
    const tp = EDGE_TYPE_INDEX[edge.type] ?? 0;
    const w = Number.isFinite(Number(edge.weight)) ? Math.min(1, Math.max(0, Number(edge.weight))) : 0;
    es[e] = u;
    ed[e] = v;
    et[e] = tp;
    ew[e] = w;
    baseEt[e] = tp;
    baseEw[e] = w;
    dg[u] += 1;
    dg[v] += 1;
    edgeByIndex[e] = edge;
    if (edge.id) edgeIndexById.set(edge.id, e);
  }

  // CSR adjacency lists (off, nb)
  const off = new Int32Array(n + 1);
  for (let e = 0; e < E; e += 1) {
    off[es[e] + 1] += 1;
    off[ed[e] + 1] += 1;
  }
  for (let i = 0; i < n; i += 1) off[i + 1] += off[i];
  const cursor = off.slice(0, n);
  const nb = new Int32Array(2 * E);
  for (let e = 0; e < E; e += 1) {
    nb[cursor[es[e]]++] = ed[e];
    nb[cursor[ed[e]]++] = es[e];
  }

  // Modularity Q: preserve v2 meta.modularity when valid, else compute
  let Q = Number(clustersData?.meta?.modularity);
  if (!Number.isFinite(Q)) {
    const ic = new Float64Array(k);
    const ds = new Float64Array(k);
    for (let e = 0; e < E; e += 1) {
      if (cl[es[e]] === cl[ed[e]]) ic[cl[es[e]]] += 1;
    }
    for (let i = 0; i < n; i += 1) ds[cl[i]] += dg[i];
    Q = 0;
    if (E > 0) {
      for (let c = 0; c < k; c += 1) {
        Q += ic[c] / E - (ds[c] / (2 * E)) ** 2;
      }
    }
  }

  const nm = clusterByIndex.map((c) => c.name);
  const colors = clusterByIndex.map((c) => c.color);
  const tagLabels = clusterByIndex.map((c) => (c.id < 0 ? 'Root' : `C${c.id}`));

  // Real v2 viewport & spatial bounds index (for Spatial wireframe view)
  const rawVp = clustersData?.meta?.viewport || {};
  const viewport = {
    w: Number.isFinite(Number(rawVp.w)) && Number(rawVp.w) > 0 ? Number(rawVp.w) : 1280,
    h: Number.isFinite(Number(rawVp.h)) && Number(rawVp.h) > 0 ? Number(rawVp.h) : 720
  };
  const spatialVisibleIndices = [];
  const hiddenNodeIndices = [];
  let minX = 0;
  let minY = 0;
  let maxX = viewport.w;
  let maxY = viewport.h;

  for (let i = 0; i < n; i += 1) {
    const node = nodeByIndex[i];
    const b = node?.bounds;
    const validPosBox =
      Boolean(node?.isVisible) &&
      b &&
      Number.isFinite(Number(b.x)) &&
      Number.isFinite(Number(b.y)) &&
      Number.isFinite(Number(b.w)) &&
      Number.isFinite(Number(b.h)) &&
      Number(b.w) > 0 &&
      Number(b.h) > 0;
    if (validPosBox) {
      const bx = Number(b.x);
      const by = Number(b.y);
      const bw = Number(b.w);
      const bh = Number(b.h);
      spatialVisibleIndices.push({ idx: i, x: bx, y: by, w: bw, h: bh, area: bw * bh });
      if (bx < minX) minX = bx;
      if (by < minY) minY = by;
      if (bx + bw > maxX) maxX = bx + bw;
      if (by + bh > maxY) maxY = by + bh;
    } else {
      hiddenNodeIndices.push(i);
    }
  }
  // Draw largest containers first so inner controls sit cleanly on top
  spatialVisibleIndices.sort((a, b) => b.area - a.area);
  const spatialBoxByNodeIdx = new Map();
  for (const item of spatialVisibleIndices) {
    spatialBoxByNodeIdx.set(item.idx, item);
  }
  const pageBounds = {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(100, maxX - minX),
    height: Math.max(100, maxY - minY)
  };

  return {
    n,
    k,
    sz,
    st,
    cl,
    E,
    es,
    ed,
    et,
    ew,
    baseEt,
    baseEw,
    dg,
    off,
    nb,
    Q,
    nm,
    colors,
    tagLabels,
    viewport,
    pageBounds,
    spatialVisibleIndices,
    spatialBoxByNodeIdx,
    hiddenNodeIndices,
    nodeByIndex,
    edgeByIndex,
    clusterByIndex,
    nodeIndexById,
    edgeIndexById,
    clusterIndexById,
    pos: new Uint8Array(k),
    posMode: new Array(k).fill(null),
    nx: new Float32Array(n),
    ny: new Float32Array(n),
    ce: new Array(k).fill(null),
    R: new Float32Array(k),
    X: new Float32Array(k),
    Y: new Float32Array(k),
    P: new Float32Array(k * k),
    I: new Float32Array(k),
    PByType: Array.from({ length: 5 }, () => new Uint32Array(k * k)),
    IByType: Array.from({ length: 5 }, () => new Uint32Array(k)),
    V: 0,
    Xc: 0
  };
}

export function createGraphCanvas() {
  let stageEl = null;
  let canvasEl = null;
  let ctx = null;
  let tipEl = null;
  let callbacks = {};
  let resizeObserver = null;

  let W = 0;
  let H = 0;
  let D = 1;
  let G = null;
  let graphData = null;
  let T = {};
  let view = 'zoom'; // 'zoom' | 'ring' | 'mat' | 'spatial'
  let cache = {};
  let cam = { x: 0, y: 0, z: 1 };
  let fz = 1;
  let scam = { x: 0, y: 0, z: 1 };
  let sfz = 1;
  let hiddenPillRects = [];
  let hiddenTrayRect = null;
  let rafId = 0;
  let flyRafId = 0;
  let relaxRafId = 0;
  let isRelaxing = false;
  let pulseRafId = 0;
  let pulsePhase = 0;

  let hv = null; // hovered target: { n } | { e } | { c } | { a, b }
  let selectedNodeIdx = null;
  let selectedEdgeIdx = null;
  let focusedClusterIdx = null; // null === Overview (All)
  let lastClusterClick = null;

  let layoutMode = 'force'; // 'force' | 'tree'
  let nodeSizeMetric = 'degree'; // 'degree' | 'uniform'
  let nodeColorMode = 'community'; // 'community' | 'role'
  let nodeScale = 1.0;
  let showAllLabels = false;
  let showClusterHulls = true;

  let baseWeights = {};
  let currentWeights = {};
  let defaultMinEdgeWeight = 0.25;
  let minEdgeWeight = 0.25;
  let isLargeGraph = false;
  let isDenseGraph = false;
  const enabledEdgeTypes = new Set(EDGE_TYPES);

  // Shadow links (Phase 4 blast radius)
  const flaggedNodeIndices = new Set();
  const flaggedEdgeIndices = new Set();
  const flaggedClusterIndices = new Set();
  const flaggedPairKeys = new Set(); // "minC:maxC"
  const flaggedShadowPairs = []; // [{ u, v, edgeIdx, typeIdx }]

  let drag = null;
  let cleanupListeners = null;

  function readTheme() {
    const s = getComputedStyle(document.documentElement);
    const get = (name, fallback) => s.getPropertyValue(name).trim() || fallback;
    T = {
      bg: get('--bg', '#070b14'),
      panel: get('--panel', '#0c1220'),
      border: get('--border', 'rgba(148, 163, 184, 0.16)'),
      tx: get('--text', '#e8eef7'),
      sb: get('--muted', '#8b9bb5'),
      ac: get('--accent', '#38bdf8'),
      amber: get('--amber', '#f59e0b'),
      e: EDGE_TYPES.map((t) => EDGE_COLORS[t]),
      accentRgb: hexToRgb(get('--accent', '#38bdf8'), [56, 189, 248])
    };
    cache = {};
  }

  function hasShadowFlags() {
    return flaggedNodeIndices.size > 0 || flaggedEdgeIndices.size > 0;
  }

  function ensurePulseLoop() {
    if (!hasShadowFlags()) {
      if (pulseRafId) {
        cancelAnimationFrame(pulseRafId);
        pulseRafId = 0;
      }
      pulsePhase = 0;
      return;
    }
    if (pulseRafId) return;
    const step = (now) => {
      if (!hasShadowFlags() || !G) {
        pulseRafId = 0;
        pulsePhase = 0;
        return;
      }
      pulsePhase = 0.5 + 0.5 * Math.sin(now / 190);
      draw();
      pulseRafId = requestAnimationFrame(step);
    };
    pulseRafId = requestAnimationFrame(step);
  }

  function req() {
    if (!rafId) rafId = requestAnimationFrame(draw);
  }

  function cancelFly() {
    if (flyRafId) {
      cancelAnimationFrame(flyRafId);
      flyRafId = 0;
    }
  }

  function stopRelax() {
    if (relaxRafId) {
      cancelAnimationFrame(relaxRafId);
      relaxRafId = 0;
    }
    if (isRelaxing) {
      isRelaxing = false;
      callbacks.onLayoutStateChange?.(false);
    }
  }

  function getClusterColorByIdx(cIdx) {
    if (!G || cIdx < 0 || cIdx >= G.k) return CLUSTER_COLORS[0];
    return G.colors[cIdx] || CLUSTER_COLORS[cIdx % CLUSTER_COLORS.length];
  }

  function getClusterColor(clusterId) {
    if (G) {
      const cIdx = G.clusterIndexById.get(Number(clusterId));
      if (cIdx !== undefined) return getClusterColorByIdx(cIdx);
    }
    const found = (graphData?.clusters || []).find((c) => Number(c.id) === Number(clusterId));
    if (found?.color) return found.color;
    return CLUSTER_COLORS[Math.abs(Number(clusterId) || 0) % CLUSTER_COLORS.length];
  }

  function isEdgeVisible(e) {
    if (!G) return false;
    if (flaggedEdgeIndices.has(e)) return true;
    if (!enabledEdgeTypes.has(EDGE_TYPES[G.et[e]])) return false;
    return G.ew[e] > 0 && G.ew[e] >= minEdgeWeight;
  }

  function agg() {
    if (!G) return;
    const k = G.k;
    const P = new Float32Array(k * k);
    const I = new Float32Array(k);
    const PByType = Array.from({ length: 5 }, () => new Uint32Array(k * k));
    const IByType = Array.from({ length: 5 }, () => new Uint32Array(k));
    let V = 0;
    let Xc = 0;

    for (let e = 0; e < G.E; e += 1) {
      if (!isEdgeVisible(e)) continue;
      V += 1;
      const a = G.cl[G.es[e]];
      const b = G.cl[G.ed[e]];
      const tp = G.et[e];
      if (a === b) {
        I[a] += 1;
        IByType[tp][a] += 1;
      } else {
        P[a * k + b] += 1;
        P[b * k + a] += 1;
        PByType[tp][a * k + b] += 1;
        PByType[tp][b * k + a] += 1;
        Xc += 1;
      }
    }

    G.P = P;
    G.I = I;
    G.PByType = PByType;
    G.IByType = IByType;
    G.V = V;
    G.Xc = Xc;
    callbacks.onVisibleEdgeCountChange?.(V, G.E);
  }

  function computeClusterRadiiAndInitialPositions() {
    if (!G || G.k === 0) return;
    const k = G.k;
    const R = new Float32Array(k);
    const X = new Float32Array(k);
    const Y = new Float32Array(k);

    for (let c = 0; c < k; c += 1) {
      R[c] = Math.max(22, 6.2 * Math.sqrt(Math.max(G.sz[c], 1)));
    }
    const C = new Float32Array(k * k);
    for (let e = 0; e < G.E; e += 1) {
      const a = G.cl[G.es[e]];
      const b = G.cl[G.ed[e]];
      if (a !== b) {
        C[a * k + b] += 1;
        C[b * k + a] += 1;
      }
    }

    for (let c = 0; c < k; c += 1) {
      const a = c * 2.399963229728653;
      const dist = (38 + R[c] * 1.7) * Math.sqrt(c + 1);
      X[c] = Math.cos(a) * dist;
      Y[c] = Math.sin(a) * dist;
    }

    const iters = k > 30 ? 320 : 500;
    for (let it = 0; it < iters; it += 1) {
      const al = 1 - it / (iters + 20);
      for (let a = 0; a < k; a += 1) {
        for (let b = a + 1; b < k; b += 1) {
          let dx = X[b] - X[a];
          let dy = Y[b] - Y[a];
          const d = Math.hypot(dx, dy) || 0.01;
          const mn = R[a] + R[b] + 48;
          let f;
          if (d < mn) {
            f = -(mn - d) * 0.5;
          } else {
            const count = C[a * k + b];
            f = count
              ? Math.min(d - mn, (d - mn) * 0.004 * Math.log1p(count)) * al
              : (-380 * al) / d;
          }
          dx /= d;
          dy /= d;
          X[a] += dx * f;
          Y[a] += dy * f;
          X[b] -= dx * f;
          Y[b] -= dy * f;
        }
      }
      for (let c = 0; c < k; c += 1) {
        X[c] *= 1 - 0.003 * al;
        Y[c] *= 1 - 0.003 * al;
      }
    }

    G.R = R;
    G.X = X;
    G.Y = Y;
    G.pos.fill(0);
    G.posMode.fill(null);
  }

  function place(c) {
    if (!G || (G.pos[c] && G.posMode[c] === layoutMode)) return;
    G.pos[c] = 1;
    G.posMode[c] = layoutMode;

    const m = G.sz[c];
    const s0 = G.st[c];
    const R = G.R[c];
    if (m === 0) return;

    if (m === 1) {
      G.nx[s0] = G.X[c];
      G.ny[s0] = G.Y[c];
      return;
    }

    const seen = new Uint8Array(m);
    const order = [];
    let best = s0;
    for (let i = s0; i < s0 + m; i += 1) {
      if (G.dg[i] > G.dg[best]) best = i;
    }

    if (layoutMode === 'tree') {
      // BFS hierarchical layers using parentId inside cluster when available
      const memberSet = new Set();
      const children = new Map();
      const roots = [];
      for (let i = s0; i < s0 + m; i += 1) memberSet.add(G.nodeByIndex[i].id);
      for (let i = s0; i < s0 + m; i += 1) {
        const node = G.nodeByIndex[i];
        const pid = node.parentId;
        if (!pid || !memberSet.has(pid)) {
          roots.push(i);
        } else {
          if (!children.has(pid)) children.set(pid, []);
          children.get(pid).push(i);
        }
      }
      if (roots.length === 0) roots.push(best);

      const levels = [];
      const queue = roots.map((idx) => ({ idx, depth: 0 }));
      while (queue.length > 0) {
        const { idx, depth } = queue.shift();
        if (seen[idx - s0]) continue;
        seen[idx - s0] = 1;
        if (!levels[depth]) levels[depth] = [];
        levels[depth].push(idx);
        const kids = children.get(G.nodeByIndex[idx].id) || [];
        for (const kid of kids) {
          if (!seen[kid - s0]) queue.push({ idx: kid, depth: depth + 1 });
        }
      }
      for (let i = s0; i < s0 + m; i += 1) {
        if (!seen[i - s0]) {
          const last = Math.max(0, levels.length - 1);
          if (!levels[last]) levels[last] = [];
          levels[last].push(i);
        }
      }

      const depthCount = Math.max(1, levels.length);
      const innerH = R * 1.48;
      const innerW = R * 1.56;
      levels.forEach((lvl, depth) => {
        const ty =
          depthCount === 1
            ? G.Y[c]
            : G.Y[c] - innerH / 2 + (depth / (depthCount - 1)) * innerH;
        const maxChord = Math.max(innerW * 0.4, Math.sqrt(Math.max(0, (R * 0.88) ** 2 - (ty - G.Y[c]) ** 2)) * 1.75);
        lvl.forEach((idx, j) => {
          const tx =
            lvl.length === 1
              ? G.X[c]
              : G.X[c] + (j / (lvl.length - 1) - 0.5) * maxChord;
          G.nx[idx] = tx;
          G.ny[idx] = ty;
        });
      });
      return;
    }

    // Default 'force' view: BFS golden-angle spiral from highest-degree hub node
    const add = (v) => {
      seen[v - s0] = 1;
      order.push(v);
    };
    add(best);
    let h = 0;
    let nxCursor = 0;
    while (order.length < m) {
      if (h >= order.length) {
        while (nxCursor < m && seen[nxCursor]) nxCursor += 1;
        if (nxCursor >= m) break;
        add(s0 + nxCursor);
      }
      const u = order[h++];
      for (let j = G.off[u]; j < G.off[u + 1]; j += 1) {
        const v = G.nb[j];
        if (G.cl[v] === c && !seen[v - s0]) add(v);
      }
    }
    for (let i = 0; i < m; i += 1) {
      const a = i * 2.399963229728653;
      const rr = R * 0.84 * Math.sqrt((i + 0.5) / m);
      G.nx[order[i]] = G.X[c] + Math.cos(a) * rr;
      G.ny[order[i]] = G.Y[c] + Math.sin(a) * rr;
    }
  }

  function cedges(c) {
    if (G.ce[c]) return G.ce[c];
    const list = [];
    for (let e = 0; e < G.E; e += 1) {
      if (G.cl[G.es[e]] === c && G.cl[G.ed[e]] === c) list.push(e);
    }
    G.ce[c] = list;
    return list;
  }

  function getNodeRadiusPx(nodeIdx, z) {
    const base =
      nodeSizeMetric === 'uniform'
        ? 1.9
        : 0.9 + 0.34 * Math.sqrt(Math.max(1, G.dg[nodeIdx] || 1));
    return Math.min(11, Math.max(1.8, base * Math.min(2.6, Math.max(0.75, z * 0.82)) * nodeScale));
  }

  function getNodeFillColor(nodeIdx) {
    if (nodeColorMode === 'role') {
      return getRoleColor(G.nodeByIndex[nodeIdx]?.role);
    }
    return getClusterColorByIdx(G.cl[nodeIdx]);
  }

  function fit() {
    if (!W || !H || !G || G.k === 0) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let c = 0; c < G.k; c += 1) {
      minX = Math.min(minX, G.X[c] - G.R[c]);
      maxX = Math.max(maxX, G.X[c] + G.R[c]);
      minY = Math.min(minY, G.Y[c] - G.R[c]);
      maxY = Math.max(maxY, G.Y[c] + G.R[c]);
    }
    const spanX = Math.max(100, maxX - minX);
    const spanY = Math.max(100, maxY - minY);
    cam.x = (minX + maxX) * 0.5;
    cam.y = (minY + maxY) * 0.5;
    cam.z = fz = Math.min(W / spanX, (H - 56) / spanY) * 0.8;
  }

  function fly(tx, ty, tz, durationMs = 450) {
    cancelFly();
    const s = { ...cam };
    const t0 = performance.now();
    const safeTz = Math.max(fz * 0.65, Math.min(fz * 400, tz));
    const step = (now) => {
      const u = Math.min(1, (now - t0) / durationMs);
      const ease = 1 - (1 - u) ** 3;
      cam.x = s.x + (tx - s.x) * ease;
      cam.y = s.y + (ty - s.y) * ease;
      cam.z = s.z * (safeTz / s.z) ** ease;
      draw();
      if (u < 1) {
        flyRafId = requestAnimationFrame(step);
      } else {
        flyRafId = 0;
      }
    };
    flyRafId = requestAnimationFrame(step);
  }

  function zoomAt(factor, px, py) {
    if (!G || !W || !H) return;
    cancelFly();
    const nextZ = Math.max(fz * 0.65, Math.min(fz * 400, cam.z * factor));
    const wx = (px - W / 2) / cam.z + cam.x;
    const wy = (py - H / 2) / cam.z + cam.y;
    cam.z = nextZ;
    cam.x = wx - (px - W / 2) / nextZ;
    cam.y = wy - (py - H / 2) / nextZ;
    req();
  }

  function openClusterInZoom(cIdx, { syncTab = true } = {}) {
    if (!G || cIdx === null || cIdx === undefined || cIdx < 0 || cIdx >= G.k) return;
    focusedClusterIdx = cIdx;
    if (view !== 'zoom') {
      setView('zoom', { silentTab: true });
    }
    const targetZ = Math.min(W, H) * 0.36 / Math.max(10, G.R[cIdx]);
    fly(G.X[cIdx], G.Y[cIdx], targetZ);
    if (syncTab) {
      callbacks.onClusterTabSync?.(G.clusterByIndex[cIdx].id);
    }
  }

  function serializeNodePayload(nodeIdx) {
    const raw = G.nodeByIndex[nodeIdx];
    const cIdx = G.cl[nodeIdx];
    return {
      ...raw,
      clusterId: G.clusterByIndex[cIdx]?.id ?? raw.clusterId ?? 0,
      parentId: raw.parentId ?? null
    };
  }

  function serializeEdgePayload(edgeIdx) {
    const raw = G.edgeByIndex[edgeIdx];
    const u = G.es[edgeIdx];
    const v = G.ed[edgeIdx];
    const tp = G.et[edgeIdx];
    return {
      data: {
        ...raw,
        type: EDGE_TYPES[tp] || raw.type,
        weight: Math.round(G.ew[edgeIdx] * 10000) / 10000,
        sourceClusterId: G.clusterByIndex[G.cl[u]]?.id ?? raw.sourceClusterId,
        targetClusterId: G.clusterByIndex[G.cl[v]]?.id ?? raw.targetClusterId,
        crossCluster: G.cl[u] !== G.cl[v]
      },
      source: serializeNodePayload(u),
      target: serializeNodePayload(v)
    };
  }

  function drawZoom() {
    const k = G.k;
    const z = cam.z;
    const sx = (c) => (G.X[c] - cam.x) * z + W / 2;
    const sy = (c) => (G.Y[c] - cam.y) * z + H / 2;
    const nxScr = (i) => (G.nx[i] - cam.x) * z + W / 2;
    const nyScr = (i) => (G.ny[i] - cam.y) * z + H / 2;

    // Cross-cluster aggregate edges
    ctx.lineCap = 'round';
    for (let a = 0; a < k; a += 1) {
      for (let b = a + 1; b < k; b += 1) {
        const w = G.P[a * k + b];
        if (!w) continue;
        const isPairFocused =
          focusedClusterIdx === null || focusedClusterIdx === a || focusedClusterIdx === b;
        const hasEvt = G.PByType[2][a * k + b] > 0;
        const hasDat = G.PByType[3][a * k + b] > 0;
        const baseAlpha = 0.42 * Math.min(1, 2.5 / Math.max(0.6, z / fz));
        ctx.strokeStyle = hasEvt ? T.e[2] : hasDat ? T.e[3] : T.sb;
        ctx.globalAlpha = isPairFocused ? baseAlpha : baseAlpha * 0.22;
        ctx.lineWidth = Math.min(8, 0.7 + Math.sqrt(w) * 0.34);
        ctx.beginPath();
        ctx.moveTo(sx(a), sy(a));
        ctx.lineTo(sx(b), sy(b));
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    // Draw flagged cross-cluster shadow links (pulsing amber dashed)
    if (flaggedShadowPairs.length > 0) {
      const alpha = 0.52 + 0.46 * pulsePhase;
      ctx.save();
      ctx.strokeStyle = T.amber;
      ctx.globalAlpha = alpha;
      ctx.lineWidth = 2 + 1.6 * pulsePhase;
      ctx.setLineDash([7, 4]);
      ctx.beginPath();
      for (const item of flaggedShadowPairs) {
        const cu = G.cl[item.u];
        const cv = G.cl[item.v];
        const srU = G.R[cu] * z;
        const srV = G.R[cv] * z;
        if (srU > EXPAND_RADIUS_PX) place(cu);
        if (srV > EXPAND_RADIUS_PX) place(cv);
        const x1 = srU > EXPAND_RADIUS_PX ? nxScr(item.u) : sx(cu);
        const y1 = srU > EXPAND_RADIUS_PX ? nyScr(item.u) : sy(cu);
        const x2 = srV > EXPAND_RADIUS_PX ? nxScr(item.v) : sx(cv);
        const y2 = srV > EXPAND_RADIUS_PX ? nyScr(item.v) : sy(cv);
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
      }
      ctx.stroke();
      ctx.restore();
    }

    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';

    for (let c = 0; c < k; c += 1) {
      const X = sx(c);
      const Y = sy(c);
      const sr = G.R[c] * z;
      if (X + sr + 32 < 0 || Y + sr + 32 < 0 || X - sr - 32 > W || Y - sr - 32 > H) continue;

      const color = getClusterColorByIdx(c);
      const isFocused = focusedClusterIdx === null || focusedClusterIdx === c;
      const isFlaggedCluster = flaggedClusterIndices.has(c);
      const dimAlpha = isFocused ? 1 : 0.28;

      if (sr <= EXPAND_RADIUS_PX) {
        // Collapsed disc overview
        if (isFlaggedCluster) {
          ctx.save();
          ctx.strokeStyle = T.amber;
          ctx.globalAlpha = 0.45 + 0.5 * pulsePhase;
          ctx.lineWidth = 3 + 3 * pulsePhase;
          ctx.beginPath();
          ctx.arc(X, Y, Math.max(4, sr) + 5 + 3 * pulsePhase, 0, TAU);
          ctx.stroke();
          ctx.restore();
        }
        ctx.globalAlpha = dimAlpha;
        ctx.fillStyle = rgba(color, 0.86);
        ctx.beginPath();
        ctx.arc(X, Y, Math.max(3, sr), 0, TAU);
        ctx.fill();
        if (focusedClusterIdx === c) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2.2;
          ctx.stroke();
        }
        if (sr > 16) {
          ctx.fillStyle = '#070b14';
          ctx.fillText(G.tagLabels[c], X, Y + 4);
          if (sr > 34) {
            ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
            ctx.fillText(fmt(G.sz[c]), X, Y + 17);
            ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          }
          if (sr > 50 || showAllLabels) {
            const nameLbl = G.nm[c];
            const nw = ctx.measureText(nameLbl).width;
            ctx.fillStyle = 'rgba(7, 11, 20, 0.82)';
            ctx.fillRect(X - nw / 2 - 4, Y + sr + 4, nw + 8, 14);
            ctx.fillStyle = T.tx;
            ctx.fillText(nameLbl, X, Y + sr + 14);
          }
        }
        ctx.globalAlpha = 1;
        continue;
      }

      // Expanded cluster: place nodes lazily
      place(c);
      ctx.globalAlpha = dimAlpha;

      if (showClusterHulls) {
        ctx.fillStyle = rgba(color, isFocused ? 0.08 : 0.04);
        ctx.strokeStyle = isFlaggedCluster
          ? rgba(T.amber, 0.55 + 0.4 * pulsePhase)
          : rgba(color, focusedClusterIdx === c ? 0.72 : 0.48);
        ctx.lineWidth = isFlaggedCluster ? 2.2 + pulsePhase : focusedClusterIdx === c ? 1.8 : 1.15;
        ctx.beginPath();
        ctx.arc(X, Y, sr, 0, TAU);
        ctx.fill();
        ctx.stroke();
      } else if (isFlaggedCluster) {
        ctx.strokeStyle = rgba(T.amber, 0.55 + 0.4 * pulsePhase);
        ctx.lineWidth = 2 + pulsePhase;
        ctx.beginPath();
        ctx.arc(X, Y, sr, 0, TAU);
        ctx.stroke();
      }

      // Intra-cluster edges grouped by type
      if (sr > INTRA_EDGE_RADIUS_PX) {
        const L = cedges(c);
        let drawn = 0;
        ctx.lineWidth = 0.85;
        ctx.globalAlpha = isFocused ? 0.34 : 0.1;
        for (let t = 0; t < 5; t += 1) {
          if (!enabledEdgeTypes.has(EDGE_TYPES[t])) continue;
          ctx.strokeStyle = T.e[t];
          ctx.beginPath();
          for (let j = 0; j < L.length && drawn < 9000; j += 1) {
            const e = L[j];
            if (G.et[e] !== t || G.ew[e] < minEdgeWeight) continue;
            drawn += 1;
            const a = G.es[e];
            const b = G.ed[e];
            ctx.moveTo(nxScr(a), nyScr(a));
            ctx.lineTo(nxScr(b), nyScr(b));
          }
          ctx.stroke();
        }
        ctx.globalAlpha = dimAlpha;

        // Emphasize selected edge if inside this cluster
        if (selectedEdgeIdx !== null && G.cl[G.es[selectedEdgeIdx]] === c && G.cl[G.ed[selectedEdgeIdx]] === c) {
          const u = G.es[selectedEdgeIdx];
          const v = G.ed[selectedEdgeIdx];
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2.6;
          ctx.globalAlpha = 1;
          ctx.beginPath();
          ctx.moveTo(nxScr(u), nyScr(u));
          ctx.lineTo(nxScr(v), nyScr(v));
          ctx.stroke();
          ctx.globalAlpha = dimAlpha;
        }
      }

      // Nodes
      for (let i = G.st[c]; i < G.st[c + 1]; i += 1) {
        const px = nxScr(i);
        const py = nyScr(i);
        if (px < -14 || py < -14 || px > W + 14 || py > H + 14) continue;
        const rPx = getNodeRadiusPx(i, z);
        const isFlagged = flaggedNodeIndices.has(i);
        const isSel = selectedNodeIdx === i;

        if (isFlagged) {
          ctx.save();
          ctx.strokeStyle = T.amber;
          ctx.globalAlpha = 0.5 + 0.5 * pulsePhase;
          ctx.lineWidth = 2.5 + 2.5 * pulsePhase;
          ctx.beginPath();
          ctx.arc(px, py, rPx + 4 + 3 * pulsePhase, 0, TAU);
          ctx.stroke();
          ctx.restore();
        }

        ctx.fillStyle = getNodeFillColor(i);
        ctx.beginPath();
        ctx.arc(px, py, rPx, 0, TAU);
        ctx.fill();

        if (isSel) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2.6;
          ctx.beginPath();
          ctx.arc(px, py, rPx + 3, 0, TAU);
          ctx.stroke();
        } else if (!G.nodeByIndex[i]?.isVisible) {
          ctx.strokeStyle = T.tx;
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        if (showAllLabels || isSel || isFlagged || (hv && hv.n === i)) {
          const lbl = shortLabel(G.nodeByIndex[i]);
          ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          const tw = ctx.measureText(lbl).width;
          ctx.fillStyle = 'rgba(7, 11, 20, 0.85)';
          ctx.fillRect(px - tw / 2 - 3, py + rPx + 4, tw + 6, 13);
          ctx.fillStyle = isFlagged ? '#fcd34d' : T.tx;
          ctx.fillText(lbl, px, py + rPx + 14);
        }
      }

      // Cluster title pill above expanded circle
      const title = `${G.tagLabels[c]} · ${G.nm[c]}`;
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      const tw = ctx.measureText(title).width;
      const ly = Y - sr - 10;
      ctx.fillStyle = 'rgba(9, 14, 26, 0.9)';
      ctx.strokeStyle = isFlaggedCluster ? T.amber : rgba(color, 0.72);
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(X - tw / 2 - 8, ly - 11, tw + 16, 18, 5);
      } else {
        ctx.rect(X - tw / 2 - 8, ly - 11, tw + 16, 18);
      }
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = T.tx;
      ctx.fillText(title, X, ly + 2);
      ctx.globalAlpha = 1;
    }

    // Hover ring
    if (hv && hv.n != null) {
      const i = hv.n;
      const px = nxScr(i);
      const py = nyScr(i);
      ctx.strokeStyle = T.tx;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, getNodeRadiusPx(i, z) + 4, 0, TAU);
      ctx.stroke();
    } else if (hv && hv.e != null) {
      const u = G.es[hv.e];
      const v = G.ed[hv.e];
      ctx.strokeStyle = T.e[G.et[hv.e]];
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(nxScr(u), nyScr(u));
      ctx.lineTo(nxScr(v), nyScr(v));
      ctx.stroke();
    } else if (hv && hv.c != null) {
      ctx.strokeStyle = T.tx;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sx(hv.c), sy(hv.c), Math.max(4, G.R[hv.c] * z) + 4, 0, TAU);
      ctx.stroke();
    }
  }

  function ringGeo() {
    const gap = Math.min(0.032, 0.02 + (G.k <= 6 ? 0.01 : 0));
    const totalGap = G.k * gap;
    const step = (TAU - totalGap) / Math.max(1, G.n);
    const R0 = Math.max(80, Math.min(W, H - 56) / 2 - 58);
    const cs = [];
    const ce = [];
    for (let c = 0; c < G.k; c += 1) {
      const s = c * gap + G.st[c] * step - HALF_PI;
      cs.push(s);
      ce.push(s + G.sz[c] * step);
    }
    return { gp: gap, step, R0, cs, ce, cx: W / 2, cy: H / 2 + 24 };
  }

  function ringEdges(targetCtx, g, alpha, filterFn, lineWidth) {
    const { R0, cx, cy, gp, step } = g;
    targetCtx.lineWidth = lineWidth;
    targetCtx.globalAlpha = alpha;
    const pt = (i) => {
      const a = G.cl[i] * gp + i * step - HALF_PI;
      return [cx + R0 * Math.cos(a), cy + R0 * Math.sin(a)];
    };
    for (let t = 0; t < 5; t += 1) {
      if (!enabledEdgeTypes.has(EDGE_TYPES[t])) continue;
      targetCtx.strokeStyle = T.e[t];
      targetCtx.beginPath();
      for (let e = 0; e < G.E; e += 1) {
        if (G.et[e] !== t || !isEdgeVisible(e) || !filterFn(e)) continue;
        const a = pt(G.es[e]);
        const b = pt(G.ed[e]);
        const same = G.cl[G.es[e]] === G.cl[G.ed[e]];
        const pull = same ? 0.68 : 0.12;
        targetCtx.moveTo(a[0], a[1]);
        targetCtx.quadraticCurveTo(
          cx + ((a[0] + b[0]) * 0.5 - cx) * pull,
          cy + ((a[1] + b[1]) * 0.5 - cy) * pull,
          b[0],
          b[1]
        );
      }
      targetCtx.stroke();
    }
    targetCtx.globalAlpha = 1;
  }

  function drawRing() {
    const g = ringGeo();
    if (!cache.ring) {
      const off = document.createElement('canvas');
      off.width = Math.max(1, Math.round(W * D));
      off.height = Math.max(1, Math.round(H * D));
      const octx = off.getContext('2d');
      octx.setTransform(D, 0, 0, D, 0, 0);
      ringEdges(octx, g, 0.14, () => true, 0.75);
      cache.ring = off;
    }

    const activeC = hv?.c != null ? hv.c : focusedClusterIdx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = activeC !== null ? 0.16 : 1;
    ctx.drawImage(cache.ring, 0, 0);
    ctx.globalAlpha = 1;
    ctx.setTransform(D, 0, 0, D, 0, 0);

    if (activeC !== null) {
      ringEdges(
        ctx,
        g,
        0.66,
        (e) => G.cl[G.es[e]] === activeC || G.cl[G.ed[e]] === activeC,
        1.1
      );
    }

    // Pulsing amber chords & ring node markers for flagged shadow links
    if (flaggedShadowPairs.length > 0) {
      const pt = (i) => {
        const a = G.cl[i] * g.gp + i * g.step - HALF_PI;
        return [g.cx + g.R0 * Math.cos(a), g.cy + g.R0 * Math.sin(a)];
      };
      ctx.save();
      ctx.strokeStyle = T.amber;
      ctx.lineWidth = 1.8 + 1.5 * pulsePhase;
      ctx.globalAlpha = 0.52 + 0.45 * pulsePhase;
      ctx.beginPath();
      for (const item of flaggedShadowPairs) {
        const a = pt(item.u);
        const b = pt(item.v);
        ctx.moveTo(a[0], a[1]);
        ctx.quadraticCurveTo(
          g.cx + ((a[0] + b[0]) * 0.5 - g.cx) * 0.12,
          g.cy + ((a[1] + b[1]) * 0.5 - g.cy) * 0.12,
          b[0],
          b[1]
        );
      }
      ctx.stroke();
      ctx.fillStyle = T.amber;
      for (const ni of flaggedNodeIndices) {
        const [px, py] = pt(ni);
        ctx.beginPath();
        ctx.arc(px, py, 3.2 + 1.8 * pulsePhase, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    ctx.lineCap = 'butt';
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';

    for (let c = 0; c < G.k; c += 1) {
      const isHighlighted = activeC === c;
      const isFlagged = flaggedClusterIndices.has(c);

      if (isFlagged) {
        ctx.save();
        ctx.strokeStyle = T.amber;
        ctx.globalAlpha = 0.45 + 0.5 * pulsePhase;
        ctx.lineWidth = 14 + 4 * pulsePhase;
        ctx.beginPath();
        ctx.arc(g.cx, g.cy, g.R0 + 10, g.cs[c], g.ce[c]);
        ctx.stroke();
        ctx.restore();
      }

      ctx.strokeStyle = getClusterColorByIdx(c);
      ctx.globalAlpha = activeC === null || isHighlighted || isFlagged ? 1 : 0.36;
      ctx.lineWidth = isHighlighted ? 12 : 8;
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, g.R0 + 10, g.cs[c], g.ce[c]);
      ctx.stroke();

      if ((g.ce[c] - g.cs[c]) * g.R0 > 24 || isHighlighted) {
        const m = (g.cs[c] + g.ce[c]) * 0.5;
        ctx.fillStyle = isFlagged ? '#fcd34d' : T.tx;
        const lx = g.cx + (g.R0 + 30) * Math.cos(m);
        const ly = g.cy + (g.R0 + 30) * Math.sin(m) + 4;
        ctx.fillText(G.tagLabels[c], lx, ly);
      }
    }
    ctx.globalAlpha = 1;
  }

  function mGeo() {
    const S = Math.max(120, Math.floor(Math.min(W, H) - 122));
    return { S, ox: Math.round((W - S) / 2), oy: Math.round((H - S) / 2) + 26 };
  }

  function drawMatrix() {
    const { S, ox, oy } = mGeo();
    const n = G.n;
    if (n === 0) return;

    if (!cache.mat) {
      const acc = new Uint16Array(S * S);
      let mx = 1;
      for (let e = 0; e < G.E; e += 1) {
        if (!isEdgeVisible(e)) continue;
        const i = Math.min(S - 1, Math.floor((G.es[e] * S) / n));
        const j = Math.min(S - 1, Math.floor((G.ed[e] * S) / n));
        const u = ++acc[i * S + j];
        const v = ++acc[j * S + i];
        if (u > mx) mx = u;
        if (v > mx) mx = v;
      }
      const off = document.createElement('canvas');
      off.width = S;
      off.height = S;
      const c2 = off.getContext('2d');
      const im = c2.createImageData(S, S);
      const [cr, cg, cb] = T.accentRgb;
      for (let i = 0; i < S * S; i += 1) {
        const val = acc[i];
        if (!val) continue;
        const a = Math.min(1, Math.pow(val / mx, 0.45) * 1.25);
        im.data[4 * i] = cr;
        im.data[4 * i + 1] = cg;
        im.data[4 * i + 2] = cb;
        im.data[4 * i + 3] = Math.round(a * 255);
      }
      c2.putImageData(im, 0, 0);
      cache.mat = off;
    }

    ctx.fillStyle = T.bg;
    ctx.fillRect(ox, oy, S, S);
    ctx.drawImage(cache.mat, ox, oy);

    // Subtle colored tint markers on off-diagonal blocks with eventBinding / dataBinding ties
    for (let a = 0; a < G.k; a += 1) {
      for (let b = 0; b < G.k; b += 1) {
        if (a === b) continue;
        const evtCount = G.PByType[2][a * G.k + b];
        const datCount = G.PByType[3][a * G.k + b];
        if (!evtCount && !datCount) continue;
        const px = ox + (G.st[b] / n) * S;
        const py = oy + (G.st[a] / n) * S;
        const pw = (G.sz[b] / n) * S;
        const ph = (G.sz[a] / n) * S;
        ctx.fillStyle = evtCount > 0 ? rgba(T.e[2], 0.14) : rgba(T.e[3], 0.14);
        ctx.fillRect(px, py, pw, ph);
        if (pw >= 8 && ph >= 8) {
          ctx.fillStyle = evtCount > 0 ? T.e[2] : T.e[3];
          ctx.beginPath();
          ctx.arc(px + pw - 4, py + 4, 2.2, 0, TAU);
          ctx.fill();
        }
      }
    }

    // Highlight focused Cluster Tab row/col/diagonal block
    if (focusedClusterIdx !== null && focusedClusterIdx >= 0 && focusedClusterIdx < G.k) {
      const f = focusedClusterIdx;
      const p0 = (G.st[f] / n) * S;
      const span = (G.sz[f] / n) * S;
      const fc = getClusterColorByIdx(f);
      ctx.fillStyle = rgba(fc, 0.08);
      ctx.fillRect(ox, oy + p0, S, span);
      ctx.fillRect(ox + p0, oy, span, S);
      ctx.strokeStyle = fc;
      ctx.lineWidth = 1.8;
      ctx.strokeRect(ox + p0, oy + p0, span, span);
    }

    // Cluster grid lines
    ctx.strokeStyle = T.sb;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.24;
    ctx.beginPath();
    for (let c = 0; c <= G.k; c += 1) {
      const pos = (G.st[c] / n) * S;
      ctx.moveTo(ox + pos, oy);
      ctx.lineTo(ox + pos, oy + S);
      ctx.moveTo(ox, oy + pos);
      ctx.lineTo(ox + S, oy + pos);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Outer frame
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.strokeRect(ox + 0.5, oy + 0.5, S, S);

    // Axis labels (column top + row left)
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    for (let c = 0; c < G.k; c += 1) {
      const span = (G.sz[c] / n) * S;
      if (span < 18) continue;
      const center = (G.st[c] + G.sz[c] * 0.5) / n * S;
      ctx.fillStyle = focusedClusterIdx === c ? '#ffffff' : flaggedClusterIndices.has(c) ? '#fcd34d' : T.tx;
      ctx.textAlign = 'center';
      ctx.fillText(G.tagLabels[c], ox + center, oy - 7);
      ctx.textAlign = 'right';
      ctx.fillText(G.tagLabels[c], ox - 7, oy + center + 3);
    }

    // Pulsing amber highlights on flagged shadow blocks / cells
    if (flaggedClusterIndices.size > 0 || flaggedPairKeys.size > 0) {
      ctx.save();
      ctx.strokeStyle = T.amber;
      ctx.globalAlpha = 0.5 + 0.5 * pulsePhase;
      ctx.lineWidth = 2 + 1.4 * pulsePhase;
      for (const c of flaggedClusterIndices) {
        const p0 = (G.st[c] / n) * S;
        const span = (G.sz[c] / n) * S;
        ctx.strokeRect(ox + p0, oy + p0, span, span);
      }
      ctx.fillStyle = rgba(T.amber, 0.16 + 0.16 * pulsePhase);
      for (const key of flaggedPairKeys) {
        const [a, b] = key.split(':').map(Number);
        const px = ox + (G.st[b] / n) * S;
        const py = oy + (G.st[a] / n) * S;
        const pw = (G.sz[b] / n) * S;
        const ph = (G.sz[a] / n) * S;
        ctx.fillRect(px, py, pw, ph);
        ctx.strokeRect(px, py, pw, ph);
        if (a !== b) {
          const px2 = ox + (G.st[a] / n) * S;
          const py2 = oy + (G.st[b] / n) * S;
          ctx.fillRect(px2, py2, ph, pw);
          ctx.strokeRect(px2, py2, ph, pw);
        }
      }
      ctx.restore();
    }

    // Hover highlight cell + guide bands
    if (hv && hv.a != null && hv.b != null) {
      const py = oy + (G.st[hv.a] / n) * S;
      const px = ox + (G.st[hv.b] / n) * S;
      const ph = (G.sz[hv.a] / n) * S;
      const pw = (G.sz[hv.b] / n) * S;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      ctx.fillRect(ox, py, S, ph);
      ctx.fillRect(px, oy, pw, S);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.strokeRect(px, py, pw, ph);
    }
  }

  function fitSpatial() {
    if (!W || !H || !G) return;
    const pb = G.pageBounds;
    const topPad = W < 1080 ? 96 : 68;
    const bottomPad = G.hiddenNodeIndices.length > 0 ? 114 : 62;
    const sidePad = 36;
    const availW = Math.max(120, W - sidePad * 2);
    const availH = Math.max(120, H - topPad - bottomPad);
    scam.z = sfz = Math.min(availW / pb.width, availH / pb.height);
    scam.x = (pb.minX + pb.maxX) * 0.5;
    const centerScreenY = topPad + availH * 0.5;
    scam.y = (pb.minY + pb.maxY) * 0.5 - (centerScreenY - H * 0.5) / scam.z;
  }

  function flySpatial(tx, ty, tz, durationMs = 420) {
    cancelFly();
    const s = { ...scam };
    const t0 = performance.now();
    const safeTz = Math.max(sfz * 0.4, Math.min(sfz * 25, tz));
    const step = (now) => {
      const u = Math.min(1, (now - t0) / durationMs);
      const ease = 1 - (1 - u) ** 3;
      scam.x = s.x + (tx - s.x) * ease;
      scam.y = s.y + (ty - s.y) * ease;
      scam.z = s.z * (safeTz / s.z) ** ease;
      draw();
      if (u < 1) {
        flyRafId = requestAnimationFrame(step);
      } else {
        flyRafId = 0;
      }
    };
    flyRafId = requestAnimationFrame(step);
  }

  function fitSpatialCluster(cIdx) {
    if (!G || !W || !H) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let found = 0;
    for (let i = G.st[cIdx]; i < G.st[cIdx + 1]; i += 1) {
      const box = G.spatialBoxByNodeIdx.get(i);
      if (!box) continue;
      found += 1;
      if (box.x < minX) minX = box.x;
      if (box.y < minY) minY = box.y;
      if (box.x + box.w > maxX) maxX = box.x + box.w;
      if (box.y + box.h > maxY) maxY = box.y + box.h;
    }
    if (found === 0) {
      const prev = { ...scam };
      fitSpatial();
      const target = { ...scam };
      scam = prev;
      flySpatial(target.x, target.y, target.z);
      return;
    }
    const topPad = W < 1080 ? 104 : 76;
    const bottomPad = G.hiddenNodeIndices.length > 0 ? 116 : 70;
    const availW = Math.max(120, W - 96);
    const availH = Math.max(120, H - topPad - bottomPad);
    const bw = Math.max(60, maxX - minX);
    const bh = Math.max(60, maxY - minY);
    const tz = Math.min(availW / bw, availH / bh) * 0.88;
    const tx = (minX + maxX) * 0.5;
    const centerScreenY = topPad + availH * 0.5;
    const ty = (minY + maxY) * 0.5 - (centerScreenY - H * 0.5) / tz;
    flySpatial(tx, ty, tz);
  }

  function zoomSpatialAt(factor, px, py) {
    if (!G || !W || !H) return;
    cancelFly();
    const nextZ = Math.max(sfz * 0.4, Math.min(sfz * 25, scam.z * factor));
    const wx = (px - W / 2) / scam.z + scam.x;
    const wy = (py - H / 2) / scam.z + scam.y;
    scam.z = nextZ;
    scam.x = wx - (px - W / 2) / nextZ;
    scam.y = wy - (py - H / 2) / nextZ;
    req();
  }

  function drawCurvedArrow(targetCtx, x1, y1, x2, y2, color, alpha, lineWidth, dashed = false) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) return;
    const nx = -dy / dist;
    const ny = dx / dist;
    const curveOffset = Math.min(68, Math.max(18, dist * 0.22));
    const cx = (x1 + x2) * 0.5 + nx * curveOffset;
    const cy = (y1 + y2) * 0.5 + ny * curveOffset;

    targetCtx.save();
    targetCtx.strokeStyle = color;
    targetCtx.fillStyle = color;
    targetCtx.globalAlpha = alpha;
    targetCtx.lineWidth = lineWidth;
    if (dashed) targetCtx.setLineDash([7, 4]);
    targetCtx.beginPath();
    targetCtx.moveTo(x1, y1);
    targetCtx.quadraticCurveTo(cx, cy, x2, y2);
    targetCtx.stroke();

    targetCtx.setLineDash([]);
    const tx = x2 - cx;
    const ty = y2 - cy;
    const ang = Math.atan2(ty, tx);
    const head = Math.max(6, lineWidth * 3.1);
    targetCtx.beginPath();
    targetCtx.moveTo(x2, y2);
    targetCtx.lineTo(x2 - head * Math.cos(ang - 0.42), y2 - head * Math.sin(ang - 0.42));
    targetCtx.lineTo(x2 - head * Math.cos(ang + 0.42), y2 - head * Math.sin(ang + 0.42));
    targetCtx.closePath();
    targetCtx.fill();
    targetCtx.restore();
  }

  function drawSpatial() {
    hiddenPillRects = [];
    hiddenTrayRect = null;

    const sx = (wx) => (wx - scam.x) * scam.z + W / 2;
    const sy = (wy) => (wy - scam.y) * scam.z + H / 2;
    const pb = G.pageBounds;

    // Subtle page extent backdrop
    ctx.fillStyle = 'rgba(12, 18, 32, 0.56)';
    ctx.fillRect(sx(pb.minX), sy(pb.minY), pb.width * scam.z, pb.height * scam.z);

    // Every visible node's real v2 bounds (largest containers first)
    ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'left';

    for (const box of G.spatialVisibleIndices) {
      const i = box.idx;
      const rx = sx(box.x);
      const ry = sy(box.y);
      const rw = Math.max(1.5, box.w * scam.z);
      const rh = Math.max(1.5, box.h * scam.z);
      if (rx + rw < -12 || ry + rh < -12 || rx > W + 12 || ry > H + 12) continue;

      const cIdx = G.cl[i];
      const baseColor = getNodeFillColor(i);
      const isFocusedCluster = focusedClusterIdx === null || focusedClusterIdx === cIdx;
      const isFlagged = flaggedNodeIndices.has(i);
      const isSel = selectedNodeIdx === i;
      const isHov = hv?.n === i;

      if (isFlagged) {
        ctx.fillStyle = rgba(T.amber, 0.16 + 0.18 * pulsePhase);
        ctx.strokeStyle = rgba(T.amber, 0.6 + 0.4 * pulsePhase);
        ctx.lineWidth = 2 + 1.6 * pulsePhase;
      } else if (isSel) {
        ctx.fillStyle = rgba(baseColor, 0.28);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.2;
      } else if (isHov) {
        ctx.fillStyle = rgba(baseColor, 0.22);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.6;
      } else if (!isFocusedCluster) {
        ctx.fillStyle = rgba(baseColor, 0.015);
        ctx.strokeStyle = rgba(baseColor, 0.12);
        ctx.lineWidth = 0.75;
      } else {
        ctx.fillStyle = rgba(baseColor, focusedClusterIdx !== null ? 0.15 : 0.09);
        ctx.strokeStyle = rgba(baseColor, focusedClusterIdx !== null ? 0.88 : 0.62);
        ctx.lineWidth = focusedClusterIdx !== null ? 1.45 : 1;
      }

      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);

      if ((showAllLabels || isSel || isHov || isFlagged) && rw >= 42 && rh >= 16) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(rx + 2, ry + 1, rw - 4, rh - 2);
        ctx.clip();
        ctx.fillStyle = isFlagged ? '#fcd34d' : isSel || isHov ? '#ffffff' : rgba(T.tx, 0.88);
        ctx.fillText(shortLabel(G.nodeByIndex[i]), rx + 4, ry + 11);
        ctx.restore();
      }
    }

    // 1px dashed outline marking meta.viewport (0, 0, vp.w, vp.h)
    const vpX = sx(0);
    const vpY = sy(0);
    const vpW = G.viewport.w * scam.z;
    const vpH = G.viewport.h * scam.z;
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.78)';
    ctx.lineWidth = 1;
    ctx.strokeRect(vpX + 0.5, vpY + 0.5, vpW, vpH);
    ctx.setLineDash([]);
    const vpLabel = `viewport ${G.viewport.w}×${G.viewport.h}`;
    const vpLw = ctx.measureText(vpLabel).width;
    ctx.fillStyle = 'rgba(9, 14, 26, 0.9)';
    ctx.fillRect(vpX + 4, Math.max(48, vpY - 17), vpLw + 10, 15);
    ctx.fillStyle = 'rgba(226, 232, 240, 0.9)';
    ctx.fillText(vpLabel, vpX + 9, Math.max(59, vpY - 6));
    ctx.restore();

    // Offscreen / Hidden tray at bottom of canvas
    const pillCenterByNodeIdx = new Map();
    if (G.hiddenNodeIndices.length > 0) {
      const trayH = 38;
      const trayX = 20;
      const trayW = Math.max(240, W - 96);
      const trayY = H - 54 - trayH;
      hiddenTrayRect = { x: trayX, y: trayY, w: trayW, h: trayH };

      ctx.save();
      ctx.fillStyle = 'rgba(9, 14, 26, 0.92)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') ctx.roundRect(trayX, trayY, trayW, trayH, 9);
      else ctx.rect(trayX, trayY, trayW, trayH);
      ctx.fill();
      ctx.stroke();

      ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'left';
      const headLabel = `Offscreen / Hidden (${G.hiddenNodeIndices.length})`;
      ctx.fillStyle = T.sb;
      ctx.fillText(headLabel, trayX + 12, trayY + 23);

      let cursorX = trayX + ctx.measureText(headLabel).width + 24;
      const pillY = trayY + 7;
      const pillH = 24;
      const maxX = trayX + trayW - 10;
      let shownCount = 0;

      // Order pills so focused cluster shows first; in Overview interleave round-robin
      // across all clusters so every clusterId's color is visible instead of only C0.
      let orderedHidden = G.hiddenNodeIndices;
      if (focusedClusterIdx !== null) {
        const active = [];
        const other = [];
        for (const ni of G.hiddenNodeIndices) {
          if (G.cl[ni] === focusedClusterIdx) active.push(ni);
          else other.push(ni);
        }
        orderedHidden = active.concat(other);
      } else {
        const buckets = Array.from({ length: G.k }, () => []);
        for (const ni of G.hiddenNodeIndices) {
          const cid = G.cl[ni];
          if (buckets[cid]) buckets[cid].push(ni);
        }
        const interleaved = [];
        let round = 0;
        while (interleaved.length < G.hiddenNodeIndices.length) {
          let pushed = false;
          for (let c = 0; c < G.k; c += 1) {
            if (round < buckets[c].length) {
              interleaved.push(buckets[c][round]);
              pushed = true;
            }
          }
          if (!pushed) break;
          round += 1;
        }
        orderedHidden = interleaved;
      }

      for (const ni of orderedHidden) {
        const node = G.nodeByIndex[ni];
        const cIdx = G.cl[ni];
        const isFlagged = flaggedNodeIndices.has(ni);
        const isSel = selectedNodeIdx === ni;
        const isHov = hv?.n === ni;
        const isFocused = focusedClusterIdx === null || focusedClusterIdx === cIdx;
        const pillText = `${G.tagLabels[cIdx]} · ${shortLabel(node)}`;
        const tw = ctx.measureText(pillText).width;
        const pw = Math.min(200, Math.ceil(tw + 20));
        if (cursorX + pw > maxX - 58 && shownCount > 0) break;
        if (cursorX + pw > maxX) break;

        const color = getClusterColorByIdx(cIdx);
        ctx.fillStyle = isFlagged
          ? rgba(T.amber, 0.22 + 0.16 * pulsePhase)
          : isSel || isHov
            ? rgba(color, 0.32)
            : rgba(color, focusedClusterIdx !== null ? (isFocused ? 0.22 : 0.04) : 0.16);
        ctx.strokeStyle = isFlagged
          ? rgba(T.amber, 0.72 + 0.28 * pulsePhase)
          : isSel || isHov
            ? '#ffffff'
            : rgba(color, focusedClusterIdx !== null ? (isFocused ? 0.9 : 0.18) : 0.72);
        ctx.lineWidth = isFlagged ? 1.8 : isSel ? 1.8 : isFocused && focusedClusterIdx !== null ? 1.4 : 1;
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(cursorX, pillY, pw, pillH, 999);
        else ctx.rect(cursorX, pillY, pw, pillH);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = isFlagged ? '#fcd34d' : isFocused || isSel || isHov ? T.tx : T.sb;
        ctx.save();
        ctx.beginPath();
        ctx.rect(cursorX + 8, pillY, pw - 16, pillH);
        ctx.clip();
        ctx.fillText(pillText, cursorX + 10, pillY + 15.5);
        ctx.restore();

        hiddenPillRects.push({ idx: ni, x: cursorX, y: pillY, w: pw, h: pillH });
        pillCenterByNodeIdx.set(ni, { x: cursorX + pw * 0.5, y: pillY + pillH * 0.5 });
        cursorX += pw + 6;
        shownCount += 1;
      }

      const remaining = G.hiddenNodeIndices.length - shownCount;
      if (remaining > 0) {
        ctx.fillStyle = T.sb;
        ctx.fillText(`+${remaining} more`, cursorX + 4, pillY + 15.5);
      }
      ctx.restore();
    }

    const resolveSpatialAnchor = (nodeIdx) => {
      const box = G.spatialBoxByNodeIdx.get(nodeIdx);
      if (box) return { x: sx(box.x + box.w * 0.5), y: sy(box.y + box.h * 0.5) };
      const pill = pillCenterByNodeIdx.get(nodeIdx);
      if (pill) return pill;
      if (hiddenTrayRect) {
        return { x: hiddenTrayRect.x + hiddenTrayRect.w - 30, y: hiddenTrayRect.y + hiddenTrayRect.h * 0.5 };
      }
      return null;
    };

    // Curved eventBinding / dataBinding overlay arrows when a node or cluster is selected
    if (selectedNodeIdx !== null || focusedClusterIdx !== null) {
      let drawn = 0;
      for (let e = 0; e < G.E && drawn < 120; e += 1) {
        const tp = G.et[e];
        if (tp !== 2 && tp !== 3) continue;
        if (!isEdgeVisible(e) || flaggedEdgeIndices.has(e)) continue;
        const u = G.es[e];
        const v = G.ed[e];
        const touchesSelection =
          selectedNodeIdx !== null
            ? u === selectedNodeIdx || v === selectedNodeIdx
            : G.cl[u] === focusedClusterIdx || G.cl[v] === focusedClusterIdx;
        if (!touchesSelection) continue;

        const a = resolveSpatialAnchor(u);
        const b = resolveSpatialAnchor(v);
        if (!a || !b) continue;
        drawCurvedArrow(ctx, a.x, a.y, b.x, b.y, T.e[tp], 0.88, 1.8, false);
        drawn += 1;
      }
    }

    // Pulsing amber curved arrows for flagged Phase 4 shadowLinks
    if (flaggedShadowPairs.length > 0) {
      const alpha = 0.58 + 0.4 * pulsePhase;
      for (const item of flaggedShadowPairs) {
        const a = resolveSpatialAnchor(item.u);
        const b = resolveSpatialAnchor(item.v);
        if (!a || !b) continue;
        drawCurvedArrow(ctx, a.x, a.y, b.x, b.y, T.amber, alpha, 2.2 + 1.1 * pulsePhase, true);
      }
    }
  }

  function draw() {
    rafId = 0;
    if (!ctx || !W || !H || !G) return;
    ctx.setTransform(D, 0, 0, D, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.globalAlpha = 1;
    ctx.lineCap = 'butt';

    if (view === 'zoom') drawZoom();
    else if (view === 'ring') drawRing();
    else if (view === 'spatial') drawSpatial();
    else drawMatrix();
  }

  function hit(px, py) {
    if (!G || G.k === 0) return null;
    if (view === 'zoom') {
      const z = cam.z;
      for (let c = G.k - 1; c >= 0; c -= 1) {
        const X = (G.X[c] - cam.x) * z + W / 2;
        const Y = (G.Y[c] - cam.y) * z + H / 2;
        const sr = G.R[c] * z;
        if (Math.hypot(px - X, py - Y) > sr + 6) continue;

        if (sr > EXPAND_RADIUS_PX) {
          place(c);
          let bestNode = -1;
          let bestDistSq = 144; // 12px hit radius
          for (let i = G.st[c]; i < G.st[c + 1]; i += 1) {
            const dx = (G.nx[i] - cam.x) * z + W / 2 - px;
            const dy = (G.ny[i] - cam.y) * z + H / 2 - py;
            const dSq = dx * dx + dy * dy;
            const threshold = Math.max(8, getNodeRadiusPx(i, z) + 4) ** 2;
            if (dSq < Math.min(bestDistSq, threshold)) {
              bestDistSq = dSq;
              bestNode = i;
            }
          }
          if (bestNode >= 0) return { n: bestNode };

          if (sr > INTRA_EDGE_RADIUS_PX) {
            const L = cedges(c);
            let bestEdge = -1;
            let bestEdgeSq = 25; // 5px hit tolerance
            for (let j = 0; j < L.length && j < 4000; j += 1) {
              const e = L[j];
              if (!isEdgeVisible(e)) continue;
              const u = G.es[e];
              const v = G.ed[e];
              const dSq = pointToSegmentDistSq(
                px,
                py,
                (G.nx[u] - cam.x) * z + W / 2,
                (G.ny[u] - cam.y) * z + H / 2,
                (G.nx[v] - cam.x) * z + W / 2,
                (G.ny[v] - cam.y) * z + H / 2
              );
              if (dSq < bestEdgeSq) {
                bestEdgeSq = dSq;
                bestEdge = e;
              }
            }
            if (bestEdge >= 0) return { e: bestEdge };
          }
        }
        return { c };
      }
      return null;
    }

    if (view === 'ring') {
      const g = ringGeo();
      const dx = px - g.cx;
      const dy = py - g.cy;
      const r = Math.hypot(dx, dy);
      if (r < g.R0 - 16 || r > g.R0 + 40) return null;
      let a = Math.atan2(dy, dx);
      if (a < -HALF_PI) a += TAU;
      for (let c = 0; c < G.k; c += 1) {
        if (a >= g.cs[c] - g.gp / 2 && a <= g.ce[c] + g.gp / 2) return { c };
      }
      return null;
    }

    if (view === 'spatial') {
      for (const pill of hiddenPillRects) {
        if (px >= pill.x && px <= pill.x + pill.w && py >= pill.y && py <= pill.y + pill.h) {
          return { n: pill.idx, isPill: true };
        }
      }
      if (
        hiddenTrayRect &&
        px >= hiddenTrayRect.x &&
        px <= hiddenTrayRect.x + hiddenTrayRect.w &&
        py >= hiddenTrayRect.y &&
        py <= hiddenTrayRect.y + hiddenTrayRect.h
      ) {
        return null;
      }

      const wx = (px - W / 2) / scam.z + scam.x;
      const wy = (py - H / 2) / scam.z + scam.y;
      let best = null;
      for (const box of G.spatialVisibleIndices) {
        if (wx < box.x || wx > box.x + box.w || wy < box.y || wy > box.y + box.h) continue;
        if (
          !best ||
          box.area < best.area - 0.1 ||
          (Math.abs(box.area - best.area) <= 0.1 &&
            G.nodeByIndex[box.idx]?.role !== 'container' &&
            G.nodeByIndex[best.idx]?.role === 'container')
        ) {
          best = box;
        }
      }
      return best ? { n: best.idx, isPill: false } : null;
    }

    const { S, ox, oy } = mGeo();
    if (px < ox || py < oy || px > ox + S || py > oy + S) return null;
    const findClusterAt = (offset) => {
      const v = Math.min(G.n - 1, Math.max(0, Math.floor((offset * G.n) / S)));
      let c = 0;
      while (c < G.k - 1 && G.st[c + 1] <= v) c += 1;
      return c;
    };
    return { a: findClusterAt(py - oy), b: findClusterAt(px - ox) };
  }

  function topNeighborsLabel(c) {
    const k = G.k;
    const list = [];
    for (let b = 0; b < k; b += 1) {
      if (b !== c && G.P[c * k + b] > 0) list.push([b, G.P[c * k + b]]);
    }
    list.sort((a, b) => b[1] - a[1]);
    return list.slice(0, 2).map(([idx]) => G.tagLabels[idx]).join(', ') || 'none';
  }

  function buildMatrixTip(a, b) {
    const k = G.k;
    const same = a === b;
    const total = same ? G.I[a] : G.P[a * k + b];
    const header = same
      ? `<b>${escapeTipHtml(G.tagLabels[a])} internal</b> · ${escapeTipHtml(G.nm[a])}`
      : `<b>${escapeTipHtml(G.tagLabels[a])} × ${escapeTipHtml(G.tagLabels[b])}</b> cross-cluster`;
    const parts = [];
    for (let t = 0; t < 5; t += 1) {
      const count = same ? G.IByType[t][a] : G.PByType[t][a * k + b];
      if (count > 0) {
        const highlight = t === 2 || t === 3;
        parts.push(
          `<span style="color:${highlight ? T.e[t] : T.sb};font-weight:${highlight ? 700 : 500}">${EDGE_LABELS[EDGE_TYPES[t]]}: ${fmt(count)}</span>`
        );
      }
    }
    const flagged = flaggedPairKeys.has(`${Math.min(a, b)}:${Math.max(a, b)}`);
    return `${header}<br><strong>${fmt(total)}</strong> ${same ? 'internal' : 'coupling'} link${total === 1 ? '' : 's'}${
      parts.length ? `<br><span style="font-size:11px">${parts.join(' · ')}</span>` : ''
    }${flagged ? `<br><span style="color:${T.amber};font-weight:700">FLAGGED shadow coupling</span>` : ''}`;
  }

  function showTip(nextHv, px, py) {
    const same = JSON.stringify(nextHv) === JSON.stringify(hv);
    hv = nextHv;
    if (!tipEl) {
      if (!same) req();
      return;
    }
    if (!nextHv || !G) {
      tipEl.style.display = 'none';
      if (!same) req();
      return;
    }

    let html = '';
    if (nextHv.n != null) {
      const node = G.nodeByIndex[nextHv.n];
      const cIdx = G.cl[nextHv.n];
      const flagged = flaggedNodeIndices.has(nextHv.n);
      const b = node.bounds || {};
      const dimsLine =
        view === 'spatial'
          ? nextHv.isPill
            ? '<br><span style="color:#94a3b8;font-size:11px">Hidden / offscreen (zero area)</span>'
            : `<br><span style="color:#94a3b8;font-size:11px">${Math.round(b.w || 0)}×${Math.round(b.h || 0)} @ (${Math.round(b.x || 0)}, ${Math.round(b.y || 0)})</span>`
          : '';
      html = `<b>${escapeTipHtml(node.label || node.id)}</b><br>${escapeTipHtml(G.tagLabels[cIdx])} · ${escapeTipHtml(node.role || 'node')} · ${fmt(G.dg[nextHv.n])} links${dimsLine}${
        flagged ? `<br><span style="color:${T.amber};font-weight:700">FLAGGED shadow link</span>` : ''
      }`;
    } else if (nextHv.e != null) {
      const edge = G.edgeByIndex[nextHv.e];
      const u = G.nodeByIndex[G.es[nextHv.e]];
      const v = G.nodeByIndex[G.ed[nextHv.e]];
      html = `<b>${escapeTipHtml(EDGE_TYPES[G.et[nextHv.e]])}</b> (${G.ew[nextHv.e].toFixed(2)})<br>${escapeTipHtml(u.label)} ↔ ${escapeTipHtml(v.label)}<br><span style="color:${T.sb}">${escapeTipHtml(edge.confidence || 'static')}</span>`;
    } else if (nextHv.c != null) {
      const c = nextHv.c;
      const flagged = flaggedClusterIndices.has(c);
      html = `<b>${escapeTipHtml(G.tagLabels[c])}</b> ${escapeTipHtml(G.nm[c])}<br>${fmt(G.sz[c])} nodes, ${fmt(G.I[c])} internal links<br>Strongest ties: ${escapeTipHtml(topNeighborsLabel(c))}${
        flagged ? `<br><span style="color:${T.amber};font-weight:700">FLAGGED shadow links</span>` : ''
      }<br><span style="color:${T.sb};font-size:11px">${view === 'zoom' ? 'Click to fly in · Double-click to dissect' : 'Click to open in Zoom'}</span>`;
    } else if (nextHv.a != null && nextHv.b != null) {
      html = buildMatrixTip(nextHv.a, nextHv.b);
    }

    tipEl.innerHTML = html;
    tipEl.style.display = 'block';
    const maxLeft = Math.max(8, W - tipEl.offsetWidth - 10);
    const maxTop = Math.max(8, H - tipEl.offsetHeight - 10);
    tipEl.style.left = `${Math.min(maxLeft, px + 14)}px`;
    tipEl.style.top = `${Math.min(maxTop, py + 14)}px`;
    if (!same) req();
  }

  function resize() {
    if (!stageEl || !canvasEl) return;
    const rect = stageEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    D = Math.min(2, window.devicePixelRatio || 1);
    W = rect.width;
    H = rect.height;
    canvasEl.width = Math.round(W * D);
    canvasEl.height = Math.round(H * D);
    canvasEl.style.width = `${W}px`;
    canvasEl.style.height = `${H}px`;
    cache = {};
    if (G) {
      if (fz === 1 && cam.z === 1) fit();
      if (sfz === 1 && scam.z === 1) fitSpatial();
      draw();
    }
  }

  function setView(nextView, { silentTab = false } = {}) {
    const valid =
      nextView === 'ring' || nextView === 'mat' || nextView === 'spatial' ? nextView : 'zoom';
    view = valid;
    hv = null;
    if (tipEl) tipEl.style.display = 'none';
    const isPannable = valid === 'zoom' || valid === 'spatial';
    if (canvasEl) {
      canvasEl.style.touchAction = isPannable ? 'none' : 'auto';
      canvasEl.style.cursor = isPannable ? 'grab' : 'default';
    }
    if (valid === 'spatial' && G && sfz === 1 && scam.z === 1) {
      fitSpatial();
    }
    callbacks.onViewChange?.(valid, VIEW_HINTS[valid]);
    if (!silentTab && G && focusedClusterIdx !== null && valid === 'zoom') {
      callbacks.onClusterTabSync?.(G.clusterByIndex[focusedClusterIdx]?.id ?? null);
    }
    req();
  }

  function init(container, nextCallbacks = {}) {
    canvasEl = typeof container === 'string' ? document.querySelector(container) : container;
    callbacks = nextCallbacks || {};
    if (!canvasEl) throw new Error('Graph canvas element not found');
    stageEl = callbacks.stageEl || canvasEl.parentElement;
    tipEl = callbacks.tipEl || stageEl?.querySelector('#canvas-tip') || null;
    ctx = canvasEl.getContext('2d');
    if (!ctx) throw new Error('Could not initialize 2D canvas context');

    readTheme();

    const onPointerDown = (evt) => {
      if (evt.button !== 0 && evt.pointerType === 'mouse') return;
      const activeCam = view === 'spatial' ? scam : cam;
      drag = { x: evt.clientX, y: evt.clientY, cx: activeCam.x, cy: activeCam.y, m: 0 };
      if (view === 'zoom' || view === 'spatial') canvasEl.style.cursor = 'grabbing';
      try {
        canvasEl.setPointerCapture(evt.pointerId);
      } catch {
        // ignore
      }
    };

    const onPointerMove = (evt) => {
      const r = canvasEl.getBoundingClientRect();
      const px = evt.clientX - r.left;
      const py = evt.clientY - r.top;
      if (drag && (view === 'zoom' || view === 'spatial')) {
        const dx = evt.clientX - drag.x;
        const dy = evt.clientY - drag.y;
        drag.m = Math.max(drag.m, Math.hypot(dx, dy));
        if (drag.m > 4) {
          cancelFly();
          if (view === 'spatial') {
            scam.x = drag.cx - dx / scam.z;
            scam.y = drag.cy - dy / scam.z;
          } else {
            cam.x = drag.cx - dx / cam.z;
            cam.y = drag.cy - dy / cam.z;
          }
          if (tipEl) tipEl.style.display = 'none';
          req();
          return;
        }
      }
      showTip(hit(px, py), px, py);
    };

    const onPointerUp = (evt) => {
      const moved = drag ? drag.m : 0;
      drag = null;
      if (view === 'zoom' || view === 'spatial') canvasEl.style.cursor = 'grab';
      if (moved > 4 || !G) return;

      const r = canvasEl.getBoundingClientRect();
      const h = hit(evt.clientX - r.left, evt.clientY - r.top);
      if (!h) {
        selectedNodeIdx = null;
        selectedEdgeIdx = null;
        req();
        callbacks.onSelectBackground?.();
        return;
      }

      if (h.n != null) {
        lastClusterClick = { cIdx: G.cl[h.n], time: performance.now() };
        selectedNodeIdx = h.n;
        selectedEdgeIdx = null;
        const payload = serializeNodePayload(h.n);
        req();
        callbacks.onSelectNode?.(payload);
        return;
      }

      if (h.e != null) {
        lastClusterClick = { cIdx: G.cl[G.es[h.e]], time: performance.now() };
        selectedEdgeIdx = h.e;
        selectedNodeIdx = null;
        req();
        callbacks.onSelectEdge?.(serializeEdgePayload(h.e));
        return;
      }

      if (h.c != null) {
        lastClusterClick = { cIdx: h.c, time: performance.now() };
        if (view === 'zoom') {
          focusedClusterIdx = h.c;
          const targetZ = Math.min(W, H) * 0.36 / Math.max(10, G.R[h.c]);
          fly(G.X[h.c], G.Y[h.c], targetZ);
          callbacks.onClusterTabSync?.(G.clusterByIndex[h.c].id);
        } else {
          openClusterInZoom(h.c, { syncTab: true });
        }
        return;
      }

      if (h.a != null && h.b != null) {
        if (h.a === h.b) {
          lastClusterClick = { cIdx: h.a, time: performance.now() };
          openClusterInZoom(h.a, { syncTab: true });
        } else {
          focusedClusterIdx = h.a;
          callbacks.onClusterTabSync?.(G.clusterByIndex[h.a].id);
          req();
        }
      }
    };

    const onDoubleClick = (evt) => {
      if (!G) return;
      const r = canvasEl.getBoundingClientRect();
      const h = hit(evt.clientX - r.left, evt.clientY - r.top);
      let cIdx = null;
      if (lastClusterClick && performance.now() - lastClusterClick.time < 550) {
        cIdx = lastClusterClick.cIdx;
      } else if (h?.c != null) {
        cIdx = h.c;
      } else if (h?.n != null) {
        cIdx = G.cl[h.n];
      } else if (h?.e != null) {
        cIdx = G.cl[G.es[h.e]];
      } else if (h?.a != null && h.a === h.b) {
        cIdx = h.a;
      }
      if (cIdx !== null && cIdx >= 0 && cIdx < G.k) {
        const realClusterId = G.clusterByIndex[cIdx].id;
        if (realClusterId >= 0) {
          callbacks.onDissectCluster?.(realClusterId);
        }
      }
    };

    const onPointerLeave = () => {
      if (!drag) showTip(null, 0, 0);
    };

    const onWheel = (evt) => {
      if (view !== 'zoom' && view !== 'spatial') return;
      evt.preventDefault();
      const r = canvasEl.getBoundingClientRect();
      const factor = Math.exp(-evt.deltaY * 0.0015);
      if (view === 'spatial') {
        zoomSpatialAt(factor, evt.clientX - r.left, evt.clientY - r.top);
      } else {
        zoomAt(factor, evt.clientX - r.left, evt.clientY - r.top);
      }
    };

    canvasEl.addEventListener('pointerdown', onPointerDown);
    canvasEl.addEventListener('pointermove', onPointerMove);
    canvasEl.addEventListener('pointerup', onPointerUp);
    canvasEl.addEventListener('dblclick', onDoubleClick);
    canvasEl.addEventListener('pointerleave', onPointerLeave);
    canvasEl.addEventListener('wheel', onWheel, { passive: false });

    if (resizeObserver) resizeObserver.disconnect();
    resizeObserver = new ResizeObserver(() => resize());
    if (stageEl) resizeObserver.observe(stageEl);

    cleanupListeners = () => {
      canvasEl.removeEventListener('pointerdown', onPointerDown);
      canvasEl.removeEventListener('pointermove', onPointerMove);
      canvasEl.removeEventListener('pointerup', onPointerUp);
      canvasEl.removeEventListener('dblclick', onDoubleClick);
      canvasEl.removeEventListener('pointerleave', onPointerLeave);
      canvasEl.removeEventListener('wheel', onWheel);
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
    };

    resize();
    setView('zoom', { silentTab: true });
  }

  function load(clusters) {
    if (!canvasEl || !ctx) throw new Error('Call graphCanvas.init(...) before load(clusters)');
    cancelFly();
    stopRelax();
    clearShadowFlags();

    graphData = clusters;
    G = adaptClustersV2(clusters);
    baseWeights = { ...(clusters.meta?.effectiveWeights || clusters.meta?.weights || {}) };
    currentWeights = { ...baseWeights };
    enabledEdgeTypes.clear();
    EDGE_TYPES.forEach((t) => enabledEdgeTypes.add(t));

    isLargeGraph = G.n > 250;
    isDenseGraph = G.n > 500;
    defaultMinEdgeWeight = isDenseGraph ? 0.35 : 0.25;
    minEdgeWeight = defaultMinEdgeWeight;
    focusedClusterIdx = null;
    selectedNodeIdx = null;
    selectedEdgeIdx = null;
    hv = null;
    cache = {};

    readTheme();
    computeClusterRadiiAndInitialPositions();
    agg();
    resize();
    fit();
    fitSpatial();
    req();

    return {
      isLargeGraph,
      isDenseGraph,
      defaultMinEdgeWeight,
      baseWeights: { ...baseWeights },
      displayNodeCount: G.n
    };
  }

  function focusCluster(clusterId) {
    if (!G) return;
    if (clusterId === null || clusterId === undefined) {
      focusedClusterIdx = null;
      hv = null;
      if (view === 'zoom') {
        const prev = { ...cam };
        fit();
        const target = { ...cam };
        cam = prev;
        fly(target.x, target.y, target.z);
      } else if (view === 'spatial') {
        const prev = { ...scam };
        fitSpatial();
        const target = { ...scam };
        scam = prev;
        flySpatial(target.x, target.y, target.z);
      } else {
        req();
      }
      return;
    }

    const cIdx = G.clusterIndexById.get(Number(clusterId));
    if (cIdx === undefined) return;
    focusedClusterIdx = cIdx;
    if (view === 'zoom') {
      const targetZ = Math.min(W, H) * 0.36 / Math.max(10, G.R[cIdx]);
      fly(G.X[cIdx], G.Y[cIdx], targetZ);
    } else if (view === 'spatial') {
      fitSpatialCluster(cIdx);
    } else {
      req();
    }
  }

  function updateSignalWeights(weights) {
    currentWeights = { ...(weights || {}) };
    if (!G) return null;

    for (let e = 0; e < G.E; e += 1) {
      const rawEdge = G.edgeByIndex[e];
      if (rawEdge?.signals) {
        const res = computeWeightedEdgeFromSignals(rawEdge.signals, currentWeights);
        G.ew[e] = res.weight;
        G.et[e] = res.typeIndex;
      } else {
        const baseTp = G.baseEt[e];
        const baseW = G.baseEw[e];
        const wk = WEIGHT_KEYS[baseTp];
        const origCoeff = Number(baseWeights[wk] ?? 0);
        const nextCoeff = Number(currentWeights[wk] ?? 0);
        const scaled =
          origCoeff > 0 ? baseW * (nextCoeff / origCoeff) : nextCoeff > 0 ? Math.min(1, baseW) : 0;
        G.ew[e] = Math.min(1, Math.max(0, Math.round(scaled * 10000) / 10000));
        G.et[e] = baseTp;
      }
    }

    G.ce.fill(null);
    agg();
    cache = {};
    req();

    if (selectedEdgeIdx !== null) {
      const payload = serializeEdgePayload(selectedEdgeIdx);
      callbacks.onSelectEdge?.(payload);
      return payload;
    }
    return null;
  }

  function setMinEdgeWeight(val) {
    minEdgeWeight = Number(val);
    agg();
    cache = {};
    req();
  }

  function toggleEdgeType(edgeType) {
    if (enabledEdgeTypes.has(edgeType)) enabledEdgeTypes.delete(edgeType);
    else enabledEdgeTypes.add(edgeType);
    agg();
    cache = {};
    req();
    return enabledEdgeTypes.has(edgeType);
  }

  function resetFilters() {
    focusedClusterIdx = null;
    selectedNodeIdx = null;
    selectedEdgeIdx = null;
    hv = null;
    minEdgeWeight = defaultMinEdgeWeight;
    enabledEdgeTypes.clear();
    EDGE_TYPES.forEach((t) => enabledEdgeTypes.add(t));
    agg();
    cache = {};
    if (view === 'zoom' && G) {
      const prev = { ...cam };
      fit();
      const target = { ...cam };
      cam = prev;
      fly(target.x, target.y, target.z);
    } else if (view === 'spatial' && G) {
      const prev = { ...scam };
      fitSpatial();
      const target = { ...scam };
      scam = prev;
      flySpatial(target.x, target.y, target.z);
    } else {
      req();
    }
  }

  function setLayout(mode) {
    layoutMode = mode === 'tree' ? 'tree' : 'force';
    if (!G) return;
    G.pos.fill(0);
    G.posMode.fill(null);
    req();
  }

  function toggleLayoutPlayback() {
    if (!G) return false;
    if (isRelaxing) {
      stopRelax();
      return false;
    }
    isRelaxing = true;
    callbacks.onLayoutStateChange?.(true);
    let step = 0;
    const maxSteps = 50;
    const k = G.k;
    const C = new Float32Array(k * k);
    for (let e = 0; e < G.E; e += 1) {
      if (!isEdgeVisible(e)) continue;
      const a = G.cl[G.es[e]];
      const b = G.cl[G.ed[e]];
      if (a !== b) {
        C[a * k + b] += 1;
        C[b * k + a] += 1;
      }
    }

    const tick = () => {
      if (!isRelaxing || !G || step >= maxSteps) {
        stopRelax();
        return;
      }
      step += 1;
      const al = 1 - step / (maxSteps + 6);
      for (let a = 0; a < k; a += 1) {
        for (let b = a + 1; b < k; b += 1) {
          let dx = G.X[b] - G.X[a];
          let dy = G.Y[b] - G.Y[a];
          const d = Math.hypot(dx, dy) || 0.01;
          const mn = G.R[a] + G.R[b] + 34;
          const count = C[a * k + b];
          const f =
            d < mn
              ? -(mn - d) * 0.35
              : count
                ? Math.min(d - mn, (d - mn) * 0.012 * Math.log1p(count)) * al
                : (-220 * al) / d;
          dx /= d;
          dy /= d;
          G.X[a] += dx * f;
          G.Y[a] += dy * f;
          G.X[b] -= dx * f;
          G.Y[b] -= dy * f;
        }
      }
      G.pos.fill(0);
      G.posMode.fill(null);
      draw();
      relaxRafId = requestAnimationFrame(tick);
    };
    relaxRafId = requestAnimationFrame(tick);
    return true;
  }

  function clearShadowFlags() {
    flaggedNodeIndices.clear();
    flaggedEdgeIndices.clear();
    flaggedClusterIndices.clear();
    flaggedPairKeys.clear();
    flaggedShadowPairs.length = 0;
    ensurePulseLoop();
    if (G) {
      agg();
      cache = {};
      req();
    }
  }

  function applyShadowFlags(shadowLinks = []) {
    flaggedNodeIndices.clear();
    flaggedEdgeIndices.clear();
    flaggedClusterIndices.clear();
    flaggedPairKeys.clear();
    flaggedShadowPairs.length = 0;

    if (!G) return;
    for (const link of Array.isArray(shadowLinks) ? shadowLinks : []) {
      const extIdx = link.externalNodeId ? G.nodeIndexById.get(link.externalNodeId) : undefined;
      const locIdx = link.localNodeId ? G.nodeIndexById.get(link.localNodeId) : undefined;
      const edgeIdx = link.edgeId ? G.edgeIndexById.get(link.edgeId) : undefined;

      if (extIdx !== undefined) {
        flaggedNodeIndices.add(extIdx);
        flaggedClusterIndices.add(G.cl[extIdx]);
      }
      if (locIdx !== undefined) {
        flaggedClusterIndices.add(G.cl[locIdx]);
      }
      if (edgeIdx !== undefined) {
        flaggedEdgeIndices.add(edgeIdx);
        const u = G.es[edgeIdx];
        const v = G.ed[edgeIdx];
        const cu = G.cl[u];
        const cv = G.cl[v];
        flaggedClusterIndices.add(cu);
        flaggedClusterIndices.add(cv);
        flaggedPairKeys.add(`${Math.min(cu, cv)}:${Math.max(cu, cv)}`);
        flaggedShadowPairs.push({ u, v, edgeIdx, typeIdx: G.et[edgeIdx] });
      } else if (extIdx !== undefined && locIdx !== undefined) {
        const cu = G.cl[locIdx];
        const cv = G.cl[extIdx];
        flaggedPairKeys.add(`${Math.min(cu, cv)}:${Math.max(cu, cv)}`);
        flaggedShadowPairs.push({ u: locIdx, v: extIdx, edgeIdx: -1, typeIdx: 2 });
      }
    }

    agg();
    cache = {};
    ensurePulseLoop();
    req();
  }

  function focusElementById(id) {
    if (!G || !id) return;
    const nIdx = G.nodeIndexById.get(id);
    if (nIdx !== undefined) {
      selectedNodeIdx = nIdx;
      selectedEdgeIdx = null;
      const cIdx = G.cl[nIdx];
      focusedClusterIdx = cIdx;
      if (view === 'spatial') {
        const box = G.spatialBoxByNodeIdx.get(nIdx);
        if (box) {
          flySpatial(box.x + box.w * 0.5, box.y + box.h * 0.5, Math.max(scam.z, sfz * 1.4));
        } else {
          req();
        }
        callbacks.onClusterTabSync?.(G.clusterByIndex[cIdx].id);
        callbacks.onSelectNode?.(serializeNodePayload(nIdx));
        return;
      }
      if (view !== 'zoom') setView('zoom', { silentTab: true });
      place(cIdx);
      const targetZ = Math.min(W, H) * 0.42 / Math.max(10, G.R[cIdx]);
      fly(G.nx[nIdx], G.ny[nIdx], Math.max(targetZ, cam.z));
      callbacks.onClusterTabSync?.(G.clusterByIndex[cIdx].id);
      callbacks.onSelectNode?.(serializeNodePayload(nIdx));
      return;
    }

    const eIdx = G.edgeIndexById.get(id);
    if (eIdx !== undefined) {
      selectedEdgeIdx = eIdx;
      selectedNodeIdx = null;
      req();
      callbacks.onSelectEdge?.(serializeEdgePayload(eIdx));
    }
  }

  function centerAndInspectNode(id) {
    focusElementById(id);
  }

  function getConnectedEdges(nodeId) {
    if (!G || !nodeId) return [];
    const u = G.nodeIndexById.get(nodeId);
    if (u === undefined) return [];
    const list = [];
    for (let e = 0; e < G.E; e += 1) {
      if (G.es[e] !== u && G.ed[e] !== u) continue;
      const otherIdx = G.es[e] === u ? G.ed[e] : G.es[e];
      const other = G.nodeByIndex[otherIdx];
      list.push({
        id: G.edgeByIndex[e].id,
        otherId: other.id,
        otherLabel: other.label || other.id
      });
    }
    return list;
  }

  function getNodeData(id) {
    if (!G || !id) return null;
    const idx = G.nodeIndexById.get(id);
    return idx !== undefined ? serializeNodePayload(idx) : null;
  }

  function exportPng({ download = true } = {}) {
    if (!canvasEl || !G) return null;
    const out = document.createElement('canvas');
    out.width = canvasEl.width;
    out.height = canvasEl.height;
    const octx = out.getContext('2d');
    octx.fillStyle = T.bg || '#070b14';
    octx.fillRect(0, 0, out.width, out.height);
    octx.drawImage(canvasEl, 0, 0);

    const activeCluster =
      focusedClusterIdx !== null ? G.clusterByIndex[focusedClusterIdx] : null;
    const scope = activeCluster
      ? `c${activeCluster.id}-${String(activeCluster.name || '')
          .replace(/[^a-z0-9]+/gi, '-')
          .replace(/^-|-$/g, '')
          .toLowerCase()}`
      : 'overview';
    const filename = `stratum-${view}-${scope}.png`;

    if (download) {
      out.toBlob((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.download = filename;
        a.href = url;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    }
    return { filename };
  }

  function getState() {
    const activeClusterId =
      G && focusedClusterIdx !== null && G.clusterByIndex[focusedClusterIdx]
        ? G.clusterByIndex[focusedClusterIdx].id
        : null;
    return {
      view,
      activeClusterId,
      layoutMode,
      nodeSizeMetric,
      nodeColorMode,
      nodeScale,
      showAllLabels,
      showClusterHulls,
      isLayoutRunning: isRelaxing,
      isLargeGraph,
      isDenseGraph,
      zoom: cam.z,
      fitZoom: fz,
      minEdgeWeight,
      defaultMinEdgeWeight,
      baseWeights: { ...baseWeights },
      currentWeights: { ...currentWeights },
      enabledEdgeTypes: new Set(enabledEdgeTypes),
      displayNodeCount: G ? G.n : 0,
      hasGraph: Boolean(G),
      flaggedCount: flaggedNodeIndices.size
    };
  }

  function getTypedSummary() {
    if (!G) return null;
    return {
      n: G.n,
      k: G.k,
      E: G.E,
      V: G.V,
      Xc: G.Xc,
      Q: G.Q,
      clType: G.cl.constructor.name,
      stType: G.st.constructor.name,
      szType: G.sz.constructor.name,
      esType: G.es.constructor.name,
      edType: G.ed.constructor.name,
      etType: G.et.constructor.name,
      ewType: G.ew.constructor.name,
      dgType: G.dg.constructor.name,
      offType: G.off.constructor.name,
      nbType: G.nb.constructor.name,
      view,
      cam: { ...cam },
      flaggedNodes: flaggedNodeIndices.size,
      flaggedEdges: flaggedEdgeIndices.size
    };
  }

  function destroy() {
    cancelFly();
    stopRelax();
    clearShadowFlags();
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (cleanupListeners) {
      cleanupListeners();
      cleanupListeners = null;
    }
    G = null;
    graphData = null;
    cache = {};
  }

  return {
    init,
    load,
    setView,
    focusCluster,
    setLayout,
    setNodeSizeMetric: (m) => {
      nodeSizeMetric = m === 'uniform' ? 'uniform' : 'degree';
      req();
    },
    setNodeColorMode: (m) => {
      nodeColorMode = m === 'role' ? 'role' : 'community';
      req();
    },
    setNodeScale: (s) => {
      const val = Number(s);
      if (Number.isFinite(val) && val > 0) {
        nodeScale = Math.min(2.5, Math.max(0.4, val));
        req();
      }
    },
    setShowAllLabels: (enabled) => {
      showAllLabels = Boolean(enabled);
      req();
    },
    setShowClusterHulls: (enabled) => {
      showClusterHulls = Boolean(enabled);
      req();
    },
    toggleLayoutPlayback,
    stopLayout: stopRelax,
    updateSignalWeights,
    setMinEdgeWeight,
    resize,
    zoomIn: () => (view === 'spatial' ? zoomSpatialAt(1.5, W / 2, H / 2) : zoomAt(1.5, W / 2, H / 2)),
    zoomOut: () => (view === 'spatial' ? zoomSpatialAt(1 / 1.5, W / 2, H / 2) : zoomAt(1 / 1.5, W / 2, H / 2)),
    fit: () => {
      if (!G) return;
      if (view === 'spatial') {
        const prev = { ...scam };
        fitSpatial();
        const target = { ...scam };
        scam = prev;
        flySpatial(target.x, target.y, target.z);
        return;
      }
      const prev = { ...cam };
      fit();
      const target = { ...cam };
      cam = prev;
      fly(target.x, target.y, target.z);
    },
    relayout: () => {
      if (!G) return;
      computeClusterRadiiAndInitialPositions();
      cache = {};
      fit();
      req();
    },
    exportPng,
    toggleEdgeType,
    resetFilters,
    focusElementById,
    centerAndInspectNode,
    clearSelection: () => {
      selectedNodeIdx = null;
      selectedEdgeIdx = null;
      req();
    },
    applyShadowFlags,
    clearShadowFlags,
    getClusterColor,
    getConnectedEdges,
    getNodeData,
    getState,
    getTypedSummary,
    getClusterScreenPos: (clusterId) => {
      if (!G) return null;
      const cIdx = G.clusterIndexById.get(Number(clusterId));
      if (cIdx === undefined) return null;
      return {
        x: (G.X[cIdx] - cam.x) * cam.z + W / 2,
        y: (G.Y[cIdx] - cam.y) * cam.z + H / 2,
        r: G.R[cIdx] * cam.z
      };
    },
    getClusterNodeScreenPos: (clusterId, offset = 0) => {
      if (!G) return null;
      const cIdx = G.clusterIndexById.get(Number(clusterId));
      if (cIdx === undefined || G.sz[cIdx] === 0) return null;
      place(cIdx);
      const i = G.st[cIdx] + (offset % G.sz[cIdx]);
      return {
        id: G.nodeByIndex[i].id,
        x: (G.nx[i] - cam.x) * cam.z + W / 2,
        y: (G.ny[i] - cam.y) * cam.z + H / 2
      };
    },
    getRingArcScreenPos: (clusterId) => {
      if (!G) return null;
      const cIdx = G.clusterIndexById.get(Number(clusterId));
      if (cIdx === undefined) return null;
      const g = ringGeo();
      const mid = (g.cs[cIdx] + g.ce[cIdx]) * 0.5;
      return {
        x: g.cx + (g.R0 + 10) * Math.cos(mid),
        y: g.cy + (g.R0 + 10) * Math.sin(mid)
      };
    },
    getMatrixCellScreenPos: (clusterA, clusterB) => {
      if (!G) return null;
      const a = G.clusterIndexById.get(Number(clusterA));
      const b = G.clusterIndexById.get(Number(clusterB));
      if (a === undefined || b === undefined) return null;
      const { S, ox, oy } = mGeo();
      return {
        x: ox + ((G.st[b] + G.sz[b] * 0.5) / G.n) * S,
        y: oy + ((G.st[a] + G.sz[a] * 0.5) / G.n) * S
      };
    },
    getSpatialSummary: () => {
      if (!G) return null;
      return {
        viewport: { ...G.viewport },
        pageBounds: { ...G.pageBounds },
        visibleBoxCount: G.spatialVisibleIndices.length,
        hiddenCount: G.hiddenNodeIndices.length,
        hiddenPillCount: hiddenPillRects.length,
        scam: { ...scam }
      };
    },
    getSpatialSmallestNodeScreenPos: () => {
      if (!G || G.spatialVisibleIndices.length === 0) return null;
      const box = G.spatialVisibleIndices[G.spatialVisibleIndices.length - 1];
      return {
        id: G.nodeByIndex[box.idx].id,
        area: box.area,
        x: (box.x + box.w * 0.5 - scam.x) * scam.z + W / 2,
        y: (box.y + box.h * 0.5 - scam.y) * scam.z + H / 2
      };
    },
    getHiddenPillScreenPos: (nodeId) => {
      if (!G) return null;
      const targetIdx = nodeId ? G.nodeIndexById.get(nodeId) : hiddenPillRects[0]?.idx;
      const pill = hiddenPillRects.find((p) => p.idx === targetIdx);
      if (!pill) return null;
      return {
        id: G.nodeByIndex[pill.idx].id,
        x: pill.x + pill.w * 0.5,
        y: pill.y + pill.h * 0.5
      };
    },
    destroy
  };
}
