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
export const SPATIAL_RADIUS_NORMALIZED = 0.05;
export const MAX_TOKEN_FREQUENCY_RATIO = 0.20;
export const MAX_WEAK_EDGES_PER_NODE = 5;

function round4(n) {
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

function clampUnit(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, round4(n)));
}

function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function formatNodeLabel(node) {
  if (!node) return 'unknown';
  return node.label || node.role || node.path || node.id || 'unknown';
}

function getTokenSet(node) {
  const tokens = Array.isArray(node.signals?.tokens) ? node.signals.tokens : [];
  return new Set(tokens.filter((t) => typeof t === 'string' && t.length > 0));
}

function getStateKeySet(node) {
  const keys = Array.isArray(node.signals?.stateKeys) ? node.signals.stateKeys : [];
  return new Set(keys.filter((k) => typeof k === 'string' && k.length > 0));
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

function normalizeViewport(viewport) {
  const w = Number.isFinite(viewport?.w) && viewport.w > 0 ? viewport.w : 1;
  const h = Number.isFinite(viewport?.h) && viewport.h > 0 ? viewport.h : 1;
  return { w, h };
}

function normalizeBounds(bounds, viewport) {
  return {
    x: bounds.x / viewport.w,
    y: bounds.y / viewport.h,
    w: bounds.w / viewport.w,
    h: bounds.h / viewport.h
  };
}

function boxGap(a, b) {
  const dx = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.hypot(dx, dy);
}

function boxCenter(box) {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

function hasBehavioralEvent(node) {
  const events = Array.isArray(node?.signals?.events) ? node.signals.events : [];
  return events.some((ev) => ev && ev.confidence === 'behavioral');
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
 * Generates candidate pairs purely from universal v2.0 fields:
 *   - within <= maxTreeDistance hops via parentId/childrenIds, OR
 *   - sharing at least one non-common token in signals.tokens, OR
 *   - sharing a stateKey in signals.stateKeys, OR
 *   - connected by a static hierarchy / eventBinding / dataBinding edge, OR
 *   - within spatialRadius in viewport-normalized bounds coordinates.
 */
function generateCandidates(
  nodes,
  edges,
  nodeMap,
  viewport,
  maxTreeDistance,
  spatialRadius,
  maxTokenFrequencyRatio
) {
  const candidates = new Map();

  const ensureCandidate = (id1, id2) => {
    if (id1 === id2) return null;
    if (!nodeMap.has(id1) || !nodeMap.has(id2)) return null;
    const [a, b] = id1 < id2 ? [id1, id2] : [id2, id1];
    const key = `${a}|${b}`;
    if (!candidates.has(key)) {
      candidates.set(key, {
        a,
        b,
        treeDistance: Infinity,
        hierarchyEdge: false,
        eventEvidence: [],
        eventBehavioral: false,
        dataEvidence: [],
        dataBehavioral: false,
        spatialGap: Infinity
      });
    }
    return candidates.get(key);
  };

  // 1. Undirected tree adjacency from parentId and childrenIds + bounded BFS (<= maxTreeDistance)
  const treeAdj = new Map(nodes.map((n) => [n.id, new Set()]));
  let hasHierarchyLinks = false;

  for (const node of nodes) {
    if (typeof node.parentId === 'string' && treeAdj.has(node.parentId)) {
      treeAdj.get(node.id).add(node.parentId);
      treeAdj.get(node.parentId).add(node.id);
      hasHierarchyLinks = true;
    }
    if (Array.isArray(node.childrenIds)) {
      for (const childId of node.childrenIds) {
        if (treeAdj.has(childId)) {
          treeAdj.get(node.id).add(childId);
          treeAdj.get(childId).add(node.id);
          hasHierarchyLinks = true;
        }
      }
    }
  }

  for (const startNode of nodes) {
    const visited = new Map([[startNode.id, 0]]);
    const queue = [startNode.id];

    while (queue.length > 0) {
      const current = queue.shift();
      const dist = visited.get(current);
      if (dist >= maxTreeDistance) continue;

      for (const next of treeAdj.get(current)) {
        if (visited.has(next)) continue;
        const nextDist = dist + 1;
        visited.set(next, nextDist);
        queue.push(next);

        if (startNode.id < next) {
          const entry = ensureCandidate(startNode.id, next);
          if (entry && nextDist < entry.treeDistance) {
            entry.treeDistance = nextDist;
          }
        }
      }
    }
  }

  // 2. Inverted index of signals.tokens (ignoring ultra-common tokens on > maxTokenFrequencyRatio)
  const tokenFrequency = new Map();
  const rawNodeTokens = new Map();
  for (const node of nodes) {
    const tokSet = getTokenSet(node);
    rawNodeTokens.set(node.id, tokSet);
    for (const tok of tokSet) {
      tokenFrequency.set(tok, (tokenFrequency.get(tok) || 0) + 1);
    }
  }

  const maxTokenCount = nodes.length * maxTokenFrequencyRatio;
  const ignoredTokens = new Set();
  for (const [tok, count] of tokenFrequency.entries()) {
    if (count > maxTokenCount) {
      ignoredTokens.add(tok);
    }
  }

  const tokenIndex = new Map();
  const nodeTokens = new Map();
  let hasUsableTokenPairs = false;
  for (const node of nodes) {
    const filtered = new Set();
    for (const tok of rawNodeTokens.get(node.id)) {
      if (ignoredTokens.has(tok)) continue;
      filtered.add(tok);
      if (!tokenIndex.has(tok)) tokenIndex.set(tok, []);
      tokenIndex.get(tok).push(node.id);
    }
    nodeTokens.set(node.id, filtered);
  }

  for (const memberIds of tokenIndex.values()) {
    if (memberIds.length >= 2) hasUsableTokenPairs = true;
    for (let i = 0; i < memberIds.length; i += 1) {
      for (let j = i + 1; j < memberIds.length; j += 1) {
        ensureCandidate(memberIds[i], memberIds[j]);
      }
    }
  }

  // 3. Inverted index of signals.stateKeys (purely universal data-sharing signal)
  const stateIndex = new Map();
  const nodeStateKeys = new Map();
  let hasSharedStateKeys = false;
  for (const node of nodes) {
    const keySet = getStateKeySet(node);
    nodeStateKeys.set(node.id, keySet);
    for (const key of keySet) {
      if (!stateIndex.has(key)) stateIndex.set(key, []);
      stateIndex.get(key).push(node.id);
    }
  }

  for (const memberIds of stateIndex.values()) {
    if (memberIds.length >= 2) hasSharedStateKeys = true;
    for (let i = 0; i < memberIds.length; i += 1) {
      for (let j = i + 1; j < memberIds.length; j += 1) {
        ensureCandidate(memberIds[i], memberIds[j]);
      }
    }
  }

  // 4. Static edges from topology.json (hierarchy, eventBinding, dataBinding)
  let hasEventEdges = false;
  let hasDataEdges = false;

  for (const edge of edges) {
    const entry = ensureCandidate(edge.source, edge.target);
    if (!entry) continue;

    if (edge.type === 'hierarchy') {
      entry.hierarchyEdge = true;
      entry.treeDistance = Math.min(entry.treeDistance, 1);
      hasHierarchyLinks = true;
    } else if (edge.type === 'eventBinding') {
      hasEventEdges = true;
      if (edge.confidence === 'behavioral') entry.eventBehavioral = true;
      if (Array.isArray(edge.evidence)) entry.eventEvidence.push(...edge.evidence);
      else if (edge.evidence) entry.eventEvidence.push(String(edge.evidence));
    } else if (edge.type === 'dataBinding') {
      hasDataEdges = true;
      if (edge.confidence === 'behavioral') entry.dataBehavioral = true;
      if (Array.isArray(edge.evidence)) entry.dataEvidence.push(...edge.evidence);
      else if (edge.evidence) entry.dataEvidence.push(String(edge.evidence));
    }
  }

  // 5. Spatial grid hash over viewport-normalized bounds for visible non-root nodes
  const visibleNodes = nodes.filter(
    (n) => n.isVisible && hasPositiveBounds(n)
  );
  const normBoundsMap = new Map();
  for (const node of visibleNodes) {
    normBoundsMap.set(node.id, normalizeBounds(node.bounds, viewport));
  }

  const cellSize = Math.max(spatialRadius, 0.001);
  const grid = new Map();
  for (const node of visibleNodes) {
    const box = normBoundsMap.get(node.id);
    const minCx = Math.floor(box.x / cellSize);
    const maxCx = Math.floor((box.x + box.w) / cellSize);
    const minCy = Math.floor(box.y / cellSize);
    const maxCy = Math.floor((box.y + box.h) / cellSize);

    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cy = minCy; cy <= maxCy; cy += 1) {
        const key = `${cx}:${cy}`;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(node);
      }
    }
  }

  const checkedVisualPairs = new Set();
  for (const node of visibleNodes) {
    const box = normBoundsMap.get(node.id);
    const minCx = Math.floor((box.x - spatialRadius) / cellSize);
    const maxCx = Math.floor((box.x + box.w + spatialRadius) / cellSize);
    const minCy = Math.floor((box.y - spatialRadius) / cellSize);
    const maxCy = Math.floor((box.y + box.h + spatialRadius) / cellSize);

    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cy = minCy; cy <= maxCy; cy += 1) {
        const bucket = grid.get(`${cx}:${cy}`);
        if (!bucket) continue;
        for (const other of bucket) {
          if (other.id <= node.id) continue;
          const pKey = `${node.id}|${other.id}`;
          if (checkedVisualPairs.has(pKey)) continue;
          checkedVisualPairs.add(pKey);

          const gap = boxGap(box, normBoundsMap.get(other.id));
          if (gap <= spatialRadius) {
            const entry = ensureCandidate(node.id, other.id);
            if (entry) entry.spatialGap = gap;
          }
        }
      }
    }
  }

  const availability = {
    w1: hasHierarchyLinks,
    w2: hasUsableTokenPairs,
    w3: hasEventEdges,
    w4: hasDataEdges || hasSharedStateKeys,
    w5: visibleNodes.length >= 2
  };

  return {
    candidates,
    nodeTokens,
    nodeStateKeys,
    normBoundsMap,
    ignoredTokens: [...ignoredTokens],
    availability
  };
}

/**
 * Builds an undirected weighted graphology Graph from v2.0 topology.json data
 * using strictly universal fields (never reads platformRaw).
 */
export function buildGraph(topology, options = {}) {
  const baseWeights = { ...DEFAULT_WEIGHTS, ...(options.weights || {}) };
  const maxTreeDistance = options.maxTreeDistance ?? MAX_TREE_DISTANCE;
  const spatialRadius = options.spatialRadius ?? SPATIAL_RADIUS_NORMALIZED;
  const maxTokenFrequencyRatio = options.maxTokenFrequencyRatio ?? MAX_TOKEN_FREQUENCY_RATIO;
  const maxWeakEdgesPerNode = options.maxWeakEdgesPerNode ?? MAX_WEAK_EDGES_PER_NODE;
  const excludeRoot = options.excludeRoot ?? true;

  const viewport = normalizeViewport(topology.meta?.viewport);
  const allNodes = Array.isArray(topology.nodes) ? topology.nodes : [];
  const excludedIds = new Set(
    excludeRoot ? allNodes.filter((n) => n.parentId === null).map((n) => n.id) : []
  );
  const excludedRootNodes = allNodes.filter((n) => excludedIds.has(n.id));

  // Exclude root super-hub (parentId === null) from Louvain while preserving non-root subtree links
  const nodes = allNodes
    .filter((n) => !excludedIds.has(n.id))
    .map((n) => ({
      ...n,
      parentId: excludedIds.has(n.parentId) ? null : n.parentId,
      childrenIds: Array.isArray(n.childrenIds)
        ? n.childrenIds.filter((cid) => !excludedIds.has(cid))
        : []
    }));

  const rawEdges = (Array.isArray(topology.edges) ? topology.edges : []).filter(
    (e) => !excludedIds.has(e.source) && !excludedIds.has(e.target)
  );
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  const graph = new UndirectedGraph({ multi: false, allowSelfLoops: false });
  for (const node of nodes) {
    graph.addNode(node.id, {
      id: node.id,
      role: node.role,
      label: formatNodeLabel(node),
      path: node.path,
      isVisible: node.isVisible
    });
  }

  const {
    candidates,
    nodeTokens,
    nodeStateKeys,
    normBoundsMap,
    ignoredTokens,
    availability
  } = generateCandidates(
    nodes,
    rawEdges,
    nodeMap,
    viewport,
    maxTreeDistance,
    spatialRadius,
    maxTokenFrequencyRatio
  );

  // Platform-aware weight renormalization
  const effectiveWeights = renormalizeWeights(baseWeights, availability);

  const scoredEdges = [];
  let candidateIdx = 1;

  for (const entry of candidates.values()) {
    const nodeA = nodeMap.get(entry.a);
    const nodeB = nodeMap.get(entry.b);
    const labelA = formatNodeLabel(nodeA);
    const labelB = formatNodeLabel(nodeB);

    // 1. hierarchy proximity in [0, 1]
    const hierarchyScore =
      entry.treeDistance <= maxTreeDistance && Number.isFinite(entry.treeDistance)
        ? 1 / entry.treeDistance
        : 0;

    // 2. tokenShare (Jaccard similarity over filtered signals.tokens) in [0, 1]
    const tokA = nodeTokens.get(entry.a);
    const tokB = nodeTokens.get(entry.b);
    const sharedTokens = [];
    for (const tok of tokA) {
      if (tokB.has(tok)) sharedTokens.push(tok);
    }
    const tokenUnion = tokA.size + tokB.size - sharedTokens.length;
    const tokenShareScore = tokenUnion > 0 ? sharedTokens.length / tokenUnion : 0;

    // 3. eventBinding in {0, 1}
    const eventScore = entry.eventEvidence.length > 0 ? 1 : 0;

    // 4. dataBinding in [0, 1] from static edges and/or shared signals.stateKeys
    const stateA = nodeStateKeys.get(entry.a);
    const stateB = nodeStateKeys.get(entry.b);
    const sharedStateKeys = [];
    for (const k of stateA) {
      if (stateB.has(k)) sharedStateKeys.push(k);
    }
    let dataScore = 0;
    if (entry.dataEvidence.length > 0) {
      dataScore = 1;
    } else if (sharedStateKeys.length > 0) {
      const stateUnion = stateA.size + stateB.size - sharedStateKeys.length;
      dataScore = stateUnion > 0 ? sharedStateKeys.length / stateUnion : 0;
    }

    // 5. spatialNear in [0, 1] using viewport-normalized bounds
    let gap = entry.spatialGap;
    if (
      !Number.isFinite(gap) &&
      normBoundsMap.has(entry.a) &&
      normBoundsMap.has(entry.b)
    ) {
      gap = boxGap(normBoundsMap.get(entry.a), normBoundsMap.get(entry.b));
    }
    const spatialScore =
      Number.isFinite(gap) && gap <= spatialRadius ? 1 - gap / spatialRadius : 0;

    const weighted = {
      hierarchy: effectiveWeights.w1 * hierarchyScore,
      tokenShare: effectiveWeights.w2 * tokenShareScore,
      eventBinding: effectiveWeights.w3 * eventScore,
      dataBinding: effectiveWeights.w4 * dataScore,
      spatialNear: effectiveWeights.w5 * spatialScore
    };

    const weight = clampUnit(
      weighted.hierarchy +
        weighted.tokenShare +
        weighted.eventBinding +
        weighted.dataBinding +
        weighted.spatialNear
    );

    if (weight <= 0) continue;

    // Dominant edge type based on highest weighted signal contribution
    let dominantType = 'hierarchy';
    let bestScore = -1;
    for (const [edgeType, score] of Object.entries(weighted)) {
      if (score > bestScore) {
        bestScore = score;
        dominantType = edgeType;
      }
    }

    const isBehavioral =
      entry.eventBehavioral ||
      entry.dataBehavioral ||
      (eventScore > 0 && (hasBehavioralEvent(nodeA) || hasBehavioralEvent(nodeB)));
    const hasStaticEvidence =
      entry.hierarchyEdge ||
      sharedTokens.length > 0 ||
      eventScore > 0 ||
      dataScore > 0;
    const confidence = isBehavioral ? 'behavioral' : hasStaticEvidence ? 'static' : 'inferred';

    const evidenceSet = new Set();
    if (entry.hierarchyEdge) {
      evidenceSet.add(`Direct parent-child hierarchy between ${labelA} and ${labelB}`);
    } else if (hierarchyScore > 0) {
      evidenceSet.add(`${labelA} and ${labelB} are ${entry.treeDistance} hierarchy hops apart`);
    }
    if (sharedTokens.length > 0) {
      evidenceSet.add(
        `${labelA} and ${labelB} share token(s): ${sharedTokens.join(', ')}`
      );
    }
    for (const ev of entry.eventEvidence) evidenceSet.add(ev);
    for (const ev of entry.dataEvidence) evidenceSet.add(ev);
    if (entry.dataEvidence.length === 0 && sharedStateKeys.length > 0) {
      evidenceSet.add(
        `${labelA} and ${labelB} share state key(s): ${sharedStateKeys.join(', ')}`
      );
    }
    if (spatialScore > 0) {
      const ca = boxCenter(normBoundsMap.get(entry.a));
      const cb = boxCenter(normBoundsMap.get(entry.b));
      const normCenterDist = round4(Math.hypot(ca.x - cb.x, ca.y - cb.y));
      evidenceSet.add(
        `${labelA} and ${labelB} are spatially near (normalized gap ${round4(gap)}, center distance ${normCenterDist})`
      );
    }

    const isMustKeep = entry.hierarchyEdge || eventScore > 0 || entry.dataEvidence.length > 0;

    scoredEdges.push({
      sortKey: candidateIdx,
      source: entry.a,
      target: entry.b,
      type: dominantType,
      weight,
      confidence,
      evidence: [...evidenceSet],
      isMustKeep
    });
    candidateIdx += 1;
  }

  // Keep direct hierarchy, eventBinding, and static dataBinding edges (plus distance-2 hierarchy),
  // while capping weaker tokenShare and spatialNear edges to top-N neighbors per node.
  const builtEdges = [];
  const edgeCountsByType = {
    hierarchy: 0,
    tokenShare: 0,
    eventBinding: 0,
    dataBinding: 0,
    spatialNear: 0
  };
  const weakCounts = {
    tokenShare: new Map(),
    spatialNear: new Map()
  };
  let cappedWeakEdges = 0;

  const mustKeepEdges = [];
  const weakEdges = [];
  for (const edge of scoredEdges) {
    if (edge.isMustKeep || edge.type === 'hierarchy') {
      mustKeepEdges.push(edge);
    } else if (edge.type === 'tokenShare' || edge.type === 'spatialNear') {
      weakEdges.push(edge);
    } else {
      mustKeepEdges.push(edge);
    }
  }

  weakEdges.sort((a, b) => b.weight - a.weight || a.sortKey - b.sortKey);

  const acceptedEdges = [...mustKeepEdges];
  for (const edge of weakEdges) {
    const bucket = weakCounts[edge.type];
    const countA = bucket.get(edge.source) || 0;
    const countB = bucket.get(edge.target) || 0;
    if (countA < maxWeakEdgesPerNode && countB < maxWeakEdgesPerNode) {
      bucket.set(edge.source, countA + 1);
      bucket.set(edge.target, countB + 1);
      acceptedEdges.push(edge);
    } else {
      cappedWeakEdges += 1;
    }
  }

  acceptedEdges.sort((a, b) => a.sortKey - b.sortKey);

  let edgeIdx = 1;
  for (const raw of acceptedEdges) {
    const edgeRecord = {
      id: `edge-${edgeIdx}`,
      source: raw.source,
      target: raw.target,
      type: raw.type,
      weight: raw.weight,
      confidence: raw.confidence,
      evidence: raw.evidence
    };
    edgeIdx += 1;

    graph.addEdgeWithKey(edgeRecord.id, edgeRecord.source, edgeRecord.target, edgeRecord);
    builtEdges.push(edgeRecord);
    edgeCountsByType[edgeRecord.type] += 1;
  }

  const totalPossiblePairs = (nodes.length * (nodes.length - 1)) / 2;
  const candidatePairs = candidates.size;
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
      ignoredTokens,
      edgeCount: builtEdges.length,
      edgeCountsByType,
      baseWeights,
      effectiveWeights,
      availability,
      maxTreeDistance,
      spatialRadius,
      maxTokenFrequencyRatio,
      maxWeakEdgesPerNode
    }
  };
}

export { pairKey, formatNodeLabel };
