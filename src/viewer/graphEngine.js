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

export const EDGE_COLORS = {
  hierarchy: '#64748b',
  tokenShare: '#a78bfa',
  eventBinding: '#f97316',
  dataBinding: '#22c55e',
  spatialNear: '#38bdf8'
};

export const WEIGHT_DEFS = [
  { key: 'w1', edgeType: 'hierarchy', label: 'w1 Hierarchy' },
  { key: 'w2', edgeType: 'tokenShare', label: 'w2 Token Share' },
  { key: 'w3', edgeType: 'eventBinding', label: 'w3 Event Binding' },
  { key: 'w4', edgeType: 'dataBinding', label: 'w4 Data Binding' },
  { key: 'w5', edgeType: 'spatialNear', label: 'w5 Spatial Near' }
];

const EDGE_TYPE_TO_WEIGHT_KEY = Object.fromEntries(
  WEIGHT_DEFS.map((d) => [d.edgeType, d.key])
);

const ALWAYS_VISIBLE_EDGE_TYPES = new Set(['eventBinding', 'dataBinding']);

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

function getRoleColor(role) {
  return ROLE_COLORS[role] || '#64748b';
}

function shortLabel(node) {
  const raw = node.label || node.role || node.path || node.id || 'unknown';
  return raw.length > 24 ? `${raw.slice(0, 22)}…` : raw;
}

function computeNodeSize(node) {
  const hasNamedLabel = typeof node.label === 'string' && node.label.startsWith('#');
  const hasEvent = Array.isArray(node.signals?.events) && node.signals.events.length > 0;
  const hasState = Array.isArray(node.signals?.stateKeys) && node.signals.stateKeys.length > 0;
  if ((hasNamedLabel || hasState) && hasEvent) return 42;
  if (hasNamedLabel || hasState) return 36;
  if (hasEvent) return 32;
  return 28;
}

function computeWeightedEdge(signals, weights) {
  let total = 0;
  let dominantType = 'hierarchy';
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
      dominantType = def.edgeType;
    }
  }

  return {
    weight: Math.min(1, Math.max(0, Math.round(total * 10000) / 10000)),
    dominantType,
    contributions
  };
}

function hexToRgb(color) {
  const raw = String(color || '').trim();
  const match3 = raw.match(/^#([0-9a-f]{3})$/i);
  if (match3) {
    const [r, g, b] = match3[1].split('').map((ch) => parseInt(ch + ch, 16));
    return { r, g, b };
  }
  const match6 = raw.match(/^#([0-9a-f]{6})$/i);
  if (match6) {
    const hex = match6[1];
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16)
    };
  }
  return { r: 56, g: 189, b: 248 };
}

function rgba(color, alpha) {
  const { r, g, b } = hexToRgb(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Andrew's monotone chain 2D convex hull.
 * Expects array of { x, y } points and returns hull vertices in CCW order.
 */
function convexHull(points) {
  if (!Array.isArray(points) || points.length <= 1) return points ? [...points] : [];
  const sorted = [...points].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const unique = [];
  for (const p of sorted) {
    const prev = unique[unique.length - 1];
    if (!prev || Math.abs(prev.x - p.x) > 0.01 || Math.abs(prev.y - p.y) > 0.01) {
      unique.push(p);
    }
  }
  if (unique.length <= 2) return unique;

  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower = [];
  for (const p of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper = [];
  for (let i = unique.length - 1; i >= 0; i -= 1) {
    const p = unique[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Offsets a CCW convex polygon outward by `pad` px using adjacent edge normals
 * (with miter clamping so sharp triangles stay well-behaved and rounded).
 */
function expandHull(hull, pad) {
  const n = hull.length;
  if (n < 3) return hull;
  const out = [];
  const maxMiter = pad * 2.1;

  for (let i = 0; i < n; i += 1) {
    const prev = hull[(i - 1 + n) % n];
    const curr = hull[i];
    const next = hull[(i + 1) % n];

    const e1x = curr.x - prev.x;
    const e1y = curr.y - prev.y;
    const len1 = Math.hypot(e1x, e1y) || 1;
    // Outward right-hand normal for CCW polygon in screen space (y down -> CCW is CW visually)
    // Determine winding via signed area so we always push outward regardless of screen y flip.
    const n1x = e1y / len1;
    const n1y = -e1x / len1;

    const e2x = next.x - curr.x;
    const e2y = next.y - curr.y;
    const len2 = Math.hypot(e2x, e2y) || 1;
    const n2x = e2y / len2;
    const n2y = -e2x / len2;

    let bx = n1x + n2x;
    let by = n1y + n2y;
    const bLen = Math.hypot(bx, by);
    if (bLen < 1e-4) {
      out.push({ x: curr.x + n1x * pad, y: curr.y + n1y * pad });
      continue;
    }
    bx /= bLen;
    by /= bLen;
    const dot = Math.max(0.35, bx * n1x + by * n1y);
    const miter = Math.min(maxMiter, pad / dot);
    out.push({ x: curr.x + bx * miter, y: curr.y + by * miter });
  }
  return out;
}

function ensureOutwardWinding(hull) {
  if (hull.length < 3) return hull;
  let signedArea2 = 0;
  for (let i = 0; i < hull.length; i += 1) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    signedArea2 += a.x * b.y - b.x * a.y;
  }
  // Our normal formula (ey, -ex) points outward when signedArea2 > 0
  return signedArea2 < 0 ? [...hull].reverse() : hull;
}

function traceRoundedPolygon(ctx, pts, cornerRadius) {
  const n = pts.length;
  if (n < 3) return;
  ctx.beginPath();
  for (let i = 0; i < n; i += 1) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];

    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const d1 = Math.hypot(v1x, v1y) || 1;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const d2 = Math.hypot(v2x, v2y) || 1;

    const r = Math.min(cornerRadius, d1 * 0.45, d2 * 0.45);
    const p1x = curr.x + (v1x / d1) * r;
    const p1y = curr.y + (v1y / d1) * r;
    const p2x = curr.x + (v2x / d2) * r;
    const p2y = curr.y + (v2y / d2) * r;

    if (i === 0) ctx.moveTo(p1x, p1y);
    else ctx.lineTo(p1x, p1y);
    ctx.quadraticCurveTo(curr.x, curr.y, p2x, p2y);
  }
  ctx.closePath();
}

function drawCapsule(ctx, p1, p2, radius) {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy);
  if (len < 0.5) {
    ctx.beginPath();
    ctx.arc(p1.x, p1.y, radius, 0, Math.PI * 2);
    ctx.closePath();
    return;
  }
  const angle = Math.atan2(dy, dx);
  ctx.beginPath();
  ctx.arc(p1.x, p1.y, radius, angle + Math.PI / 2, angle - Math.PI / 2, false);
  ctx.arc(p2.x, p2.y, radius, angle - Math.PI / 2, angle + Math.PI / 2, false);
  ctx.closePath();
}

const HUB_LABEL_ZOOM_THRESHOLD = 0.85;
const DENSE_GRAPH_THRESHOLD = 500;
const MINIMAP_W = 180;
const MINIMAP_H = 120;
const MINIMAP_PAD = 12;

function buildCytoscapeStyle() {
  return [
    {
      selector: 'node',
      style: {
        shape: 'ellipse',
        'background-color': 'data(color)',
        label: 'data(displayLabel)',
        color: '#f1f5f9',
        'font-size': '10px',
        'min-zoomed-font-size': 0,
        'text-opacity': 1,
        'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
        'text-valign': 'bottom',
        'text-margin-y': 5,
        'text-background-color': '#0f172a',
        'text-background-opacity': 0.85,
        'text-background-padding': '2px',
        'text-background-shape': 'roundrectangle',
        width: 'data(size)',
        height: 'data(size)',
        'border-width': 2,
        'border-color': '#0f172a',
        'border-style': 'data(borderStyle)'
      }
    },
    {
      selector: 'node.hub-node',
      style: {
        'font-size': '11px',
        'font-weight': 'bold',
        color: '#f8fafc',
        'text-opacity': 1,
        'min-zoomed-font-size': 0,
        'text-background-color': '#0b1120',
        'text-background-opacity': 0.94,
        'text-background-padding': '4px',
        'text-background-shape': 'roundrectangle',
        'text-border-width': 1,
        'text-border-color': 'data(communityColor)',
        'text-border-opacity': 0.72,
        'z-index': 25
      }
    },
    {
      selector: 'node.hovered',
      style: {
        'min-zoomed-font-size': 0,
        'text-opacity': 1,
        'border-color': '#ffffff',
        'border-width': 3,
        'z-index': 900
      }
    },
    {
      selector: 'node.shadow-flagged',
      style: {
        'min-zoomed-font-size': 0,
        'text-opacity': 1,
        'border-color': '#f59e0b',
        'border-width': 5,
        'border-style': 'solid',
        'underlay-color': '#f59e0b',
        'underlay-padding': 8,
        'underlay-opacity': 0.35,
        'z-index': 950
      }
    },
    {
      selector: 'node.shadow-flagged.shadow-pulse',
      style: {
        'border-width': 7,
        'underlay-padding': 14,
        'underlay-opacity': 0.62
      }
    },
    {
      selector: 'edge',
      style: {
        'curve-style': 'bezier',
        'line-color': 'data(edgeColor)',
        width: 'mapData(weight, 0, 0.9, 1, 5)',
        opacity: 0.52,
        'line-style': 'solid'
      }
    },
    {
      selector: 'edge.dense-muted-edge',
      style: {
        'curve-style': 'haystack',
        'line-color': '#64748b',
        width: 0.9,
        opacity: 0.16,
        'line-style': 'solid'
      }
    },
    {
      selector: 'edge[confidence = "inferred"]',
      style: {
        'line-style': 'dashed',
        'line-dash-pattern': [4, 4]
      }
    },
    {
      selector: 'edge.dense-muted-edge[confidence = "inferred"]',
      style: {
        'line-style': 'solid'
      }
    },
    {
      selector: 'edge[type = "eventBinding"]',
      style: {
        'line-color': '#f97316',
        width: 'mapData(weight, 0, 0.9, 3, 6)',
        'line-style': 'dashed',
        'line-dash-pattern': [9, 5],
        'z-index': 10
      }
    },
    {
      selector: 'edge[type = "dataBinding"]',
      style: {
        'line-color': '#22c55e',
        width: 'mapData(weight, 0, 0.9, 2.5, 5.5)',
        'line-style': 'dashed',
        'line-dash-pattern': [4, 4],
        'z-index': 9
      }
    },
    {
      selector: 'edge.dense-muted-edge[type = "eventBinding"], edge.dense-muted-edge[type = "dataBinding"]',
      style: {
        'curve-style': 'haystack',
        'line-color': '#64748b',
        width: 1.1,
        'line-style': 'solid',
        opacity: 0.28
      }
    },
    {
      selector: 'edge.shadow-flagged-edge',
      style: {
        'curve-style': 'bezier',
        'line-color': '#f59e0b',
        width: 4,
        'line-style': 'dashed',
        'line-dash-pattern': [8, 4],
        opacity: 0.96,
        'z-index': 940
      }
    },
    {
      selector: 'node:selected',
      style: {
        'min-zoomed-font-size': 0,
        'text-opacity': 1,
        'border-color': '#ffffff',
        'border-width': 3.5,
        'z-index': 999
      }
    },
    {
      selector: 'edge:selected',
      style: {
        'curve-style': 'bezier',
        'line-color': '#ffffff',
        opacity: 1,
        'z-index': 999
      }
    }
  ];
}

export function createGraphEngine() {
  let containerEl = null;
  let hullCanvasEl = null;
  let minimapCanvasEl = null;
  let callbacks = {};
  let cy = null;
  let graphData = null;
  let baseWeights = {};
  let currentWeights = {};
  let clusterColorMap = new Map();
  let clusterMembersMap = new Map();
  let hubNodeIds = new Set();
  let defaultMinEdgeWeight = 0.25;
  let minEdgeWeight = 0.25;
  let isLargeGraph = false;
  let isDenseGraph = false;
  let activeClusterId = null; // null === Overview (All)
  let layoutMode = 'force'; // 'force' | 'tree'
  let nodeSizeMetric = 'degree'; // 'degree' | 'uniform'
  let nodeColorMode = 'community'; // 'community' | 'role'
  let nodeScale = 1.0;
  let showAllLabels = false;
  let showClusterHulls = true;
  let activeLayout = null;
  let isLayoutRunning = false;
  let hoveredNodeId = null;
  let selectedElementId = null;
  let lastLabelStyleKey = '';
  let overlayRafId = null;
  let minimapTransform = null;
  let minimapDragging = false;
  let minimapCleanup = null;
  const enabledEdgeTypes = new Set(Object.keys(EDGE_COLORS));
  const shadowFlaggedNodeIds = new Set();
  const shadowFlaggedEdgeIds = new Set();
  let shadowPulseTimer = null;
  let shadowPulseOn = false;

  function syncHullCanvasSize() {
    if (!hullCanvasEl || !containerEl) return null;
    const rect = containerEl.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (hullCanvasEl.width !== targetW || hullCanvasEl.height !== targetH) {
      hullCanvasEl.width = targetW;
      hullCanvasEl.height = targetH;
    }
    return { width, height, dpr };
  }

  function clearHullCanvas() {
    if (!hullCanvasEl) return;
    const ctx = hullCanvasEl.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, hullCanvasEl.width, hullCanvasEl.height);
  }

  function renderHulls() {
    if (!hullCanvasEl) return;
    const dims = syncHullCanvasSize();
    const ctx = hullCanvasEl.getContext('2d');
    if (!dims || !ctx) return;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, hullCanvasEl.width, hullCanvasEl.height);

    if (!cy || !showClusterHulls) return;

    ctx.setTransform(dims.dpr, 0, 0, dims.dpr, 0, 0);
    const zoom = cy.zoom();
    const isOverview = activeClusterId === null;
    const fillAlpha = isOverview ? 0.11 : 0.08;
    const strokeAlpha = isOverview ? 0.45 : 0.34;
    const padBase = Math.min(46, Math.max(16, 22 * Math.min(1.25, Math.max(0.55, zoom))));
    const cornerRadius = Math.min(34, Math.max(14, padBase * 0.92));

    const groups = new Map();
    cy.nodes(':visible').forEach((node) => {
      const cid = Number(node.data('clusterId'));
      if (!Number.isInteger(cid) || cid < 0) return;
      if (!groups.has(cid)) groups.set(cid, []);
      const rp = node.renderedPosition();
      const renderedR = Math.max(6, (Number(node.data('size')) || 28) * 0.5 * zoom);
      groups.get(cid).push({ x: rp.x, y: rp.y, r: renderedR });
    });

    for (const [cid, nodes] of groups.entries()) {
      if (nodes.length === 0) continue;
      const color = getClusterColor(cid);
      const maxR = nodes.reduce((m, p) => Math.max(m, p.r), 8);
      const pad = Math.min(64, maxR + padBase);

      ctx.save();
      ctx.fillStyle = rgba(color, fillAlpha);
      ctx.strokeStyle = rgba(color, strokeAlpha);
      ctx.lineWidth = isOverview ? 1.35 : 1.1;
      ctx.lineJoin = 'round';

      if (nodes.length === 1) {
        ctx.beginPath();
        ctx.arc(nodes[0].x, nodes[0].y, pad, 0, Math.PI * 2);
        ctx.closePath();
      } else if (nodes.length === 2) {
        drawCapsule(ctx, nodes[0], nodes[1], pad);
      } else {
        const hull = convexHull(nodes);
        if (hull.length < 3) {
          let pA = nodes[0];
          let pB = nodes[0];
          let maxDist = -1;
          for (let i = 0; i < nodes.length; i += 1) {
            for (let j = i + 1; j < nodes.length; j += 1) {
              const d = Math.hypot(nodes[j].x - nodes[i].x, nodes[j].y - nodes[i].y);
              if (d > maxDist) {
                maxDist = d;
                pA = nodes[i];
                pB = nodes[j];
              }
            }
          }
          drawCapsule(ctx, pA, pB, pad);
        } else {
          const ordered = ensureOutwardWinding(hull);
          const expanded = expandHull(ordered, pad);
          traceRoundedPolygon(ctx, expanded, cornerRadius);
        }
      }

      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  function renderMinimap() {
    if (!minimapCanvasEl) return;
    const width = MINIMAP_W;
    const height = MINIMAP_H;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (minimapCanvasEl.width !== targetW || minimapCanvasEl.height !== targetH) {
      minimapCanvasEl.width = targetW;
      minimapCanvasEl.height = targetH;
    }

    const ctx = minimapCanvasEl.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, targetW, targetH);

    if (!cy) {
      minimapTransform = null;
      return;
    }

    const activeNodes = cy.nodes(':visible');
    const nodes = activeNodes.length > 0 ? activeNodes : cy.nodes();
    if (nodes.length === 0) {
      minimapTransform = null;
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    nodes.forEach((n) => {
      const p = n.position();
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    });

    if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
      minimapTransform = null;
      return;
    }

    const spanX = Math.max(80, maxX - minX);
    const spanY = Math.max(80, maxY - minY);
    const availW = Math.max(10, width - MINIMAP_PAD * 2);
    const availH = Math.max(10, height - MINIMAP_PAD * 2);
    const scale = Math.min(availW / spanX, availH / spanY);
    const cxWorld = (minX + maxX) * 0.5;
    const cyWorld = (minY + maxY) * 0.5;
    const offsetX = width * 0.5 - cxWorld * scale;
    const offsetY = height * 0.5 - cyWorld * scale;

    minimapTransform = { minX, minY, maxX, maxY, scale, offsetX, offsetY, width, height };

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const dotRadius = isDenseGraph ? 1.5 : nodes.length > 200 ? 1.8 : 2.3;

    nodes.forEach((n) => {
      const p = n.position();
      const sx = p.x * scale + offsetX;
      const sy = p.y * scale + offsetY;
      const flagged = shadowFlaggedNodeIds.has(n.id());
      ctx.beginPath();
      ctx.arc(sx, sy, flagged ? dotRadius + 1 : dotRadius, 0, Math.PI * 2);
      ctx.fillStyle = flagged ? '#f59e0b' : n.data('color') || '#38bdf8';
      ctx.fill();
    });

    const ext = cy.extent();
    const rawX1 = ext.x1 * scale + offsetX;
    const rawY1 = ext.y1 * scale + offsetY;
    const rawX2 = rawX1 + ext.w * scale;
    const rawY2 = rawY1 + ext.h * scale;

    // Clamp slightly inside the rounded minimap card so all 4 edges stay crisp
    const vx1 = Math.max(2, Math.min(width - 4, rawX1));
    const vy1 = Math.max(2, Math.min(height - 4, rawY1));
    const vx2 = Math.max(vx1 + 4, Math.min(width - 2, rawX2));
    const vy2 = Math.max(vy1 + 4, Math.min(height - 2, rawY2));
    const vw = vx2 - vx1;
    const vh = vy2 - vy1;

    ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(vx1, vy1, vw, vh, 4);
    } else {
      ctx.rect(vx1, vy1, vw, vh);
    }
    ctx.fill();
    ctx.stroke();
  }

  function scheduleOverlayRender() {
    if (overlayRafId !== null) return;
    overlayRafId = requestAnimationFrame(() => {
      overlayRafId = null;
      renderHulls();
      renderMinimap();
    });
  }

  function panFromMinimapEvent(evt) {
    if (!cy || !minimapCanvasEl || !minimapTransform) return;
    const rect = minimapCanvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const sx = ((evt.clientX - rect.left) / rect.width) * minimapTransform.width;
    const sy = ((evt.clientY - rect.top) / rect.height) * minimapTransform.height;
    const modelX = (sx - minimapTransform.offsetX) / minimapTransform.scale;
    const modelY = (sy - minimapTransform.offsetY) / minimapTransform.scale;
    const zoom = cy.zoom();
    cy.pan({
      x: cy.width() * 0.5 - modelX * zoom,
      y: cy.height() * 0.5 - modelY * zoom
    });
    scheduleOverlayRender();
  }

  function bindMinimap(canvasEl) {
    if (minimapCleanup) {
      minimapCleanup();
      minimapCleanup = null;
    }
    minimapCanvasEl = typeof canvasEl === 'string' ? document.querySelector(canvasEl) : canvasEl;
    if (!minimapCanvasEl) return;

    const onPointerDown = (evt) => {
      if (evt.button !== 0 && evt.pointerType === 'mouse') return;
      minimapDragging = true;
      minimapCanvasEl.classList.add('dragging');
      try {
        minimapCanvasEl.setPointerCapture(evt.pointerId);
      } catch {
        // ignore if unsupported
      }
      panFromMinimapEvent(evt);
    };

    const onPointerMove = (evt) => {
      if (!minimapDragging) return;
      panFromMinimapEvent(evt);
    };

    const onPointerEnd = (evt) => {
      if (!minimapDragging) return;
      minimapDragging = false;
      minimapCanvasEl.classList.remove('dragging');
      try {
        minimapCanvasEl.releasePointerCapture(evt.pointerId);
      } catch {
        // ignore
      }
    };

    minimapCanvasEl.addEventListener('pointerdown', onPointerDown);
    minimapCanvasEl.addEventListener('pointermove', onPointerMove);
    minimapCanvasEl.addEventListener('pointerup', onPointerEnd);
    minimapCanvasEl.addEventListener('pointercancel', onPointerEnd);

    minimapCleanup = () => {
      minimapCanvasEl.removeEventListener('pointerdown', onPointerDown);
      minimapCanvasEl.removeEventListener('pointermove', onPointerMove);
      minimapCanvasEl.removeEventListener('pointerup', onPointerEnd);
      minimapCanvasEl.removeEventListener('pointercancel', onPointerEnd);
      minimapDragging = false;
      minimapCanvasEl.classList.remove('dragging');
    };

    scheduleOverlayRender();
  }

  function syncZoomLabels(force = false) {
    if (!cy) return;
    const zoom = cy.zoom();
    const showLeafLabels = showAllLabels || zoom >= HUB_LABEL_ZOOM_THRESHOLD;
    // Scale hub pill text in quantized steps when zoomed out so badges stay legible
    const hubFontPx = showLeafLabels
      ? 11
      : Math.round(Math.min(34, Math.max(11, 11 / Math.max(0.32, zoom))) / 2) * 2;
    const hubPadPx = showLeafLabels ? 3 : Math.max(4, Math.round(hubFontPx * 0.32));
    const hubBorderPx = showLeafLabels ? 0.85 : Math.max(1, Math.round((hubFontPx / 11) * 10) / 10);
    const key = `${showLeafLabels ? 'all' : 'hubs'}:${hubFontPx}`;
    if (!force && key === lastLabelStyleKey) return;
    lastLabelStyleKey = key;

    cy.batch(() => {
      cy.style()
        .selector('node')
        .style({
          'text-opacity': showLeafLabels ? 1 : 0,
          'min-zoomed-font-size': 0
        })
        .selector('node.hub-node')
        .style({
          'text-opacity': 1,
          'min-zoomed-font-size': 0,
          'font-size': `${hubFontPx}px`,
          'text-background-padding': `${hubPadPx}px`,
          'text-border-width': hubBorderPx,
          'text-border-opacity': showLeafLabels ? 0.5 : 0.78
        })
        .update();
    });
  }

  function stopActiveLayout() {
    if (activeLayout) {
      try {
        activeLayout.stop();
      } catch {
        // ignore if already stopped
      }
      activeLayout = null;
    }
    if (isLayoutRunning) {
      isLayoutRunning = false;
      callbacks.onLayoutStateChange?.(false);
    }
  }

  function applyNodeVisuals() {
    if (!cy) return;
    let maxDeg = 1;
    cy.nodes().forEach((n) => {
      const deg = n.degree();
      if (deg > maxDeg) maxDeg = deg;
    });

    cy.batch(() => {
      cy.nodes().forEach((node) => {
        const baseSize =
          nodeSizeMetric === 'uniform'
            ? 26
            : Math.round(20 + (Math.sqrt(node.degree()) / Math.sqrt(maxDeg)) * 28);
        const scaledSize = Math.max(10, Math.round(baseSize * nodeScale));
        const nextColor =
          nodeColorMode === 'role'
            ? getRoleColor(node.data('role'))
            : node.data('communityColor');
        node.data('size', scaledSize);
        node.data('color', nextColor);
      });
    });

    syncZoomLabels(true);
    scheduleOverlayRender();
  }

  function getClusterColor(clusterId) {
    if (clusterColorMap.has(clusterId)) return clusterColorMap.get(clusterId);
    return CLUSTER_COLORS[Math.abs(Number(clusterId) || 0) % CLUSTER_COLORS.length];
  }

  function isEdgePassingFilter(edge) {
    const edgeType = edge.data('type');
    const weight = Number(edge.data('weight'));
    if (!enabledEdgeTypes.has(edgeType)) return false;
    const isKeyEdge = ALWAYS_VISIBLE_EDGE_TYPES.has(edgeType);
    return weight > 0 && (isKeyEdge || weight >= minEdgeWeight);
  }

  function applyFilters() {
    if (!cy) return;

    const focusId = hoveredNodeId || selectedElementId;
    const focusEle = focusId ? cy.getElementById(focusId) : null;
    const focusNode = focusEle && focusEle.length === 1 && focusEle.isNode() ? focusEle : null;
    const connectedEdgeIds = new Set();
    const connectedNodeIds = new Set();

    if (focusNode) {
      connectedNodeIds.add(focusNode.id());
      focusNode.connectedEdges().forEach((e) => {
        if (
          activeClusterId !== null &&
          (e.data('sourceClusterId') !== activeClusterId ||
            e.data('targetClusterId') !== activeClusterId)
        ) {
          return;
        }
        if (!isEdgePassingFilter(e)) return;
        connectedEdgeIds.add(e.id());
        connectedNodeIds.add(e.source().id());
        connectedNodeIds.add(e.target().id());
      });
    }

    let shownEdges = 0;
    let eligibleTotal = 0;
    const denseMutedOverview = isDenseGraph && activeClusterId === null;

    cy.batch(() => {
      cy.nodes().forEach((node) => {
        const isFlagged = shadowFlaggedNodeIds.has(node.id());
        const inTab = activeClusterId === null || node.data('clusterId') === activeClusterId;
        if (!inTab && !isFlagged) {
          node.style('display', 'none');
          return;
        }
        node.style('display', 'element');
        if (isFlagged) {
          node.style('opacity', 1);
        } else if (focusNode) {
          node.style('opacity', connectedNodeIds.has(node.id()) ? 1 : 0.22);
        } else {
          node.style('opacity', 1);
        }
      });

      cy.edges().forEach((edge) => {
        const isFlaggedEdge = shadowFlaggedEdgeIds.has(edge.id());
        const inTab =
          activeClusterId === null ||
          (edge.data('sourceClusterId') === activeClusterId &&
            edge.data('targetClusterId') === activeClusterId);
        if (!inTab && !isFlaggedEdge) {
          edge.style('display', 'none');
          return;
        }

        eligibleTotal += 1;
        if (!isFlaggedEdge && !isEdgePassingFilter(edge)) {
          edge.style('display', 'none');
          return;
        }

        shownEdges += 1;
        edge.style('display', 'element');

        const isKeyEdge = ALWAYS_VISIBLE_EDGE_TYPES.has(edge.data('type'));
        const isCross = Boolean(edge.data('crossCluster'));
        const useDenseStyle =
          denseMutedOverview && !isFlaggedEdge && !(focusNode && connectedEdgeIds.has(edge.id()));
        edge.toggleClass('dense-muted-edge', useDenseStyle);

        if (isFlaggedEdge) {
          edge.style('opacity', 0.96);
        } else if (focusNode) {
          edge.style('opacity', connectedEdgeIds.has(edge.id()) ? 0.95 : 0.05);
        } else if (denseMutedOverview) {
          edge.style('opacity', isKeyEdge ? 0.28 : 0.14);
        } else if (activeClusterId === null) {
          if (isCross) {
            edge.style('opacity', isKeyEdge ? 0.55 : 0.12);
          } else {
            edge.style('opacity', isKeyEdge ? 0.92 : 0.52);
          }
        } else {
          edge.style('opacity', isKeyEdge ? 0.95 : 0.68);
        }
      });
    });

    callbacks.onVisibleEdgeCountChange?.(shownEdges, eligibleTotal);
    scheduleOverlayRender();
  }

  function getClusterRoots(clusterId) {
    const clusterNodes = cy.nodes().filter((n) => n.data('clusterId') === clusterId);
    const idSet = new Set(clusterNodes.map((n) => n.id()));
    const roots = clusterNodes.filter((n) => {
      const pid = n.data('parentId');
      return !pid || !idSet.has(pid);
    });
    return roots.length > 0 ? roots : clusterNodes.slice(0, 1);
  }

  function computeIslandPositions(clusters, useTreeInside) {
    const islands = clusters.map((cluster) => {
      const memberIds = clusterMembersMap.get(cluster.id) || [];
      const count = cluster.nodeCount ?? memberIds.length;
      return {
        cluster,
        memberIds,
        radius: Math.max(120, Math.sqrt(Math.max(count, 1)) * 42)
      };
    });

    const count = islands.length;
    const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
    const rows = Math.max(1, Math.ceil(count / cols));
    const maxRadius = islands.reduce((m, it) => Math.max(m, it.radius), 140);
    const cellSpan = maxRadius * 2 + 220;

    const positions = new Map();

    islands.forEach((island, idx) => {
      const row = Math.floor(idx / cols);
      const col = idx % cols;
      const cx = (col - (cols - 1) / 2) * cellSpan;
      const cyPos = (row - (rows - 1) / 2) * cellSpan;

      const memberIds = island.memberIds;
      const memberSet = new Set(memberIds);

      if (useTreeInside) {
        const childrenMap = new Map();
        const roots = [];
        for (const id of memberIds) {
          const node = cy.getElementById(id);
          const pid = node.data('parentId');
          if (!pid || !memberSet.has(pid)) {
            roots.push(id);
          } else {
            if (!childrenMap.has(pid)) childrenMap.set(pid, []);
            childrenMap.get(pid).push(id);
          }
        }

        const depthLevels = [];
        const visited = new Set();
        const queue = roots.map((id) => ({ id, depth: 0 }));
        while (queue.length > 0) {
          const { id, depth } = queue.shift();
          if (visited.has(id)) continue;
          visited.add(id);
          if (!depthLevels[depth]) depthLevels[depth] = [];
          depthLevels[depth].push(id);
          const kids = childrenMap.get(id) || [];
          for (const kid of kids) {
            if (!visited.has(kid)) queue.push({ id: kid, depth: depth + 1 });
          }
        }
        for (const id of memberIds) {
          if (!visited.has(id)) {
            const last = Math.max(0, depthLevels.length - 1);
            if (!depthLevels[last]) depthLevels[last] = [];
            depthLevels[last].push(id);
          }
        }

        const vGap = 76;
        const totalHeight = Math.max(1, depthLevels.length - 1) * vGap;
        depthLevels.forEach((levelIds, depth) => {
          const maxWidth = island.radius * 1.9;
          const hGap =
            levelIds.length > 1 ? Math.min(72, Math.max(46, maxWidth / levelIds.length)) : 0;
          const y = cyPos - totalHeight / 2 + depth * vGap;
          levelIds.forEach((id, i) => {
            const x = cx + (i - (levelIds.length - 1) / 2) * hGap;
            positions.set(id, { x, y });
          });
        });
      } else {
        const stepRadius = Math.max(48, island.radius / Math.sqrt(Math.max(memberIds.length, 1)));
        const ordered = [...memberIds].sort((a, b) => {
          const na = cy.getElementById(a);
          const nb = cy.getElementById(b);
          return (nb.data('size') || 28) - (na.data('size') || 28);
        });

        ordered.forEach((id, i) => {
          if (i === 0) {
            positions.set(id, { x: cx, y: cyPos });
            return;
          }
          const angle = i * 2.399963229728653; // golden angle
          const r = Math.min(island.radius * 0.96, stepRadius * Math.sqrt(i));
          positions.set(id, {
            x: cx + Math.cos(angle) * r,
            y: cyPos + Math.sin(angle) * r
          });
        });
      }
    });

    return positions;
  }

  function runLayout({ forceAnimate = false, fitAfter = true } = {}) {
    if (!cy || !graphData) return;
    stopActiveLayout();

    if (activeClusterId === null && !forceAnimate) {
      const positions = computeIslandPositions(graphData.clusters || [], layoutMode === 'tree');
      cy.batch(() => {
        cy.nodes().forEach((node) => {
          const pos = positions.get(node.id());
          if (pos) node.position(pos);
        });
      });
      if (fitAfter) cy.fit(cy.nodes(':visible'), 70);
      syncZoomLabels(true);
      scheduleOverlayRender();
      return;
    }

    const visibleNodes = cy.nodes(':visible');
    const visibleEdges = cy.edges(':visible');
    const visibleEles = visibleNodes.union(visibleEdges);
    const count = visibleNodes.length;

    if (layoutMode === 'tree') {
      const roots =
        activeClusterId !== null
          ? getClusterRoots(activeClusterId)
          : visibleNodes.filter((n) => !n.data('parentId'));
      const shouldAnimate = !isDenseGraph && (forceAnimate || count <= 90);
      const layout = visibleEles.layout({
        name: 'breadthfirst',
        directed: false,
        roots: roots.length > 0 ? roots : visibleNodes.slice(0, 1),
        spacingFactor: count > 200 ? 1.0 : count > 60 ? 1.15 : 1.55,
        avoidOverlap: !isDenseGraph,
        nodeDimensionsIncludeLabels: false,
        animate: shouldAnimate,
        animationDuration: shouldAnimate ? 320 : 0,
        padding: 60
      });
      activeLayout = layout;
      if (shouldAnimate) {
        isLayoutRunning = true;
        callbacks.onLayoutStateChange?.(true);
      }
      layout.one('layoutstop', () => {
        if (activeLayout === layout) activeLayout = null;
        isLayoutRunning = false;
        callbacks.onLayoutStateChange?.(false);
        if (fitAfter) cy.fit(visibleNodes, 60);
        syncZoomLabels(true);
        scheduleOverlayRender();
      });
      layout.run();
    } else {
      const shouldAnimate = !isDenseGraph && (forceAnimate || (count <= 100 && !isLargeGraph));
      const boundedIters = isDenseGraph
        ? 160
        : forceAnimate
          ? 900
          : count > 120
            ? 350
            : 650;
      const layout = visibleEles.layout({
        name: 'cose',
        randomize: !forceAnimate,
        animate: shouldAnimate,
        animationDuration: shouldAnimate ? (forceAnimate ? 1400 : 380) : 0,
        nodeRepulsion: () => (isDenseGraph ? 28000 : 9500),
        idealEdgeLength: () => (isDenseGraph ? 135 : count > 60 ? 105 : 120),
        nodeOverlap: isDenseGraph ? 24 : 26,
        gravity: isDenseGraph ? 0.12 : 0.35,
        numIter: boundedIters,
        coolingFactor: isDenseGraph ? 0.96 : 0.99,
        padding: 60
      });
      activeLayout = layout;
      if (shouldAnimate) {
        isLayoutRunning = true;
        callbacks.onLayoutStateChange?.(true);
      }
      layout.one('layoutstop', () => {
        if (activeLayout === layout) activeLayout = null;
        isLayoutRunning = false;
        callbacks.onLayoutStateChange?.(false);
        if (fitAfter) cy.fit(visibleNodes, 60);
        syncZoomLabels(true);
        scheduleOverlayRender();
      });
      layout.run();
    }
  }

  function serializeEdge(edge) {
    return {
      data: { ...edge.data() },
      source: { ...edge.source().data() },
      target: { ...edge.target().data() }
    };
  }

  function clearShadowFlags() {
    if (shadowPulseTimer) {
      clearInterval(shadowPulseTimer);
      shadowPulseTimer = null;
    }
    shadowPulseOn = false;
    shadowFlaggedNodeIds.clear();
    shadowFlaggedEdgeIds.clear();
    if (cy) {
      cy.batch(() => {
        cy.nodes().removeClass('shadow-flagged shadow-pulse');
        cy.edges().removeClass('shadow-flagged-edge');
      });
      applyFilters();
    }
  }

  function applyShadowFlags(shadowLinks = []) {
    if (!cy) return;
    shadowFlaggedNodeIds.clear();
    shadowFlaggedEdgeIds.clear();

    for (const link of Array.isArray(shadowLinks) ? shadowLinks : []) {
      if (link.externalNodeId) shadowFlaggedNodeIds.add(link.externalNodeId);
      if (link.edgeId) shadowFlaggedEdgeIds.add(link.edgeId);
    }

    cy.batch(() => {
      cy.nodes().removeClass('shadow-flagged shadow-pulse');
      cy.edges().removeClass('shadow-flagged-edge');
      for (const nid of shadowFlaggedNodeIds) {
        const ele = cy.getElementById(nid);
        if (ele && ele.length === 1) ele.addClass('shadow-flagged');
      }
      for (const eid of shadowFlaggedEdgeIds) {
        const ele = cy.getElementById(eid);
        if (ele && ele.length === 1) ele.addClass('shadow-flagged-edge');
      }
    });

    if (!shadowPulseTimer && shadowFlaggedNodeIds.size > 0) {
      shadowPulseTimer = setInterval(() => {
        if (!cy || shadowFlaggedNodeIds.size === 0) return;
        shadowPulseOn = !shadowPulseOn;
        cy.batch(() => {
          for (const nid of shadowFlaggedNodeIds) {
            const ele = cy.getElementById(nid);
            if (ele && ele.length === 1) ele.toggleClass('shadow-pulse', shadowPulseOn);
          }
        });
      }, 550);
    }

    applyFilters();
  }

  function destroy() {
    stopActiveLayout();
    clearShadowFlags();
    if (overlayRafId !== null) {
      cancelAnimationFrame(overlayRafId);
      overlayRafId = null;
    }
    if (cy) {
      cy.destroy();
      cy = null;
    }
    clearHullCanvas();
    if (minimapCanvasEl) {
      const ctx = minimapCanvasEl.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, minimapCanvasEl.width, minimapCanvasEl.height);
    }
    minimapTransform = null;
    graphData = null;
    hoveredNodeId = null;
    selectedElementId = null;
    activeClusterId = null;
    isDenseGraph = false;
    lastLabelStyleKey = '';
    hubNodeIds.clear();
    clusterColorMap.clear();
    clusterMembersMap.clear();
  }

  function init(container, nextCallbacks = {}) {
    containerEl = typeof container === 'string' ? document.querySelector(container) : container;
    callbacks = nextCallbacks || {};
    if (!containerEl) {
      throw new Error('Graph container element not found');
    }

    if (callbacks.hullCanvas) {
      hullCanvasEl =
        typeof callbacks.hullCanvas === 'string'
          ? document.querySelector(callbacks.hullCanvas)
          : callbacks.hullCanvas;
    } else {
      const existing = containerEl.parentElement?.querySelector('#hull-canvas');
      if (existing) {
        hullCanvasEl = existing;
      } else if (containerEl.parentElement) {
        const c = document.createElement('canvas');
        c.id = 'hull-canvas';
        c.className = 'hull-canvas';
        c.setAttribute('aria-hidden', 'true');
        containerEl.parentElement.insertBefore(c, containerEl);
        hullCanvasEl = c;
      }
    }

    if (callbacks.minimapCanvas) {
      bindMinimap(callbacks.minimapCanvas);
    }
  }

  function computeHubNodes(displayNodes, edges) {
    const hubs = new Set();
    const degreeById = new Map();
    const memberSets = new Map();
    const nodeById = new Map();

    for (const n of displayNodes) {
      nodeById.set(n.id, n);
      degreeById.set(n.id, 0);
      const cid = Number.isInteger(n.clusterId) ? n.clusterId : 0;
      if (!memberSets.has(cid)) memberSets.set(cid, new Set());
      memberSets.get(cid).add(n.id);
    }

    for (const e of edges) {
      if (degreeById.has(e.source)) degreeById.set(e.source, degreeById.get(e.source) + 1);
      if (degreeById.has(e.target)) degreeById.set(e.target, degreeById.get(e.target) + 1);
    }

    for (const [cid, memberSet] of memberSets.entries()) {
      if (cid < 0 || memberSet.size === 0) continue;
      const members = [...memberSet].map((id) => nodeById.get(id)).filter(Boolean);
      const roots = members.filter((n) => !n.parentId || !memberSet.has(n.parentId));
      const pool = roots.length > 0 ? roots : members;
      pool.sort((a, b) => {
        const degDiff = (degreeById.get(b.id) || 0) - (degreeById.get(a.id) || 0);
        if (degDiff !== 0) return degDiff;
        const sizeDiff = computeNodeSize(b) - computeNodeSize(a);
        if (sizeDiff !== 0) return sizeDiff;
        return String(a.id).localeCompare(String(b.id));
      });
      if (pool[0]) hubs.add(pool[0].id);
    }

    return hubs;
  }

  function load(clusters) {
    if (!containerEl) {
      throw new Error('Call graphEngine.init(container, callbacks) before load(clusters)');
    }
    if (typeof window.cytoscape !== 'function') {
      throw new Error('Cytoscape.js library failed to load');
    }

    destroy();
    graphData = clusters;
    baseWeights = { ...(clusters.meta?.effectiveWeights || clusters.meta?.weights || {}) };
    currentWeights = { ...baseWeights };
    enabledEdgeTypes.clear();
    Object.keys(EDGE_COLORS).forEach((t) => enabledEdgeTypes.add(t));

    clusterColorMap = new Map();
    for (const cluster of clusters.clusters || []) {
      clusterColorMap.set(
        cluster.id,
        cluster.color || CLUSTER_COLORS[Math.abs(Number(cluster.id) || 0) % CLUSTER_COLORS.length]
      );
    }

    const edgeEndpointIds = new Set();
    for (const edge of clusters.edges || []) {
      edgeEndpointIds.add(edge.source);
      edgeEndpointIds.add(edge.target);
    }
    const displayNodes = (clusters.nodes || []).filter(
      (node) =>
        (Number.isInteger(node.clusterId) && node.clusterId >= 0) || edgeEndpointIds.has(node.id)
    );

    clusterMembersMap = new Map();
    for (const node of displayNodes) {
      if (!clusterMembersMap.has(node.clusterId)) clusterMembersMap.set(node.clusterId, []);
      clusterMembersMap.get(node.clusterId).push(node.id);
    }

    hubNodeIds = computeHubNodes(displayNodes, clusters.edges || []);

    isLargeGraph = displayNodes.length > 250;
    isDenseGraph = displayNodes.length > DENSE_GRAPH_THRESHOLD;
    defaultMinEdgeWeight = isDenseGraph ? 0.45 : isLargeGraph ? 0.35 : 0.25;
    minEdgeWeight = defaultMinEdgeWeight;
    activeClusterId = null;

    const elements = [
      ...displayNodes.map((node) => {
        // Never pass `parent` to Cytoscape (prevents compound-box rendering)
        const { parent: _ignoredParent, ...safeNode } = node;
        const clusterId = Number.isInteger(node.clusterId) ? node.clusterId : 0;
        const isHub = hubNodeIds.has(node.id);
        return {
          group: 'nodes',
          classes: isHub ? 'hub-node' : undefined,
          data: {
            ...safeNode,
            clusterId,
            parentId: node.parentId ?? null,
            isHub,
            displayLabel: shortLabel(node),
            communityColor: getClusterColor(clusterId),
            color: nodeColorMode === 'role' ? getRoleColor(node.role) : getClusterColor(clusterId),
            size: computeNodeSize(node),
            borderStyle: node.isVisible ? 'solid' : 'dashed'
          }
        };
      }),
      ...(clusters.edges || []).map((edge) => ({
        group: 'edges',
        classes: isDenseGraph ? 'dense-muted-edge' : undefined,
        data: {
          ...edge,
          baseType: edge.type,
          baseWeight: edge.weight,
          edgeColor: EDGE_COLORS[edge.type] || '#64748b'
        }
      }))
    ];

    cy = window.cytoscape({
      container: containerEl,
      renderer: { name: 'canvas' }, // explicit standard 2D Canvas renderer (no WebGL)
      hideEdgesOnViewport: isDenseGraph,
      textureOnViewport: isDenseGraph,
      elements,
      minZoom: 0.08,
      maxZoom: 3.5,
      wheelSensitivity: 0.25,
      style: buildCytoscapeStyle()
    });

    cy.on('pan render layoutstop position', () => {
      scheduleOverlayRender();
    });

    cy.on('zoom', () => {
      syncZoomLabels();
      scheduleOverlayRender();
    });

    cy.on('mouseover', 'node', (evt) => {
      hoveredNodeId = evt.target.id();
      evt.target.addClass('hovered');
      applyFilters();
      callbacks.onHoverNode?.({ ...evt.target.data() });
    });

    cy.on('mouseout', 'node', (evt) => {
      evt.target.removeClass('hovered');
      hoveredNodeId = null;
      applyFilters();
      callbacks.onUnhoverNode?.();
    });

    cy.on('tap', 'node', (evt) => {
      selectedElementId = evt.target.id();
      applyFilters();
      callbacks.onSelectNode?.({ ...evt.target.data() });
    });

    cy.on('tap', 'edge', (evt) => {
      selectedElementId = evt.target.id();
      applyFilters();
      callbacks.onSelectEdge?.(serializeEdge(evt.target));
    });

    cy.on('tap', (evt) => {
      if (evt.target === cy) {
        selectedElementId = null;
        applyFilters();
        callbacks.onSelectBackground?.();
      }
    });

    applyNodeVisuals();
    applyFilters();
    runLayout();
    syncZoomLabels(true);
    scheduleOverlayRender();

    return {
      isLargeGraph,
      isDenseGraph,
      hideEdgesOnViewport: isDenseGraph,
      textureOnViewport: isDenseGraph,
      defaultMinEdgeWeight,
      baseWeights: { ...baseWeights },
      displayNodeCount: displayNodes.length
    };
  }

  function focusCluster(id) {
    activeClusterId = id === null || id === undefined ? null : Number(id);
    hoveredNodeId = null;
    if (cy) {
      cy.elements().removeClass('hovered');
    }
    applyFilters();
    runLayout();
  }

  function setLayout(name) {
    layoutMode = name === 'tree' ? 'tree' : 'force';
    runLayout();
  }

  function updateSignalWeights(weights) {
    currentWeights = { ...(weights || {}) };
    if (!cy) return null;

    cy.batch(() => {
      cy.edges().forEach((edge) => {
        const signals = edge.data('signals');
        if (signals) {
          const { weight, dominantType, contributions } = computeWeightedEdge(signals, currentWeights);
          edge.data('weight', weight);
          edge.data('type', dominantType);
          edge.data('edgeColor', EDGE_COLORS[dominantType] || '#64748b');
          edge.data('contributions', contributions);
          return;
        }

        const baseType = edge.data('baseType') || edge.data('type');
        const baseWeight = Number(edge.data('baseWeight') ?? edge.data('weight') ?? 0);
        const weightKey = EDGE_TYPE_TO_WEIGHT_KEY[baseType];
        const originalCoeff = Number(baseWeights[weightKey] ?? 0);
        const nextCoeff = Number(currentWeights[weightKey] ?? 0);
        const scaled =
          originalCoeff > 0
            ? baseWeight * (nextCoeff / originalCoeff)
            : nextCoeff > 0
              ? Math.min(1, baseWeight)
              : 0;
        edge.data('weight', Math.min(1, Math.max(0, Math.round(scaled * 10000) / 10000)));
      });
    });

    applyFilters();
    const selectedEdge = cy.edges(':selected');
    if (selectedEdge.length === 1) {
      const payload = serializeEdge(selectedEdge[0]);
      callbacks.onSelectEdge?.(payload);
      return payload;
    }
    return null;
  }

  function setMinEdgeWeight(val) {
    minEdgeWeight = Number(val);
    applyFilters();
  }

  function resize() {
    if (!cy) {
      syncHullCanvasSize();
      return;
    }
    cy.resize();
    syncHullCanvasSize();
    syncZoomLabels();
    scheduleOverlayRender();
  }

  function zoomBy(factor) {
    if (!cy) return;
    const nextZoom = Math.min(cy.maxZoom(), Math.max(cy.minZoom(), cy.zoom() * factor));
    cy.zoom({
      level: nextZoom,
      renderedPosition: { x: cy.width() * 0.5, y: cy.height() * 0.5 }
    });
    syncZoomLabels();
    scheduleOverlayRender();
  }

  function zoomIn() {
    zoomBy(1.25);
  }

  function zoomOut() {
    zoomBy(0.8);
  }

  function setShowClusterHulls(enabled) {
    showClusterHulls = Boolean(enabled);
    if (!showClusterHulls) {
      clearHullCanvas();
    } else {
      scheduleOverlayRender();
    }
  }

  function setNodeSizeMetric(metric) {
    nodeSizeMetric = metric === 'uniform' ? 'uniform' : 'degree';
    applyNodeVisuals();
  }

  function setNodeColorMode(mode) {
    nodeColorMode = mode === 'role' ? 'role' : 'community';
    applyNodeVisuals();
  }

  function setNodeScale(scale) {
    const parsed = Number(scale);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    nodeScale = Math.min(2.5, Math.max(0.4, parsed));
    applyNodeVisuals();
  }

  function setShowAllLabels(enabled) {
    showAllLabels = Boolean(enabled);
    applyNodeVisuals();
  }

  function toggleLayoutPlayback() {
    if (!cy) return false;
    if (isLayoutRunning) {
      stopActiveLayout();
      return false;
    }
    runLayout({ forceAnimate: true, fitAfter: false });
    return isLayoutRunning;
  }

  function exportPng({ download = true } = {}) {
    if (!cy) return null;
    const blob = cy.png({
      output: 'blob',
      bg: '#0f172a',
      full: true,
      scale: 2
    });
    let filename = 'stratum-overview.png';
    if (activeClusterId !== null && graphData) {
      const cluster = (graphData.clusters || []).find((c) => c.id === activeClusterId);
      const slug = (cluster?.name || `c${activeClusterId}`)
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-|-$/g, '')
        .toLowerCase();
      filename = `stratum-c${activeClusterId}-${slug}.png`;
    }
    if (download) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.download = filename;
      a.href = url;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    return { blob, filename };
  }

  function toggleEdgeType(edgeType) {
    if (enabledEdgeTypes.has(edgeType)) {
      enabledEdgeTypes.delete(edgeType);
    } else {
      enabledEdgeTypes.add(edgeType);
    }
    applyFilters();
    return enabledEdgeTypes.has(edgeType);
  }

  function resetFilters() {
    activeClusterId = null;
    hoveredNodeId = null;
    selectedElementId = null;
    minEdgeWeight = defaultMinEdgeWeight;
    enabledEdgeTypes.clear();
    Object.keys(EDGE_COLORS).forEach((t) => enabledEdgeTypes.add(t));
    if (cy) {
      cy.elements().unselect().removeClass('hovered');
    }
    applyFilters();
    runLayout();
  }

  function focusElementById(id) {
    if (!cy) return;
    const ele = cy.getElementById(id);
    if (!ele || ele.length === 0) return;

    if (ele.isNode() && activeClusterId !== null && ele.data('clusterId') !== activeClusterId) {
      activeClusterId = ele.data('clusterId');
      callbacks.onClusterTabSync?.(activeClusterId);
      applyFilters();
      runLayout();
    } else if (ele.isEdge() && activeClusterId !== null) {
      const sc = ele.data('sourceClusterId');
      const tc = ele.data('targetClusterId');
      if (sc !== activeClusterId || tc !== activeClusterId) {
        activeClusterId = null;
        callbacks.onClusterTabSync?.(null);
        applyFilters();
        runLayout();
      }
    }

    cy.elements().unselect();
    ele.select();
    selectedElementId = ele.id();
    applyFilters();

    if (ele.isNode()) {
      cy.animate({ center: { eles: ele }, duration: 220 });
      callbacks.onSelectNode?.({ ...ele.data() });
    } else {
      callbacks.onSelectEdge?.(serializeEdge(ele));
    }
  }

  function centerAndInspectNode(id) {
    if (!cy || !id) return;
    const ele = cy.getElementById(id);
    if (!ele || ele.length === 0 || !ele.isNode()) return;
    ele.style('display', 'element');
    cy.animate({ center: { eles: ele }, duration: 220 });
    callbacks.onSelectNode?.({ ...ele.data() });
  }

  function clearSelection() {
    selectedElementId = null;
    if (cy) {
      cy.elements().unselect();
    }
    applyFilters();
  }

  function getConnectedEdges(nodeId) {
    if (!cy) return [];
    const ele = cy.getElementById(nodeId);
    if (!ele || ele.length === 0 || !ele.isNode()) return [];
    const edges = [];
    ele.connectedEdges().forEach((e) => {
      const other = e.source().id() === nodeId ? e.target() : e.source();
      edges.push({
        id: e.id(),
        otherId: other.id(),
        otherLabel: other.data('label')
      });
    });
    return edges;
  }

  function getNodeData(id) {
    if (!cy || !id) return null;
    const ele = cy.getElementById(id);
    return ele && ele.length === 1 && ele.isNode() ? { ...ele.data() } : null;
  }

  function getState() {
    return {
      activeClusterId,
      layoutMode,
      nodeSizeMetric,
      nodeColorMode,
      nodeScale,
      showAllLabels,
      showClusterHulls,
      isLayoutRunning,
      isLargeGraph,
      isDenseGraph,
      hideEdgesOnViewport: cy ? Boolean(cy.options?.().hideEdgesOnViewport ?? isDenseGraph) : false,
      textureOnViewport: cy ? Boolean(cy.options?.().textureOnViewport ?? isDenseGraph) : false,
      zoom: cy ? cy.zoom() : 1,
      minEdgeWeight,
      defaultMinEdgeWeight,
      baseWeights: { ...baseWeights },
      currentWeights: { ...currentWeights },
      enabledEdgeTypes: new Set(enabledEdgeTypes),
      displayNodeCount: cy ? cy.nodes().length : 0,
      hasGraph: Boolean(cy)
    };
  }

  function getDebugSnapshot() {
    if (!cy) return null;
    const hubIds = [];
    const leafIds = [];
    cy.nodes(':visible').forEach((n) => {
      if (n.hasClass('hub-node')) hubIds.push(n.id());
      else leafIds.push(n.id());
    });
    const sampleHub = hubIds.length > 0 ? cy.getElementById(hubIds[0]) : null;
    const sampleLeaf = leafIds.length > 0 ? cy.getElementById(leafIds[0]) : null;
    const denseEdgeCount = cy.edges(':visible.dense-muted-edge').length;
    return {
      zoom: cy.zoom(),
      pan: cy.pan(),
      extent: cy.extent(),
      hubCount: hubIds.length,
      leafCount: leafIds.length,
      sampleHubTextOpacity: sampleHub ? Number(sampleHub.style('text-opacity')) : null,
      sampleLeafTextOpacity: sampleLeaf ? Number(sampleLeaf.style('text-opacity')) : null,
      sampleHubFontSize: sampleHub ? sampleHub.style('font-size') : null,
      denseEdgeCount,
      visibleEdgeCount: cy.edges(':visible').length,
      isDenseGraph,
      hideEdgesOnViewport: isDenseGraph,
      textureOnViewport: isDenseGraph
    };
  }

  return {
    init,
    bindMinimap,
    refreshMinimap: () => scheduleOverlayRender(),
    load,
    focusCluster,
    setLayout,
    setNodeSizeMetric,
    setNodeColorMode,
    setNodeScale,
    setShowAllLabels,
    setShowClusterHulls,
    toggleLayoutPlayback,
    stopLayout: stopActiveLayout,
    updateSignalWeights,
    setMinEdgeWeight,
    resize,
    zoomIn,
    zoomOut,
    setZoomForTest: (z) => {
      if (!cy) return;
      cy.zoom({ level: z, renderedPosition: { x: cy.width() * 0.5, y: cy.height() * 0.5 } });
      syncZoomLabels(true);
      scheduleOverlayRender();
    },
    exportPng,
    fit: (padding = 60) => {
      if (!cy) return;
      cy.fit(cy.nodes(':visible'), padding);
      syncZoomLabels(true);
      scheduleOverlayRender();
    },
    relayout: () => runLayout({ fitAfter: true }),
    toggleEdgeType,
    resetFilters,
    focusElementById,
    centerAndInspectNode,
    clearSelection,
    applyShadowFlags,
    clearShadowFlags,
    getClusterColor,
    getConnectedEdges,
    getNodeData,
    getState,
    getDebugSnapshot,
    destroy
  };
}
