import { UndirectedGraph } from 'graphology';

// Starting coefficients from docs/STRATUM.md
export const DEFAULT_WEIGHTS = {
  w1: 0.30, // hierarchy
  w2: 0.20, // tokenShare
  w3: 0.25, // eventBinding
  w4: 0.15, // dataBinding
  w5: 0.10  // spatialNear
};

const WEIGHT_KEYS = ['w1', 'w2', 'w3', 'w4', 'w5'];

export const MAX_TREE_DISTANCE = 2;
export const SPATIAL_CELL_SIZE_PX = 200;
export const SPATIAL_TOP_K_NEIGHBORS = 6;
export const SPATIAL_MAX_CHECKS_PER_NODE = 64;
export const MAX_TOKEN_FREQUENCY_ABSOLUTE = 40;
export const MAX_TOKEN_FREQUENCY_RATIO = 0.12;
export const MAX_TOKEN_NEIGHBORS_PER_NODE = 8;
export const MAX_WEAK_EDGES_PER_NODE = 6;
export const DEFAULT_MIN_EDGE_WEIGHT = 0.05;
export const MAX_STATE_KEY_CLIQUE = 20;

const FLAG_HIERARCHY_DIRECT = 1;
const FLAG_EVENT = 2;
const FLAG_DATA = 4;
const FLAG_BEHAVIORAL = 8;

function round4(n) {
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

function clampUnit(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, round4(n)));
}

function pairKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function formatNodeLabel(node) {
  if (!node) return 'unknown';
  return node.label || node.role || node.path || node.id || 'unknown';
}

function hasPositiveBounds(node) {
  const b = node.bounds;
  return Boolean(
    b &&
      Number.isFinite(b.x) &&
      Number.isFinite(b.y) &&
      Number.isFinite(b.w) &&
      Number.isFinite(b.h) &&
      b.w > 0 &&
      b.h > 0
  );
}

function boxGapPx(a, b) {
  const dx = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.hypot(dx, dy);
}

function hasBehavioralEvent(node) {
  const events = node?.signals?.events;
  if (!Array.isArray(events) || events.length === 0) return false;
  for (let i = 0; i < events.length; i += 1) {
    if (events[i] && events[i].confidence === 'behavioral') return true;
  }
  return false;
}

/**
 * Rescales active signal weights proportionally so they sum to 1.0.
 */
export function renormalizeWeights(baseWeights, availability) {
  const active = {};
  let sum = 0;

  for (const key of WEIGHT_KEYS) {
    const raw = baseWeights[key];
    const value = availability[key] && Number.isFinite(raw) && raw > 0 ? raw : 0;
    active[key] = value;
    sum += value;
  }

  const effective = { w1: 0, w2: 0, w3: 0, w4: 0, w5: 0 };
  if (sum <= 0) return effective;

  const activeKeys = WEIGHT_KEYS.filter((k) => active[k] > 0);
  let running = 0;
  for (let i = 0; i < activeKeys.length; i += 1) {
    const key = activeKeys[i];
    if (i === activeKeys.length - 1) {
      effective[key] = round4(Math.max(0, 1 - running));
    } else {
      const scaled = round4(active[key] / sum);
      effective[key] = scaled;
      running += scaled;
    }
  }

  return effective;
}

/**
 * Keeps only up to `limit` strongest weak candidates per node without sorting all candidates.
 */
function pushTopWeak(perNodeMap, nodeId, item, limit) {
  let list = perNodeMap.get(nodeId);
  if (!list) {
    perNodeMap.set(nodeId, [item]);
    return;
  }
  if (list.length < limit) {
    list.push(item);
    return;
  }
  let minIdx = 0;
  let minW = list[0].weight;
  for (let i = 1; i < list.length; i += 1) {
    if (list[i].weight < minW) {
      minW = list[i].weight;
      minIdx = i;
    }
  }
  if (item.weight > minW) {
    list[minIdx] = item;
  }
}

/**
 * Keeps only up to `limit` nearest spatial neighbors (smallest gapPx) per node.
 */
function pushTopNearest(list, neighborIdx, gapPx, limit) {
  if (list.length < limit) {
    list.push({ idx: neighborIdx, gap: gapPx });
    return;
  }
  let maxIdx = 0;
  let maxGap = list[0].gap;
  for (let i = 1; i < list.length; i += 1) {
    if (list[i].gap > maxGap) {
      maxGap = list[i].gap;
      maxIdx = i;
    }
  }
  if (gapPx < maxGap) {
    list[maxIdx] = { idx: neighborIdx, gap: gapPx };
  }
}

/**
 * Links members of a sparse inverted-index bucket using a bounded circular chain
 * (at most `maxNeighbors` undirected neighbors per node — never an all-pairs clique).
 */
function addBoundedBucketEdges(memberIds, maxNeighbors, onPair) {
  const len = memberIds.length;
  if (len < 2) return;
  const forwardSteps = Math.max(1, Math.min(len - 1, Math.ceil(maxNeighbors / 2)));
  for (let i = 0; i < len; i += 1) {
    const a = memberIds[i];
    for (let step = 1; step <= forwardSteps; step += 1) {
      const j = (i + step) % len;
      if (j === i) continue;
      onPair(a, memberIds[j]);
    }
  }
}

/**
 * Builds an undirected weighted graphology Graph from v2.0 topology.json data
 * using strictly universal fields (never reads platformRaw) in ~O(N) time & memory.
 */
export function buildGraph(topology, options = {}) {
  const baseWeights = { ...DEFAULT_WEIGHTS, ...(options.weights || {}) };
  const maxTreeDistance = options.maxTreeDistance ?? MAX_TREE_DISTANCE;
  const cellSizePx = options.spatialCellSizePx ?? SPATIAL_CELL_SIZE_PX;
  const spatialTopK = options.spatialTopKNeighbors ?? SPATIAL_TOP_K_NEIGHBORS;
  const spatialMaxChecks = options.spatialMaxChecksPerNode ?? SPATIAL_MAX_CHECKS_PER_NODE;
  const maxTokenAbsolute = options.maxTokenFrequencyAbsolute ?? MAX_TOKEN_FREQUENCY_ABSOLUTE;
  const maxTokenRatio = options.maxTokenFrequencyRatio ?? MAX_TOKEN_FREQUENCY_RATIO;
  const maxTokenNeighbors = options.maxTokenNeighborsPerNode ?? MAX_TOKEN_NEIGHBORS_PER_NODE;
  const minEdgeWeight = Number.isFinite(options.minEdgeWeight)
    ? Math.max(0, options.minEdgeWeight)
    : DEFAULT_MIN_EDGE_WEIGHT;
  const excludeRoot = options.excludeRoot ?? true;

  const allNodes = Array.isArray(topology.nodes) ? topology.nodes : [];
  const excludedIds = new Set();
  const excludedRootNodes = [];
  if (excludeRoot) {
    for (let i = 0; i < allNodes.length; i += 1) {
      if (allNodes[i].parentId === null) {
        excludedIds.add(allNodes[i].id);
        excludedRootNodes.push(allNodes[i]);
      }
    }
  }

  const nodes = [];
  const nodeMap = new Map();
  for (let i = 0; i < allNodes.length; i += 1) {
    const n = allNodes[i];
    if (excludedIds.has(n.id)) continue;
    const cleaned = {
      id: n.id,
      role: n.role,
      label: n.label,
      path: n.path,
      parentId: excludedIds.has(n.parentId) ? null : n.parentId,
      childrenIds: Array.isArray(n.childrenIds)
        ? n.childrenIds.filter((cid) => !excludedIds.has(cid))
        : [],
      bounds: n.bounds,
      isVisible: n.isVisible,
      signals: n.signals
    };
    nodes.push(cleaned);
    nodeMap.set(cleaned.id, cleaned);
  }

  const rawEdges = Array.isArray(topology.edges) ? topology.edges : [];
  const candidates = new Map(); // `${minId}:${maxId}` -> compact entry

  const ensureCandidate = (id1, id2) => {
    if (id1 === id2) return null;
    if (!nodeMap.has(id1) || !nodeMap.has(id2)) return null;
    const a = id1 < id2 ? id1 : id2;
    const b = id1 < id2 ? id2 : id1;
    const key = `${a}:${b}`;
    let entry = candidates.get(key);
    if (!entry) {
      entry = {
        a,
        b,
        treeDist: 99,
        flags: 0,
        spatialGapPx: Infinity,
        eventEv: null,
        dataEv: null
      };
      candidates.set(key, entry);
    }
    return entry;
  };

  // 1. hierarchy: direct parentId -> child + immediate adjacent siblings ONLY (never sibling cliques)
  let hasHierarchyLinks = false;
  const childrenByParent = new Map();

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (typeof node.parentId === 'string' && nodeMap.has(node.parentId)) {
      const entry = ensureCandidate(node.parentId, node.id);
      if (entry) {
        entry.treeDist = 1;
        entry.flags |= FLAG_HIERARCHY_DIRECT;
        hasHierarchyLinks = true;
      }
      let kids = childrenByParent.get(node.parentId);
      if (!kids) {
        kids = [];
        childrenByParent.set(node.parentId, kids);
      }
      kids.push(node.id);
    }
  }

  // Respect childrenIds order when available, falling back to document order
  for (const [parentId, fallbackKids] of childrenByParent.entries()) {
    const parent = nodeMap.get(parentId);
    const ordered =
      parent && Array.isArray(parent.childrenIds) && parent.childrenIds.length >= 2
        ? parent.childrenIds.filter((cid) => nodeMap.has(cid))
        : fallbackKids;
    for (let i = 0; i < ordered.length - 1; i += 1) {
      const entry = ensureCandidate(ordered[i], ordered[i + 1]);
      if (entry && entry.treeDist > 2) {
        entry.treeDist = 2;
        hasHierarchyLinks = true;
      }
    }
  }

  // 2. tokenShare (classShare): inverted index Map<token, nodeIdx[]> in one pass.
  //    Skip utility/layout classes appearing on > Math.max(40, totalNodes * 0.12) nodes,
  //    and cap outgoing tokenShare edges per node to top 8 strongest matches.
  const tokenIndex = new Map();
  for (let i = 0; i < nodes.length; i += 1) {
    const toks = nodes[i].signals?.tokens;
    if (!Array.isArray(toks) || toks.length === 0) continue;
    const seenLocal = toks.length > 1 ? new Set() : null;
    for (let j = 0; j < toks.length; j += 1) {
      const tok = toks[j];
      if (typeof tok !== 'string' || tok.length === 0) continue;
      if (seenLocal) {
        if (seenLocal.has(tok)) continue;
        seenLocal.add(tok);
      }
      let bucket = tokenIndex.get(tok);
      if (!bucket) {
        bucket = [];
        tokenIndex.set(tok, bucket);
      }
      bucket.push(i);
    }
  }

  const maxTokenCount = Math.max(maxTokenAbsolute, Math.floor(nodes.length * maxTokenRatio));
  const ignoredTokens = [];
  const filteredTokensByNode = new Map();
  let hasUsableTokenPairs = false;

  for (const [tok, memberIndices] of tokenIndex.entries()) {
    if (memberIndices.length > maxTokenCount) {
      ignoredTokens.push(tok);
      continue;
    }
    if (memberIndices.length < 2) continue;
    hasUsableTokenPairs = true;

    for (let i = 0; i < memberIndices.length; i += 1) {
      const nid = nodes[memberIndices[i]].id;
      let arr = filteredTokensByNode.get(nid);
      if (!arr) {
        arr = [];
        filteredTokensByNode.set(nid, arr);
      }
      arr.push(tok);
    }

    addBoundedBucketEdges(memberIndices, maxTokenNeighbors, (idxA, idxB) => {
      ensureCandidate(nodes[idxA].id, nodes[idxB].id);
    });
  }
  tokenIndex.clear();

  // 3. stateKeys inverted index (bounded when fanout is large)
  const stateIndex = new Map();
  const stateKeysByNode = new Map();
  let hasSharedStateKeys = false;
  for (let i = 0; i < nodes.length; i += 1) {
    const keys = nodes[i].signals?.stateKeys;
    if (!Array.isArray(keys) || keys.length === 0) continue;
    const unique = [...new Set(keys.filter((k) => typeof k === 'string' && k.length > 0))];
    if (unique.length === 0) continue;
    stateKeysByNode.set(nodes[i].id, unique);
    for (let j = 0; j < unique.length; j += 1) {
      const key = unique[j];
      let bucket = stateIndex.get(key);
      if (!bucket) {
        bucket = [];
        stateIndex.set(key, bucket);
      }
      bucket.push(nodes[i].id);
    }
  }

  for (const memberIds of stateIndex.values()) {
    if (memberIds.length < 2) continue;
    hasSharedStateKeys = true;
    if (memberIds.length <= MAX_STATE_KEY_CLIQUE) {
      for (let i = 0; i < memberIds.length; i += 1) {
        for (let j = i + 1; j < memberIds.length; j += 1) {
          ensureCandidate(memberIds[i], memberIds[j]);
        }
      }
    } else {
      addBoundedBucketEdges(memberIds, maxTokenNeighbors, (a, b) => {
        ensureCandidate(a, b);
      });
    }
  }
  stateIndex.clear();

  // 4. Static edges from topology.json (keep 100% of hierarchy, eventBinding, dataBinding)
  let hasEventEdges = false;
  let hasDataEdges = false;

  for (let i = 0; i < rawEdges.length; i += 1) {
    const edge = rawEdges[i];
    if (excludedIds.has(edge.source) || excludedIds.has(edge.target)) continue;
    const entry = ensureCandidate(edge.source, edge.target);
    if (!entry) continue;

    if (edge.type === 'hierarchy') {
      entry.treeDist = 1;
      entry.flags |= FLAG_HIERARCHY_DIRECT;
      hasHierarchyLinks = true;
    } else if (edge.type === 'eventBinding') {
      hasEventEdges = true;
      entry.flags |= FLAG_EVENT;
      if (edge.confidence === 'behavioral') entry.flags |= FLAG_BEHAVIORAL;
      if (!entry.eventEv) entry.eventEv = [];
      if (Array.isArray(edge.evidence)) entry.eventEv.push(...edge.evidence);
      else if (edge.evidence) entry.eventEv.push(String(edge.evidence));
    } else if (edge.type === 'dataBinding') {
      hasDataEdges = true;
      entry.flags |= FLAG_DATA;
      if (edge.confidence === 'behavioral') entry.flags |= FLAG_BEHAVIORAL;
      if (!entry.dataEv) entry.dataEv = [];
      if (Array.isArray(edge.evidence)) entry.dataEv.push(...edge.evidence);
      else if (edge.evidence) entry.dataEv.push(String(edge.evidence));
    }
  }

  // 5. spatialNear (visualNear): 2D spatial hash grid (CELL_SIZE = 200px) keyed by
  //    `${Math.floor(x / 200)},${Math.floor(y / 200)}` storing Map<string, number[]> of
  //    node indices. Only compare same cell + 8 adjacent cells; cap each node to top 6 nearest.
  const grid = new Map(); // Map<string, number[]>
  const visibleIndices = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node.isVisible || !hasPositiveBounds(node)) continue;
    visibleIndices.push(i);
    const b = node.bounds;
    const gKey = `${Math.floor(b.x / cellSizePx)},${Math.floor(b.y / cellSizePx)}`;
    let bucket = grid.get(gKey);
    if (!bucket) {
      bucket = [];
      grid.set(gKey, bucket);
    }
    bucket.push(i);
  }

  const nearestByNode = new Map(); // nodeIdx -> Array<{ idx, gap }>
  for (let v = 0; v < visibleIndices.length; v += 1) {
    const i = visibleIndices[v];
    const b = nodes[i].bounds;
    const cx = Math.floor(b.x / cellSizePx);
    const cy = Math.floor(b.y / cellSizePx);
    let checks = 0;

    let myNearest = nearestByNode.get(i);
    if (!myNearest) {
      myNearest = [];
      nearestByNode.set(i, myNearest);
    }

    for (let dx = -1; dx <= 1 && checks < spatialMaxChecks; dx += 1) {
      for (let dy = -1; dy <= 1 && checks < spatialMaxChecks; dy += 1) {
        const bucket = grid.get(`${cx + dx},${cy + dy}`);
        if (!bucket) continue;
        for (let k = 0; k < bucket.length && checks < spatialMaxChecks; k += 1) {
          const j = bucket[k];
          if (j <= i) continue;
          checks += 1;
          const gap = boxGapPx(b, nodes[j].bounds);
          if (gap <= cellSizePx) {
            pushTopNearest(myNearest, j, gap, spatialTopK);
            let otherNearest = nearestByNode.get(j);
            if (!otherNearest) {
              otherNearest = [];
              nearestByNode.set(j, otherNearest);
            }
            pushTopNearest(otherNearest, i, gap, spatialTopK);
          }
        }
      }
    }
  }
  grid.clear();

  for (const [i, neighbors] of nearestByNode.entries()) {
    const idA = nodes[i].id;
    for (let k = 0; k < neighbors.length; k += 1) {
      const nb = neighbors[k];
      const entry = ensureCandidate(idA, nodes[nb.idx].id);
      if (entry && nb.gap < entry.spatialGapPx) {
        entry.spatialGapPx = nb.gap;
      }
    }
  }
  nearestByNode.clear();

  const availability = {
    w1: hasHierarchyLinks,
    w2: hasUsableTokenPairs,
    w3: hasEventEdges,
    w4: hasDataEdges || hasSharedStateKeys,
    w5: visibleIndices.length >= 2
  };

  // Platform-aware weight renormalization
  const effectiveWeights = renormalizeWeights(baseWeights, availability);

  // Score candidates directly, apply minEdgeWeight pre-filter BEFORE Graphology insertion,
  // and cap tokenShare (top 8) and spatialNear (top 6) per node separately.
  const acceptedMustKeep = [];
  const topTokenPerNode = new Map();
  const topSpatialPerNode = new Map();
  let totalTokenCandidates = 0;
  let totalSpatialCandidates = 0;
  let filteredBelowMinWeight = 0;

  for (const entry of candidates.values()) {
    const hierarchyScore =
      entry.treeDist <= maxTreeDistance ? 1 / entry.treeDist : 0;

    const toksA = filteredTokensByNode.get(entry.a);
    const toksB = filteredTokensByNode.get(entry.b);
    let sharedTokenCount = 0;
    let tokenShareScore = 0;
    if (toksA && toksB) {
      const smaller = toksA.length <= toksB.length ? toksA : toksB;
      const larger = toksA.length <= toksB.length ? toksB : toksA;
      for (let i = 0; i < smaller.length; i += 1) {
        if (larger.includes(smaller[i])) sharedTokenCount += 1;
      }
      if (sharedTokenCount > 0) {
        const union = toksA.length + toksB.length - sharedTokenCount;
        tokenShareScore = union > 0 ? sharedTokenCount / union : 0;
      }
    }

    const hasEvent = (entry.flags & FLAG_EVENT) !== 0;
    const eventScore = hasEvent ? 1 : 0;

    const statesA = stateKeysByNode.get(entry.a);
    const statesB = stateKeysByNode.get(entry.b);
    let sharedStateCount = 0;
    let dataScore = (entry.flags & FLAG_DATA) !== 0 ? 1 : 0;
    if (dataScore === 0 && statesA && statesB) {
      for (let i = 0; i < statesA.length; i += 1) {
        if (statesB.includes(statesA[i])) sharedStateCount += 1;
      }
      if (sharedStateCount > 0) {
        const union = statesA.length + statesB.length - sharedStateCount;
        dataScore = union > 0 ? sharedStateCount / union : 0;
      }
    }

    const spatialScore =
      Number.isFinite(entry.spatialGapPx) && entry.spatialGapPx <= cellSizePx
        ? Math.max(0, 1 - entry.spatialGapPx / cellSizePx)
        : 0;

    const w1s = effectiveWeights.w1 * hierarchyScore;
    const w2s = effectiveWeights.w2 * tokenShareScore;
    const w3s = effectiveWeights.w3 * eventScore;
    const w4s = effectiveWeights.w4 * dataScore;
    const w5s = effectiveWeights.w5 * spatialScore;

    const weight = clampUnit(w1s + w2s + w3s + w4s + w5s);
    if (weight <= 0 || weight < minEdgeWeight) {
      filteredBelowMinWeight += 1;
      continue;
    }

    let dominantType = 'hierarchy';
    let bestScore = w1s;
    if (w2s > bestScore) { bestScore = w2s; dominantType = 'tokenShare'; }
    if (w3s > bestScore) { bestScore = w3s; dominantType = 'eventBinding'; }
    if (w4s > bestScore) { bestScore = w4s; dominantType = 'dataBinding'; }
    if (w5s > bestScore) { dominantType = 'spatialNear'; }

    const isMustKeep =
      (entry.flags & (FLAG_HIERARCHY_DIRECT | FLAG_EVENT | FLAG_DATA)) !== 0 ||
      dominantType === 'hierarchy' ||
      dominantType === 'eventBinding' ||
      dominantType === 'dataBinding';

    const record = {
      entry,
      type: dominantType,
      weight,
      sharedTokenCount,
      sharedStateCount,
      hierarchyScore,
      spatialScore
    };

    if (isMustKeep) {
      acceptedMustKeep.push(record);
    } else if (dominantType === 'tokenShare') {
      totalTokenCandidates += 1;
      pushTopWeak(topTokenPerNode, entry.a, record, maxTokenNeighbors);
      pushTopWeak(topTokenPerNode, entry.b, record, maxTokenNeighbors);
    } else {
      totalSpatialCandidates += 1;
      pushTopWeak(topSpatialPerNode, entry.a, record, spatialTopK);
      pushTopWeak(topSpatialPerNode, entry.b, record, spatialTopK);
    }
  }

  // Deduplicate retained top-8 tokenShare and top-6 spatialNear edges per node
  const acceptedWeakSet = new Set();
  for (const list of topTokenPerNode.values()) {
    for (let i = 0; i < list.length; i += 1) acceptedWeakSet.add(list[i]);
  }
  topTokenPerNode.clear();
  for (const list of topSpatialPerNode.values()) {
    for (let i = 0; i < list.length; i += 1) acceptedWeakSet.add(list[i]);
  }
  topSpatialPerNode.clear();
  const cappedWeakEdges = Math.max(
    0,
    totalTokenCandidates + totalSpatialCandidates - acceptedWeakSet.size
  );

  const graph = new UndirectedGraph({ multi: false, allowSelfLoops: false });
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    graph.addNode(n.id, {
      id: n.id,
      role: n.role,
      label: formatNodeLabel(n),
      path: n.path,
      isVisible: n.isVisible
    });
  }

  const builtEdges = [];
  const edgeCountsByType = {
    hierarchy: 0,
    tokenShare: 0,
    eventBinding: 0,
    dataBinding: 0,
    spatialNear: 0
  };
  let edgeIdx = 1;

  const emitEdge = (rec) => {
    const { entry } = rec;
    const nodeA = nodeMap.get(entry.a);
    const nodeB = nodeMap.get(entry.b);
    const labelA = formatNodeLabel(nodeA);
    const labelB = formatNodeLabel(nodeB);
    const hasEvent = (entry.flags & FLAG_EVENT) !== 0;
    const hasData = (entry.flags & FLAG_DATA) !== 0;
    const isBehavioral =
      (entry.flags & FLAG_BEHAVIORAL) !== 0 ||
      (hasEvent && (hasBehavioralEvent(nodeA) || hasBehavioralEvent(nodeB)));
    const hasStatic =
      (entry.flags & FLAG_HIERARCHY_DIRECT) !== 0 ||
      rec.sharedTokenCount > 0 ||
      hasEvent ||
      hasData ||
      rec.sharedStateCount > 0;
    const confidence = isBehavioral ? 'behavioral' : hasStatic ? 'static' : 'inferred';

    const evidence = [];
    if ((entry.flags & FLAG_HIERARCHY_DIRECT) !== 0) {
      evidence.push(`Direct parent-child hierarchy between ${labelA} and ${labelB}`);
    } else if (rec.hierarchyScore > 0) {
      evidence.push(`Adjacent siblings: ${labelA} and ${labelB}`);
    }
    if (rec.sharedTokenCount > 0) {
      const toksA = filteredTokensByNode.get(entry.a);
      const toksB = filteredTokensByNode.get(entry.b);
      const shared = toksA.filter((t) => toksB.includes(t)).slice(0, 4);
      evidence.push(`${labelA} and ${labelB} share token(s): ${shared.join(', ')}`);
    }
    if (entry.eventEv) {
      for (let i = 0; i < entry.eventEv.length && evidence.length < 4; i += 1) {
        evidence.push(entry.eventEv[i]);
      }
    }
    if (entry.dataEv) {
      for (let i = 0; i < entry.dataEv.length && evidence.length < 4; i += 1) {
        evidence.push(entry.dataEv[i]);
      }
    } else if (rec.sharedStateCount > 0) {
      const sA = stateKeysByNode.get(entry.a);
      const sB = stateKeysByNode.get(entry.b);
      const shared = sA.filter((k) => sB.includes(k)).slice(0, 3);
      evidence.push(`${labelA} and ${labelB} share state key(s): ${shared.join(', ')}`);
    }
    if (rec.spatialScore > 0 && evidence.length < 4) {
      evidence.push(
        `${labelA} and ${labelB} are spatially near (gap ${Math.round(entry.spatialGapPx)}px)`
      );
    }

    const edgeRecord = {
      id: `edge-${edgeIdx}`,
      source: entry.a,
      target: entry.b,
      type: rec.type,
      weight: rec.weight,
      confidence,
      evidence
    };
    edgeIdx += 1;

    graph.addEdgeWithKey(edgeRecord.id, edgeRecord.source, edgeRecord.target, {
      weight: edgeRecord.weight
    });
    builtEdges.push(edgeRecord);
    edgeCountsByType[edgeRecord.type] += 1;
  };

  for (let i = 0; i < acceptedMustKeep.length; i += 1) emitEdge(acceptedMustKeep[i]);
  for (const rec of acceptedWeakSet) emitEdge(rec);

  const candidatePairs = candidates.size;
  candidates.clear();

  const totalPossiblePairs = (nodes.length * (nodes.length - 1)) / 2;
  const prunedPercent =
    totalPossiblePairs > 0
      ? round4(((totalPossiblePairs - candidatePairs) / totalPossiblePairs) * 100)
      : 0;

  return {
    graph,
    nodes,
    excludedRootNodes,
    edges: builtEdges,
    stats: {
      totalPossiblePairs,
      candidatePairs,
      prunedPercent,
      cappedWeakEdges,
      filteredBelowMinWeight,
      minEdgeWeight,
      ignoredTokens,
      edgeCount: builtEdges.length,
      edgeCountsByType,
      baseWeights,
      effectiveWeights,
      availability,
      maxTreeDistance,
      spatialCellSizePx: cellSizePx,
      spatialTopKNeighbors: spatialTopK,
      spatialMaxChecksPerNode: spatialMaxChecks,
      maxTokenFrequencyAbsolute: maxTokenAbsolute,
      maxTokenFrequencyRatio: maxTokenRatio,
      maxTokenNeighborsPerNode: maxTokenNeighbors,
      maxTokenCount,
      maxWeakEdgesPerNode: spatialTopK
    }
  };
}

export { pairKey, formatNodeLabel };
