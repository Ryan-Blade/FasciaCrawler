import { UndirectedGraph } from 'graphology';

// Starting coefficients from docs/STRATUM_SPEC.md
export const DEFAULT_WEIGHTS = {
  domProximity: 0.30,
  classOverlap: 0.20,
  eventReference: 0.25,
  dataBinding: 0.15,
  visualProximity: 0.10
};

export const MAX_DOM_HOPS = 2;
export const VISUAL_RADIUS = 60;
export const MAX_CLASS_FREQUENCY_RATIO = 0.20;
export const MAX_WEAK_EDGES_PER_NODE = 5;

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function getClassSet(node) {
  const raw = node.attributes?.class || '';
  return new Set(raw.split(/\s+/).filter(Boolean));
}

function formatNodeLabel(node) {
  if (!node) return 'unknown';
  if (node.attributes?.id) return `#${node.attributes.id}`;
  const firstClass = (node.attributes?.class || '').split(/\s+/).filter(Boolean)[0];
  if (firstClass) return `${node.type}.${firstClass}`;
  return node.type;
}

function boxGap(a, b) {
  const dx = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.hypot(dx, dy);
}

function boxCenter(box) {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

function hasPositiveBox(node) {
  return Boolean(node.boundingBox && node.boundingBox.w > 0 && node.boundingBox.h > 0);
}

/**
 * Generates candidate pairs satisfying docs/STRATUM_SPEC.md pre-filter rule:
 *   - within <= maxDomHops DOM tree hops, OR
 *   - sharing at least one CSS class, OR
 *   - connected by an eventBinding or dataBinding reference, OR
 *   - within a tight bounding-box radius (visualRadius).
 */
function generateCandidates(
  nodes,
  edges,
  nodeMap,
  maxDomHops,
  visualRadius,
  maxClassFrequencyRatio
) {
  const candidates = new Map(); // pairKey -> { a, b, domHops, sharedClasses, reasons }

  const ensureCandidate = (id1, id2) => {
    if (id1 === id2) return null;
    if (!nodeMap.has(id1) || !nodeMap.has(id2)) return null;
    const [a, b] = id1 < id2 ? [id1, id2] : [id2, id1];
    const key = `${a}|${b}`;
    if (!candidates.has(key)) {
      candidates.set(key, {
        a,
        b,
        domHops: Infinity,
        sharedClasses: [],
        eventEvidence: [],
        dataEvidence: [],
        domParentEdge: false,
        visualGap: Infinity
      });
    }
    return candidates.get(key);
  };

  // 1. Undirected DOM tree adjacency & bounded BFS (<= maxDomHops)
  const domAdj = new Map(nodes.map((n) => [n.id, []]));
  for (const node of nodes) {
    if (node.parent && domAdj.has(node.parent)) {
      domAdj.get(node.id).push(node.parent);
      domAdj.get(node.parent).push(node.id);
    }
  }

  for (const startNode of nodes) {
    const visited = new Map([[startNode.id, 0]]);
    const queue = [startNode.id];

    while (queue.length > 0) {
      const current = queue.shift();
      const dist = visited.get(current);
      if (dist >= maxDomHops) continue;

      for (const next of domAdj.get(current)) {
        if (visited.has(next)) continue;
        const nextDist = dist + 1;
        visited.set(next, nextDist);
        queue.push(next);

        if (startNode.id < next) {
          const entry = ensureCandidate(startNode.id, next);
          if (entry && nextDist < entry.domHops) {
            entry.domHops = nextDist;
          }
        }
      }
    }
  }

  // 2. Inverted index of CSS classes (ignoring ultra-common classes on > 20% of nodes)
  const classFrequency = new Map();
  const rawNodeClasses = new Map();
  for (const node of nodes) {
    const clsSet = getClassSet(node);
    rawNodeClasses.set(node.id, clsSet);
    for (const cls of clsSet) {
      classFrequency.set(cls, (classFrequency.get(cls) || 0) + 1);
    }
  }

  const maxClassCount = nodes.length * maxClassFrequencyRatio;
  const ignoredClasses = new Set();
  for (const [cls, count] of classFrequency.entries()) {
    if (count > maxClassCount) {
      ignoredClasses.add(cls);
    }
  }

  const classIndex = new Map(); // className -> nodeId[]
  const nodeClasses = new Map(); // nodeId -> Set<className>
  for (const node of nodes) {
    const filtered = new Set();
    for (const cls of rawNodeClasses.get(node.id)) {
      if (ignoredClasses.has(cls)) continue;
      filtered.add(cls);
      if (!classIndex.has(cls)) classIndex.set(cls, []);
      classIndex.get(cls).push(node.id);
    }
    nodeClasses.set(node.id, filtered);
  }

  for (const [, memberIds] of classIndex.entries()) {
    for (let i = 0; i < memberIds.length; i += 1) {
      for (let j = i + 1; j < memberIds.length; j += 1) {
        ensureCandidate(memberIds[i], memberIds[j]);
      }
    }
  }

  // 3. Static edges from domScanner (domParent, eventBinding, dataBinding)
  for (const edge of edges) {
    const entry = ensureCandidate(edge.source, edge.target);
    if (!entry) continue;

    if (edge.type === 'domParent') {
      entry.domParentEdge = true;
      entry.domHops = Math.min(entry.domHops, 1);
    } else if (edge.type === 'eventBinding') {
      if (Array.isArray(edge.evidence)) entry.eventEvidence.push(...edge.evidence);
      else if (edge.evidence) entry.eventEvidence.push(String(edge.evidence));
    } else if (edge.type === 'dataBinding') {
      if (Array.isArray(edge.evidence)) entry.dataEvidence.push(...edge.evidence);
      else if (edge.evidence) entry.dataEvidence.push(String(edge.evidence));
    }
  }

  // 4. Spatial grid hash for tight bounding-box radius on visible non-root nodes
  const cellSize = Math.max(visualRadius, 1);
  const grid = new Map(); // "cx:cy" -> node[]
  const visibleNodes = nodes.filter((n) => n.isVisible && n.parent !== null && hasPositiveBox(n));

  for (const node of visibleNodes) {
    const box = node.boundingBox;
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
    const box = node.boundingBox;
    const minCx = Math.floor((box.x - visualRadius) / cellSize);
    const maxCx = Math.floor((box.x + box.w + visualRadius) / cellSize);
    const minCy = Math.floor((box.y - visualRadius) / cellSize);
    const maxCy = Math.floor((box.y + box.h + visualRadius) / cellSize);

    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cy = minCy; cy <= maxCy; cy += 1) {
        const bucket = grid.get(`${cx}:${cy}`);
        if (!bucket) continue;
        for (const other of bucket) {
          if (other.id <= node.id) continue;
          const pKey = `${node.id}|${other.id}`;
          if (checkedVisualPairs.has(pKey)) continue;
          checkedVisualPairs.add(pKey);

          const gap = boxGap(node.boundingBox, other.boundingBox);
          if (gap <= visualRadius) {
            const entry = ensureCandidate(node.id, other.id);
            if (entry) entry.visualGap = gap;
          }
        }
      }
    }
  }

  return { candidates, nodeClasses, ignoredClasses: [...ignoredClasses] };
}

/**
 * Builds an undirected weighted graphology Graph from topology.json data.
 */
export function buildGraph(topology, options = {}) {
  const weights = { ...DEFAULT_WEIGHTS, ...(options.weights || {}) };
  const maxDomHops = options.maxDomHops ?? MAX_DOM_HOPS;
  const visualRadius = options.visualRadius ?? VISUAL_RADIUS;
  const maxClassFrequencyRatio = options.maxClassFrequencyRatio ?? MAX_CLASS_FREQUENCY_RATIO;
  const maxWeakEdgesPerNode = options.maxWeakEdgesPerNode ?? MAX_WEAK_EDGES_PER_NODE;
  const excludeBody = options.excludeBody ?? true;

  const allNodes = topology.nodes || [];
  const excludedIds = new Set(
    excludeBody
      ? allNodes.filter((n) => n.parent === null || n.type === 'body').map((n) => n.id)
      : []
  );

  // Exclude root <body> super-hub from clustering while normalizing top-level children's parent to null
  const nodes = allNodes
    .filter((n) => !excludedIds.has(n.id))
    .map((n) => (excludedIds.has(n.parent) ? { ...n, parent: null } : n));
  const rawEdges = (topology.edges || []).filter(
    (e) => !excludedIds.has(e.source) && !excludedIds.has(e.target)
  );
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  const graph = new UndirectedGraph({ multi: false, allowSelfLoops: false });
  for (const node of nodes) {
    graph.addNode(node.id, {
      ...node,
      label: formatNodeLabel(node)
    });
  }

  const { candidates, nodeClasses, ignoredClasses } = generateCandidates(
    nodes,
    rawEdges,
    nodeMap,
    maxDomHops,
    visualRadius,
    maxClassFrequencyRatio
  );

  const scoredEdges = [];
  let candidateIdx = 1;
  for (const entry of candidates.values()) {
    const nodeA = nodeMap.get(entry.a);
    const nodeB = nodeMap.get(entry.b);
    const labelA = formatNodeLabel(nodeA);
    const labelB = formatNodeLabel(nodeB);

    // 1. domProximity in [0, 1]
    const domProximity =
      entry.domHops <= maxDomHops && Number.isFinite(entry.domHops)
        ? 1 / entry.domHops
        : 0;

    // 2. classOverlap (Jaccard similarity) in [0, 1]
    const setA = nodeClasses.get(entry.a);
    const setB = nodeClasses.get(entry.b);
    const sharedClasses = [];
    for (const cls of setA) {
      if (setB.has(cls)) sharedClasses.push(cls);
    }
    const unionSize = setA.size + setB.size - sharedClasses.length;
    const classOverlap = unionSize > 0 ? sharedClasses.length / unionSize : 0;

    // 3. eventReference in {0, 1}
    const eventReference = entry.eventEvidence.length > 0 ? 1 : 0;

    // 4. dataBinding in {0, 1}
    const dataBinding = entry.dataEvidence.length > 0 ? 1 : 0;

    // 5. visualProximity in [0, 1] (only visible non-root boxes within tight radius)
    let gap = entry.visualGap;
    if (
      !Number.isFinite(gap) &&
      nodeA.isVisible &&
      nodeB.isVisible &&
      nodeA.parent !== null &&
      nodeB.parent !== null &&
      hasPositiveBox(nodeA) &&
      hasPositiveBox(nodeB)
    ) {
      gap = boxGap(nodeA.boundingBox, nodeB.boundingBox);
    }
    const visualProximity =
      Number.isFinite(gap) && gap <= visualRadius
        ? 1 - gap / visualRadius
        : 0;

    const weighted = {
      domParent: weights.domProximity * domProximity,
      classShare: weights.classOverlap * classOverlap,
      eventBinding: weights.eventReference * eventReference,
      dataBinding: weights.dataBinding * dataBinding,
      visualNear: weights.visualProximity * visualProximity
    };

    const weight = round4(
      weighted.domParent +
      weighted.classShare +
      weighted.eventBinding +
      weighted.dataBinding +
      weighted.visualNear
    );

    if (weight <= 0) continue;

    // Dominant edge type based on highest weighted signal contribution
    let dominantType = 'domParent';
    let bestScore = -1;
    for (const [edgeType, score] of Object.entries(weighted)) {
      if (score > bestScore) {
        bestScore = score;
        dominantType = edgeType;
      }
    }

    const hasStaticEvidence =
      entry.domParentEdge ||
      sharedClasses.length > 0 ||
      eventReference > 0 ||
      dataBinding > 0;
    const confidence = hasStaticEvidence ? 'static' : 'inferred';

    const evidenceSet = new Set();
    if (entry.domParentEdge) {
      evidenceSet.add(`Direct DOM parent-child relationship between ${labelA} and ${labelB}`);
    } else if (domProximity > 0) {
      evidenceSet.add(`${labelA} and ${labelB} are ${entry.domHops} DOM hops apart`);
    }
    if (sharedClasses.length > 0) {
      evidenceSet.add(
        `${labelA} and ${labelB} share CSS class(es): ${sharedClasses.map((c) => `.${c}`).join(', ')}`
      );
    }
    for (const ev of entry.eventEvidence) evidenceSet.add(ev);
    for (const ev of entry.dataEvidence) evidenceSet.add(ev);
    if (visualProximity > 0) {
      const ca = boxCenter(nodeA.boundingBox);
      const cb = boxCenter(nodeB.boundingBox);
      const centerDist = Math.round(Math.hypot(ca.x - cb.x, ca.y - cb.y));
      evidenceSet.add(
        `${labelA} and ${labelB} are visually near (box gap ${Math.round(gap)}px, center distance ${centerDist}px)`
      );
    }

    const isDirectDom = entry.domParentEdge;
    const isMustKeep = isDirectDom || eventReference > 0 || dataBinding > 0;

    scoredEdges.push({
      sortKey: candidateIdx,
      source: entry.a,
      target: entry.b,
      type: dominantType,
      weight,
      confidence,
      evidence: [...evidenceSet],
      signals: {
        domProximity: round4(domProximity),
        classOverlap: round4(classOverlap),
        eventReference,
        dataBinding,
        visualProximity: round4(visualProximity)
      },
      isMustKeep
    });
    candidateIdx += 1;
  }

  // Keep all direct domParent (distance 1), eventBinding, and dataBinding edges.
  // Also keep distance-2 domParent edges, while capping weaker classShare and visualNear
  // edges to the top-N strongest neighbors per node.
  const builtEdges = [];
  const edgeCountsByType = {
    domParent: 0,
    classShare: 0,
    eventBinding: 0,
    dataBinding: 0,
    visualNear: 0
  };
  const weakCounts = {
    classShare: new Map(),
    visualNear: new Map()
  };
  let cappedWeakEdges = 0;

  const mustKeepEdges = [];
  const weakEdges = [];
  for (const edge of scoredEdges) {
    if (edge.isMustKeep || edge.type === 'domParent') {
      mustKeepEdges.push(edge);
    } else if (edge.type === 'classShare' || edge.type === 'visualNear') {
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
      evidence: raw.evidence,
      signals: raw.signals
    };
    edgeIdx += 1;

    graph.addEdgeWithKey(edgeRecord.id, edgeRecord.source, edgeRecord.target, edgeRecord);
    builtEdges.push(edgeRecord);
    edgeCountsByType[edgeRecord.type] += 1;
  }

  const totalPossiblePairs = (nodes.length * (nodes.length - 1)) / 2;
  const candidatePairs = candidates.size;
  const preFilterSavingsPct =
    totalPossiblePairs > 0
      ? round4(((totalPossiblePairs - candidatePairs) / totalPossiblePairs) * 100)
      : 0;

  return {
    graph,
    nodes,
    edges: builtEdges,
    stats: {
      totalPossiblePairs,
      candidatePairs,
      preFilterSavingsPct,
      cappedWeakEdges,
      ignoredClasses,
      edgeCount: builtEdges.length,
      edgeCountsByType,
      weights,
      maxDomHops,
      visualRadius,
      maxClassFrequencyRatio,
      maxWeakEdgesPerNode
    }
  };
}

// Allow direct lookup reuse
export { pairKey, formatNodeLabel };
