import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SCHEMA_VERSION = '2.0';
const VALID_TARGET_KINDS = new Set(['web', 'desktop', 'mobile']);
const VALID_EDGE_TYPES = new Set([
  'hierarchy',
  'tokenShare',
  'eventBinding',
  'dataBinding',
  'spatialNear'
]);
const VALID_CONFIDENCES = new Set(['static', 'behavioral', 'inferred']);

const DEFAULT_TOPOLOGY_PATH = 'output/topology.json';
const DEFAULT_CLUSTERS_PATH = 'output/clusters.json';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function describe(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (Array.isArray(value)) return `Array(${value.length})`;
  return typeof value;
}

export function validateTopology(data, { clustered = false } = {}) {
  const errors = [];
  const fail = (fieldPath, message) => {
    errors.push(`${fieldPath}: ${message}`);
  };

  if (!isPlainObject(data)) {
    fail('$', `expected object, got ${describe(data)}`);
    return errors;
  }

  // meta
  const { meta } = data;
  if (!isPlainObject(meta)) {
    fail('meta', `expected object, got ${describe(meta)}`);
  } else {
    if (meta.schemaVersion !== SCHEMA_VERSION) {
      fail('meta.schemaVersion', `expected '${SCHEMA_VERSION}', got ${describe(meta.schemaVersion)}`);
    }

    if (!VALID_TARGET_KINDS.has(meta.targetKind)) {
      fail(
        'meta.targetKind',
        `expected one of 'web' | 'desktop' | 'mobile', got ${describe(meta.targetKind)}`
      );
    }

    if (!isPlainObject(meta.viewport)) {
      fail('meta.viewport', `expected object, got ${describe(meta.viewport)}`);
    } else {
      if (!isFiniteNumber(meta.viewport.w) || meta.viewport.w <= 0) {
        fail('meta.viewport.w', `expected finite number > 0, got ${describe(meta.viewport.w)}`);
      }
      if (!isFiniteNumber(meta.viewport.h) || meta.viewport.h <= 0) {
        fail('meta.viewport.h', `expected finite number > 0, got ${describe(meta.viewport.h)}`);
      }
    }
  }

  // nodes
  const nodeIds = new Set();
  const { nodes } = data;
  if (!Array.isArray(nodes)) {
    fail('nodes', `expected array, got ${describe(nodes)}`);
  } else {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const prefix = `nodes[${i}]`;

      if (!isPlainObject(node)) {
        fail(prefix, `expected object, got ${describe(node)}`);
        continue;
      }

      if (!isNonEmptyString(node.id)) {
        fail(`${prefix}.id`, `expected non-empty string, got ${describe(node.id)}`);
      } else if (nodeIds.has(node.id)) {
        fail(`${prefix}.id`, `duplicate node id ${describe(node.id)}`);
      } else {
        nodeIds.add(node.id);
      }

      for (const field of ['role', 'label', 'path']) {
        if (!isNonEmptyString(node[field])) {
          fail(`${prefix}.${field}`, `expected non-empty string, got ${describe(node[field])}`);
        }
      }

      if (node.parentId !== null && typeof node.parentId !== 'string') {
        fail(`${prefix}.parentId`, `expected string or null, got ${describe(node.parentId)}`);
      }

      if (!Array.isArray(node.childrenIds)) {
        fail(`${prefix}.childrenIds`, `expected array, got ${describe(node.childrenIds)}`);
      } else {
        for (let j = 0; j < node.childrenIds.length; j += 1) {
          if (typeof node.childrenIds[j] !== 'string') {
            fail(
              `${prefix}.childrenIds[${j}]`,
              `expected string, got ${describe(node.childrenIds[j])}`
            );
          }
        }
      }

      if (!isPlainObject(node.bounds)) {
        fail(`${prefix}.bounds`, `expected object, got ${describe(node.bounds)}`);
      } else {
        for (const axis of ['x', 'y', 'w', 'h']) {
          if (!isFiniteNumber(node.bounds[axis])) {
            fail(
              `${prefix}.bounds.${axis}`,
              `expected finite number, got ${describe(node.bounds[axis])}`
            );
          }
        }
      }

      if (typeof node.isVisible !== 'boolean') {
        fail(`${prefix}.isVisible`, `expected boolean, got ${describe(node.isVisible)}`);
      }

      if (!isPlainObject(node.signals)) {
        fail(`${prefix}.signals`, `expected object, got ${describe(node.signals)}`);
      } else {
        for (const key of ['tokens', 'events', 'stateKeys']) {
          if (!Array.isArray(node.signals[key])) {
            fail(
              `${prefix}.signals.${key}`,
              `expected array, got ${describe(node.signals[key])}`
            );
          }
        }
      }

      if (clustered) {
        if (typeof node.clusterId !== 'number' || !Number.isInteger(node.clusterId)) {
          fail(`${prefix}.clusterId`, `expected finite integer, got ${describe(node.clusterId)}`);
        }
      }
    }
  }

  // edges
  const { edges } = data;
  if (!Array.isArray(edges)) {
    fail('edges', `expected array, got ${describe(edges)}`);
  } else {
    for (let i = 0; i < edges.length; i += 1) {
      const edge = edges[i];
      const prefix = `edges[${i}]`;

      if (!isPlainObject(edge)) {
        fail(prefix, `expected object, got ${describe(edge)}`);
        continue;
      }

      for (const endpoint of ['source', 'target']) {
        const value = edge[endpoint];
        if (!isNonEmptyString(value)) {
          fail(`${prefix}.${endpoint}`, `expected non-empty node id string, got ${describe(value)}`);
        } else if (!nodeIds.has(value)) {
          fail(`${prefix}.${endpoint}`, `node id ${describe(value)} does not exist in nodes`);
        }
      }

      if (!VALID_EDGE_TYPES.has(edge.type)) {
        fail(
          `${prefix}.type`,
          `expected one of ${[...VALID_EDGE_TYPES].join(' | ')}, got ${describe(edge.type)}`
        );
      }

      if (!isFiniteNumber(edge.weight) || edge.weight < 0 || edge.weight > 1) {
        fail(`${prefix}.weight`, `expected finite number in [0, 1], got ${describe(edge.weight)}`);
      }

      if (!VALID_CONFIDENCES.has(edge.confidence)) {
        fail(
          `${prefix}.confidence`,
          `expected one of ${[...VALID_CONFIDENCES].join(' | ')}, got ${describe(edge.confidence)}`
        );
      }

      if (!Array.isArray(edge.evidence)) {
        fail(`${prefix}.evidence`, `expected string array, got ${describe(edge.evidence)}`);
      } else {
        for (let j = 0; j < edge.evidence.length; j += 1) {
          if (typeof edge.evidence[j] !== 'string') {
            fail(
              `${prefix}.evidence[${j}]`,
              `expected string, got ${describe(edge.evidence[j])}`
            );
          }
        }
      }
    }
  }

  return errors;
}

function parseArgs(argv) {
  let clustered = false;
  let customPath = null;

  for (const arg of argv) {
    if (arg === '--clustered') {
      clustered = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (customPath === null) {
      customPath = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  return { clustered, customPath };
}

async function validateFile(filePath, clustered) {
  const resolved = path.resolve(process.cwd(), filePath);
  let raw;
  try {
    raw = await readFile(resolved, 'utf8');
  } catch (err) {
    return [`file: failed to read ${filePath} (${err.message})`];
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return [`file: invalid JSON in ${filePath} (${err.message})`];
  }

  return validateTopology(data, { clustered });
}

async function main() {
  const { clustered, customPath } = parseArgs(process.argv.slice(2));

  const targets = customPath
    ? [{ filePath: customPath, clustered }]
    : clustered
      ? [
          { filePath: DEFAULT_TOPOLOGY_PATH, clustered: false },
          { filePath: DEFAULT_CLUSTERS_PATH, clustered: true }
        ]
      : [{ filePath: DEFAULT_TOPOLOGY_PATH, clustered: false }];

  const multiple = targets.length > 1;
  const allErrors = [];

  for (const target of targets) {
    const errors = await validateFile(target.filePath, target.clustered);
    if (errors.length > 0) {
      for (const err of errors) {
        allErrors.push(multiple ? `${target.filePath}: ${err}` : err);
      }
    }
  }

  if (allErrors.length > 0) {
    for (const err of allErrors) {
      console.error(err);
    }
    process.exit(1);
  }

  console.log('SCHEMA_OK');
  process.exit(0);
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
