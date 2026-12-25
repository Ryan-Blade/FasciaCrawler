import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { getOrOpenActivePage, closeBrowser } from '../browser/pool.js';

const VIEWPORT = { width: 1280, height: 900 };
const DEFAULT_INPUT = 'fixtures/sample.html';
const DEFAULT_OUTPUT = 'output/topology.json';
const DEFAULT_MAX_NODES = 4000;
const LEAF_NOISE_DOC_THRESHOLD = 2000;
const MAX_EXTERNAL_SCRIPT_BYTES = 250 * 1024;
const REMOTE_GOTO_TIMEOUT_MS = 25000;
const REMOTE_SETTLE_WAIT_MS = 800;
const VIDEO_URL_RE = /\.(mp4|webm|m3u8|mov|avi|ogg|mkv)(\?|$)/i;
const SKIP_SCRIPT_URL_RE = /(google-analytics|googletagmanager|gtag|analytics|doubleclick|facebook\.net|connect\.facebook|hotjar|segment\.io|clarity\.ms|sentry|mixpanel|amplitude|intercom|adsbygoogle|telemetry|beacon)/i;
const COMBINED_BLOCK_URL_RE = new RegExp(`${VIDEO_URL_RE.source}|${SKIP_SCRIPT_URL_RE.source}`, 'i');

// Starting weights from docs/STRATUM.md
const EDGE_WEIGHTS = {
  hierarchy: 0.30,
  eventBinding: 0.25,
  dataBinding: 0.15
};

const MUTATING_METHODS = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
  'set',
  'delete',
  'clear',
  'add'
]);

const DOM_WRITE_PROPS = new Set([
  'textContent',
  'innerHTML',
  'innerText',
  'value',
  'checked',
  'disabled',
  'hidden',
  'className',
  'style',
  'dataset'
]);

const DOM_WRITE_METHODS = new Set([
  'setAttribute',
  'removeAttribute',
  'toggleAttribute',
  'appendChild',
  'removeChild',
  'replaceChild',
  'append',
  'prepend',
  'remove',
  'add',
  'toggle'
]);

/**
 * Simple CSS selector matcher against scanned node records.
 * Supports id, class, tag, attribute presence/equality, comma lists,
 * and descendant/child combinators.
 */
function matchesSimpleSelector(node, selector, nodeMap) {
  const trimmed = selector.trim();
  if (!trimmed) return false;

  if (trimmed === 'document' || trimmed === 'window') {
    return node.parentId === null;
  }

  const attrs = node.platformRaw.attributes;
  let rest = trimmed;

  // Attribute selectors: [attr] or [attr="val"]
  const attrRegex = /\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  const attrChecks = [];
  rest = rest.replace(attrRegex, (_, name, dq, sq, bare) => {
    attrChecks.push({
      name: name.trim(),
      hasValue: dq !== undefined || sq !== undefined || bare !== undefined,
      value: dq ?? sq ?? bare ?? ''
    });
    return '';
  });

  // ID selector
  const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
  if (idMatch) {
    if (attrs.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], '');
  }

  // Class selectors
  const classMatches = [...rest.matchAll(/\.([A-Za-z0-9_-]+)/g)];
  if (classMatches.length > 0) {
    const classSet = new Set(node.signals.tokens);
    for (const m of classMatches) {
      if (!classSet.has(m[1])) return false;
    }
    rest = rest.replace(/\.[A-Za-z0-9_-]+/g, '');
  }

  // Tag selector (ignore pseudo-classes for simple static matching)
  const tagPart = rest.replace(/:[A-Za-z0-9_-]+(\([^)]*\))?/g, '').trim();
  if (tagPart && tagPart !== '*') {
    if (node.platformRaw.tag !== tagPart.toLowerCase()) return false;
  }

  for (const check of attrChecks) {
    if (!(check.name in attrs)) return false;
    if (check.hasValue && attrs[check.name] !== check.value) return false;
  }

  // Avoid unused parameter warning if future combinators inspect nodeMap
  void nodeMap;
  return true;
}

function resolveSelectorToNodeIds(selector, nodes, nodeMap) {
  if (typeof selector !== 'string') return [];
  const groups = selector.split(',').map((s) => s.trim()).filter(Boolean);
  const matched = new Set();

  for (const group of groups) {
    const tokens = group.split(/\s*(>)\s*|\s+/).filter((t) => t !== undefined && t !== '');
    if (tokens.length === 0) continue;

    for (const node of nodes) {
      let idx = tokens.length - 1;
      if (!matchesSimpleSelector(node, tokens[idx], nodeMap)) continue;
      idx -= 1;

      let cursor = node;
      let ok = true;
      while (idx >= 0 && ok) {
        if (tokens[idx] === '>') {
          idx -= 1;
          const parent = cursor.parentId ? nodeMap.get(cursor.parentId) : null;
          if (!parent || !matchesSimpleSelector(parent, tokens[idx], nodeMap)) {
            ok = false;
          } else {
            cursor = parent;
            idx -= 1;
          }
        } else {
          let parent = cursor.parentId ? nodeMap.get(cursor.parentId) : null;
          let found = false;
          while (parent) {
            if (matchesSimpleSelector(parent, tokens[idx], nodeMap)) {
              cursor = parent;
              found = true;
              break;
            }
            parent = parent.parentId ? nodeMap.get(parent.parentId) : null;
          }
          if (!found) {
            ok = false;
          } else {
            idx -= 1;
          }
        }
      }

      if (ok) matched.add(node.id);
    }
  }

  return [...matched];
}

function findClosestAncestorIds(nodeIds, selector, nodeMap) {
  const result = new Set();
  for (const id of nodeIds) {
    let cursor = nodeMap.get(id) || null;
    while (cursor) {
      if (matchesSimpleSelector(cursor, selector, nodeMap)) {
        result.add(cursor.id);
        break;
      }
      cursor = cursor.parentId ? nodeMap.get(cursor.parentId) : null;
    }
  }
  return [...result];
}

function formatNodeLabel(node) {
  if (!node) return 'unknown';
  return node.label || node.path || 'unknown';
}

/**
 * Extracts selector string from DOM lookup calls:
 * - document.getElementById('foo') -> '#foo'
 * - document.querySelector('.bar') -> '.bar'
 * - document.querySelectorAll('.bar') -> '.bar'
 */
function extractSelectorFromCall(node) {
  if (!node || node.type !== 'CallExpression') return null;
  if (node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
  const method = node.callee.property.name;
  const arg = node.arguments[0];
  if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') return null;

  if (method === 'getElementById') {
    return { method, selector: `#${arg.value}`, raw: arg.value };
  }
  if (method === 'querySelector' || method === 'querySelectorAll') {
    return { method, selector: arg.value, raw: arg.value };
  }
  return null;
}

/**
 * Returns { rootName, propPath } if expr is an Identifier or MemberExpression chain
 * rooted at an Identifier (e.g., cartState.items[i].qty -> { rootName: 'cartState', propPath: 'cartState.items' }).
 */
function getMemberRoot(expr) {
  if (!expr) return null;
  const parts = [];
  let cursor = expr;
  while (cursor.type === 'MemberExpression') {
    if (!cursor.computed && cursor.property.type === 'Identifier') {
      parts.unshift(cursor.property.name);
    } else if (cursor.computed && cursor.property.type === 'Literal') {
      parts.unshift(String(cursor.property.value));
    } else {
      parts.unshift('*');
    }
    cursor = cursor.object;
  }
  if (cursor.type !== 'Identifier') return null;
  const cleanProp = parts[0] && parts[0] !== '*' ? `${cursor.name}.${parts[0]}` : cursor.name;
  return { rootName: cursor.name, propPath: cleanProp };
}

function isDomWriteExpression(node, localEnv, globalDomEnv) {
  // Assignment: el.textContent = ..., el.style.display = ...
  if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') {
    const info = getMemberRoot(node.left);
    if (!info) return null;
    const binding = localEnv.get(info.rootName) || globalDomEnv.get(info.rootName);
    if (!binding) return null;
    const prop = info.propPath.split('.')[1];
    if (!prop || DOM_WRITE_PROPS.has(prop)) {
      return { binding, reason: `writes ${info.propPath}` };
    }
  }

  // Method call: el.classList.add(...), el.setAttribute(...), el.appendChild(...)
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed) {
    const method = node.callee.property.name;
    if (!DOM_WRITE_METHODS.has(method)) return null;
    const info = getMemberRoot(node.callee.object);
    if (!info) return null;
    const binding = localEnv.get(info.rootName) || globalDomEnv.get(info.rootName);
    if (!binding) return null;
    return { binding, reason: `calls ${info.propPath}.${method}()` };
  }

  return null;
}

function parseScriptAst(code) {
  try {
    return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  } catch {
    return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  }
}

function analyzeScripts(scripts, nodes, nodeMap) {
  // variable -> { selector, nodeIds }
  const globalDomEnv = new Map();
  // variable -> { initType }
  const stateVars = new Map();
  // fnName -> Function AST node
  const functionDefs = new Map();
  // listener records: { targetNodeIds, eventType, handlerNode, localEnv, handlerLabel }
  const listenerRecords = [];
  let parsedScriptCount = 0;
  let failedScriptCount = 0;

  for (const script of scripts) {
    const scriptCode = typeof script === 'string' ? script : script.code;
    const scriptLabel = typeof script === 'string' ? 'inline script' : script.label;
    let ast;
    try {
      ast = parseScriptAst(scriptCode);
      parsedScriptCount += 1;
    } catch (err) {
      failedScriptCount += 1;
      console.warn(`Warning: failed to parse ${scriptLabel} with Acorn: ${err.message}`);
      continue;
    }

    // Pass 1: collect top-level bindings & function declarations
    for (const stmt of ast.body) {
      if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
        functionDefs.set(stmt.id.name, stmt);
        continue;
      }

      if (stmt.type !== 'VariableDeclaration') continue;
      for (const decl of stmt.declarations) {
        if (decl.id.type !== 'Identifier' || !decl.init) continue;
        const varName = decl.id.name;

        const selectorCall = extractSelectorFromCall(decl.init);
        if (selectorCall) {
          const nodeIds = resolveSelectorToNodeIds(selectorCall.selector, nodes, nodeMap);
          globalDomEnv.set(varName, { selector: selectorCall.selector, nodeIds });
          continue;
        }

        if (
          decl.init.type === 'FunctionExpression' ||
          decl.init.type === 'ArrowFunctionExpression'
        ) {
          functionDefs.set(varName, decl.init);
          continue;
        }

        if (
          decl.init.type === 'ObjectExpression' ||
          decl.init.type === 'ArrayExpression' ||
          decl.init.type === 'Literal' ||
          decl.init.type === 'NewExpression'
        ) {
          stateVars.set(varName, { initType: decl.init.type });
        }
      }
    }

    function resolveTargetExpr(expr, localEnv) {
      if (!expr) return { selector: null, nodeIds: [] };
      if (expr.type === 'Identifier') {
        if (expr.name === 'document' || expr.name === 'window') {
          const root = nodes.find((n) => n.parentId === null);
          return { selector: expr.name, nodeIds: root ? [root.id] : [] };
        }
        const bound = localEnv.get(expr.name) || globalDomEnv.get(expr.name);
        return bound || { selector: null, nodeIds: [] };
      }
      const selectorCall = extractSelectorFromCall(expr);
      if (selectorCall) {
        return {
          selector: selectorCall.selector,
          nodeIds: resolveSelectorToNodeIds(selectorCall.selector, nodes, nodeMap)
        };
      }
      return { selector: null, nodeIds: [] };
    }

    // Pass 2: locate addEventListener calls (including inside .forEach callbacks)
    walk.ancestor(ast, {
      CallExpression(node, ancestors) {
        if (
          node.callee.type !== 'MemberExpression' ||
          node.callee.computed ||
          node.callee.property.name !== 'addEventListener'
        ) {
          return;
        }

        const eventArg = node.arguments[0];
        const handlerArg = node.arguments[1];
        if (!eventArg || eventArg.type !== 'Literal' || typeof eventArg.value !== 'string') return;
        if (!handlerArg) return;

        // Build local binding env from enclosing .forEach callbacks (e.g., addButtons.forEach(button => ...))
        const localEnv = new Map();
        const forEachParams = [];
        for (let i = 0; i < ancestors.length - 1; i += 1) {
          const anc = ancestors[i];
          if (
            anc.type === 'CallExpression' &&
            anc.callee.type === 'MemberExpression' &&
            !anc.callee.computed &&
            anc.callee.property.name === 'forEach'
          ) {
            const cb = anc.arguments[0];
            if (
              cb &&
              (cb.type === 'FunctionExpression' || cb.type === 'ArrowFunctionExpression') &&
              cb.params[0]?.type === 'Identifier'
            ) {
              const collection = resolveTargetExpr(anc.callee.object, localEnv);
              if (collection.nodeIds.length > 0) {
                localEnv.set(cb.params[0].name, collection);
                forEachParams.push(cb.params[0].name);
              }
            }
          }
        }

        const target = resolveTargetExpr(node.callee.object, localEnv);
        if (target.nodeIds.length === 0) return;

        let handlerNode = handlerArg;
        let handlerLabel = 'inline handler';
        if (handlerArg.type === 'Identifier' && functionDefs.has(handlerArg.name)) {
          handlerNode = functionDefs.get(handlerArg.name);
          handlerLabel = `${handlerArg.name}()`;
        }

        const targetParamName =
          node.callee.object.type === 'Identifier' &&
          forEachParams.includes(node.callee.object.name)
            ? node.callee.object.name
            : null;

        listenerRecords.push({
          targetNodeIds: target.nodeIds,
          targetSelector: target.selector,
          targetParamName,
          eventType: eventArg.value,
          handlerNode,
          localEnv,
          handlerLabel
        });
      }
    });
  }

  /**
   * Analyze a function body or expression node to collect:
   * - domRefs: Map<nodeId, Set<reason>>
   * - domWrites: Set<nodeId>
   * - stateReads: Map<stateName, Set<propPath>>
   * - stateWrites: Map<stateName, Set<propPath>>
   * - calls: Set<fnName>
   */
  function analyzeBody(rootNode, seedEnv = new Map()) {
    const localEnv = new Map(seedEnv);
    const domRefs = new Map();
    const domWrites = new Set();
    const stateReads = new Map();
    const stateWrites = new Map();
    const calls = new Set();

    const addDomRef = (nodeId, reason) => {
      if (!domRefs.has(nodeId)) domRefs.set(nodeId, new Set());
      domRefs.get(nodeId).add(reason);
    };

    const addStateAccess = (map, stateName, propPath) => {
      if (!map.has(stateName)) map.set(stateName, new Set());
      map.get(stateName).add(propPath);
    };

    // Collect deferred addEventListener callback nodes so synchronous body analysis skips them
    const deferredCallbacks = new Set();
    walk.simple(rootNode, {
      CallExpression(node) {
        if (
          node.callee.type === 'MemberExpression' &&
          !node.callee.computed &&
          node.callee.property.name === 'addEventListener' &&
          node.arguments[1] &&
          (node.arguments[1].type === 'FunctionExpression' ||
            node.arguments[1].type === 'ArrowFunctionExpression')
        ) {
          deferredCallbacks.add(node.arguments[1]);
        }
      }
    });

    const isInsideDeferred = (ancestors) => {
      for (let i = 0; i < ancestors.length - 1; i += 1) {
        if (deferredCallbacks.has(ancestors[i])) return true;
      }
      return false;
    };

    // Pre-pass: gather local DOM aliases declared inside this body (e.g., const card = button.closest('.product-card'))
    walk.ancestor(rootNode, {
      VariableDeclarator(decl, ancestors) {
        if (isInsideDeferred(ancestors)) return;
        if (decl.id.type !== 'Identifier' || !decl.init) return;
        const selectorCall = extractSelectorFromCall(decl.init);
        if (selectorCall) {
          const obj = decl.init.callee.object;
          if (obj.type === 'Identifier') {
            const parentBinding = localEnv.get(obj.name) || globalDomEnv.get(obj.name);
            if (parentBinding && parentBinding.selector) {
              const scopedIds = resolveSelectorToNodeIds(
                `${parentBinding.selector} ${selectorCall.selector}`,
                nodes,
                nodeMap
              );
              localEnv.set(decl.id.name, {
                selector: selectorCall.selector,
                nodeIds: scopedIds
              });
              return;
            }
          }
          localEnv.set(decl.id.name, {
            selector: selectorCall.selector,
            nodeIds: resolveSelectorToNodeIds(selectorCall.selector, nodes, nodeMap)
          });
          return;
        }

        // element.closest('.card')
        if (
          decl.init.type === 'CallExpression' &&
          decl.init.callee.type === 'MemberExpression' &&
          !decl.init.callee.computed &&
          decl.init.callee.property.name === 'closest' &&
          decl.init.arguments[0]?.type === 'Literal' &&
          typeof decl.init.arguments[0].value === 'string'
        ) {
          const base = decl.init.callee.object;
          if (base.type === 'Identifier') {
            const baseBinding = localEnv.get(base.name) || globalDomEnv.get(base.name);
            if (baseBinding) {
              const ancestorIds = findClosestAncestorIds(
                baseBinding.nodeIds,
                decl.init.arguments[0].value,
                nodeMap
              );
              localEnv.set(decl.id.name, {
                selector: decl.init.arguments[0].value,
                nodeIds: ancestorIds
              });
            }
          }
        }
      }
    });

    // Main pass: record writes, reads, DOM references, and function calls
    const writeExprNodes = new Set();

    walk.ancestor(rootNode, {
      AssignmentExpression(node, ancestors) {
        if (isInsideDeferred(ancestors)) return;
        const write = isDomWriteExpression(node, localEnv, globalDomEnv);
        if (write) {
          for (const id of write.binding.nodeIds) {
            domWrites.add(id);
            addDomRef(id, write.reason);
          }
        }

        const root = getMemberRoot(node.left);
        if (root && stateVars.has(root.rootName)) {
          addStateAccess(stateWrites, root.rootName, root.propPath);
          writeExprNodes.add(node.left);
        }
      },
      UpdateExpression(node, ancestors) {
        if (isInsideDeferred(ancestors)) return;
        const root = getMemberRoot(node.argument);
        if (root && stateVars.has(root.rootName)) {
          addStateAccess(stateWrites, root.rootName, root.propPath);
          writeExprNodes.add(node.argument);
        }
      },
      UnaryExpression(node, ancestors) {
        if (isInsideDeferred(ancestors)) return;
        if (node.operator !== 'delete') return;
        const root = getMemberRoot(node.argument);
        if (root && stateVars.has(root.rootName)) {
          addStateAccess(stateWrites, root.rootName, root.propPath);
          writeExprNodes.add(node.argument);
        }
      },
      CallExpression(node, ancestors) {
        if (isInsideDeferred(ancestors)) return;
        // Direct function call
        if (node.callee.type === 'Identifier' && functionDefs.has(node.callee.name)) {
          calls.add(node.callee.name);
        }

        // DOM mutation methods (classList.add, setAttribute, appendChild, etc.)
        const write = isDomWriteExpression(node, localEnv, globalDomEnv);
        if (write) {
          for (const id of write.binding.nodeIds) {
            domWrites.add(id);
            addDomRef(id, write.reason);
          }
        }

        // State mutating method calls (cartState.items.push(...))
        if (node.callee.type === 'MemberExpression' && !node.callee.computed) {
          const method = node.callee.property.name;
          if (MUTATING_METHODS.has(method)) {
            const root = getMemberRoot(node.callee.object);
            if (root && stateVars.has(root.rootName)) {
              addStateAccess(stateWrites, root.rootName, root.propPath);
              writeExprNodes.add(node.callee.object);
            }
          }
        }

        // Inline DOM selector lookup inside handler/function
        const sel = extractSelectorFromCall(node);
        if (sel) {
          const ids = resolveSelectorToNodeIds(sel.selector, nodes, nodeMap);
          for (const id of ids) {
            addDomRef(id, `queries ${sel.selector}`);
          }
        }
      },
      MemberExpression(node, ancestors) {
        if (isInsideDeferred(ancestors)) return;
        if (writeExprNodes.has(node)) return;
        const root = getMemberRoot(node);
        if (!root) return;

        if (stateVars.has(root.rootName)) {
          addStateAccess(stateReads, root.rootName, root.propPath);
        } else {
          const binding = localEnv.get(root.rootName) || globalDomEnv.get(root.rootName);
          if (binding) {
            for (const id of binding.nodeIds) {
              addDomRef(id, `references ${root.rootName}`);
            }
          }
        }
      }
    });

    return { domRefs, domWrites, stateReads, stateWrites, calls };
  }

  // Pre-analyze named functions
  const fnSummaries = new Map();
  for (const [fnName, fnNode] of functionDefs.entries()) {
    fnSummaries.set(fnName, analyzeBody(fnNode.body || fnNode));
  }

  function mergeTransitive(initialSummary) {
    const domRefs = new Map();
    const domWrites = new Set(initialSummary.domWrites);
    const stateReads = new Map();
    const stateWrites = new Map();
    const calledFns = new Set();

    const copyMap = (src, dst, viaLabel) => {
      for (const [key, vals] of src.entries()) {
        if (!dst.has(key)) dst.set(key, new Set());
        for (const v of vals) {
          dst.get(key).add(viaLabel ? `${v} via ${viaLabel}()` : v);
        }
      }
    };

    copyMap(initialSummary.domRefs, domRefs, null);
    copyMap(initialSummary.stateReads, stateReads, null);
    copyMap(initialSummary.stateWrites, stateWrites, null);

    const queue = [...initialSummary.calls];
    const visited = new Set();
    while (queue.length > 0) {
      const fnName = queue.shift();
      if (visited.has(fnName)) continue;
      visited.add(fnName);
      calledFns.add(fnName);

      const summary = fnSummaries.get(fnName);
      if (!summary) continue;

      copyMap(summary.domRefs, domRefs, fnName);
      copyMap(summary.stateReads, stateReads, null);
      copyMap(summary.stateWrites, stateWrites, null);
      for (const wid of summary.domWrites) domWrites.add(wid);
      for (const nextFn of summary.calls) {
        if (!visited.has(nextFn)) queue.push(nextFn);
      }
    }

    return { domRefs, domWrites, stateReads, stateWrites, calledFns };
  }

  // Attach static signals.events & build eventBinding edges
  const eventBindingMap = new Map(); // `${src}->${dst}` -> { source, target, evidence: Set }

  // Track shared state readers and writers per state variable:
  // stateAccess: Map<stateName, { writers: Map<nodeId, Set<prop>>, readers: Map<nodeId, Set<prop>> }>
  const stateAccess = new Map();
  const recordState = (stateName, role, nodeId, props) => {
    if (!stateAccess.has(stateName)) {
      stateAccess.set(stateName, { writers: new Map(), readers: new Map() });
    }
    const bucket = stateAccess.get(stateName)[role];
    if (!bucket.has(nodeId)) bucket.set(nodeId, new Set());
    for (const p of props) bucket.get(nodeId).add(p);

    const node = nodeMap.get(nodeId);
    if (node && !node.signals.stateKeys.includes(stateName)) {
      node.signals.stateKeys.push(stateName);
    }
  };

  for (const rec of listenerRecords) {
    for (const srcId of rec.targetNodeIds) {
      const srcNode = nodeMap.get(srcId);
      if (!srcNode) continue;

      const scopedEnv = new Map(rec.localEnv);
      if (rec.targetParamName) {
        scopedEnv.set(rec.targetParamName, {
          selector: rec.targetSelector,
          nodeIds: [srcId]
        });
      }

      const directSummary = analyzeBody(rec.handlerNode.body || rec.handlerNode, scopedEnv);
      const full = mergeTransitive(directSummary);

      const exists = srcNode.signals.events.some(
        (l) => l.type === rec.eventType && l.confidence === 'static'
      );
      if (!exists) {
        srcNode.signals.events.push({ type: rec.eventType, confidence: 'static' });
      }

      // Emit eventBinding edges from listener target to referenced/mutated elements
      for (const [dstId, reasons] of full.domRefs.entries()) {
        if (dstId === srcId) continue;
        const dstNode = nodeMap.get(dstId);
        if (!dstNode) continue;

        const key = `${srcId}->${dstId}`;
        if (!eventBindingMap.has(key)) {
          eventBindingMap.set(key, {
            source: srcId,
            target: dstId,
            evidence: new Set()
          });
        }

        const reasonList = [...reasons];
        const primaryReason =
          reasonList.find((r) => r.startsWith('writes ') || r.startsWith('calls ')) ||
          reasonList[0];
        const srcLabel = formatNodeLabel(srcNode);
        const dstLabel = formatNodeLabel(dstNode);
        const handlerDesc = rec.handlerLabel !== 'inline handler' ? ` (${rec.handlerLabel})` : '';
        eventBindingMap.get(key).evidence.add(
          `${rec.eventType} listener on ${srcLabel}${handlerDesc} ${primaryReason} targeting ${dstLabel}`
        );
      }

      // Record state reads/writes performed by this listener target
      for (const [stateName, props] of full.stateWrites.entries()) {
        recordState(stateName, 'writers', srcId, props);
      }
      for (const [stateName, props] of full.stateReads.entries()) {
        recordState(stateName, 'readers', srcId, props);
      }
    }
  }

  // Also record DOM elements directly mutated by functions that read/write shared state
  // (e.g., cartBadge, cartTotalEl, cartItemsEl, cartEmptyMsg updated by renderCart / recalculateCart)
  for (const [, directSummary] of fnSummaries.entries()) {
    const touchedStates = new Set([
      ...directSummary.stateReads.keys(),
      ...directSummary.stateWrites.keys()
    ]);
    for (const stateName of touchedStates) {
      const readProps =
        directSummary.stateReads.get(stateName) ||
        directSummary.stateWrites.get(stateName) ||
        new Set([stateName]);
      for (const domWriteId of directSummary.domWrites) {
        recordState(stateName, 'readers', domWriteId, readProps);
      }
    }
  }

  // Build dataBinding edges from writer -> reader matching shared state properties
  const dataBindingMap = new Map(); // `${src}->${dst}:${stateName}` -> { source, target, evidence: Set }

  for (const [stateName, access] of stateAccess.entries()) {
    const writerIds = [...access.writers.keys()];
    const readerIds = [...access.readers.keys()];

    for (const wId of writerIds) {
      const wNode = nodeMap.get(wId);
      if (!wNode) continue;
      const wPropSet = access.writers.get(wId);

      for (const rId of readerIds) {
        if (wId === rId) continue;
        const rNode = nodeMap.get(rId);
        if (!rNode) continue;
        const rPropSet = access.readers.get(rId);

        const sharedProps = [...wPropSet].filter(
          (p) => p === stateName || rPropSet.has(stateName) || rPropSet.has(p)
        );
        if (sharedProps.length === 0) continue;

        const key = `${wId}->${rId}:${stateName}`;
        if (!dataBindingMap.has(key)) {
          dataBindingMap.set(key, {
            source: wId,
            target: rId,
            evidence: new Set()
          });
        }

        dataBindingMap.get(key).evidence.add(
          `Shared state '${stateName}' (${sharedProps.join(', ')}): ${formatNodeLabel(wNode)} writes, ${formatNodeLabel(rNode)} reads/renders`
        );
      }
    }
  }

  const eventBindingEdges = [...eventBindingMap.values()].map((entry) => ({
    source: entry.source,
    target: entry.target,
    type: 'eventBinding',
    weight: EDGE_WEIGHTS.eventBinding,
    confidence: 'static',
    evidence: [...entry.evidence]
  }));

  const dataBindingEdges = [...dataBindingMap.values()].map((entry) => ({
    source: entry.source,
    target: entry.target,
    type: 'dataBinding',
    weight: EDGE_WEIGHTS.dataBinding,
    confidence: 'static',
    evidence: [...entry.evidence]
  }));

  return {
    stateObjects: [...stateAccess.keys()],
    eventBindingEdges,
    dataBindingEdges,
    parsedScriptCount,
    failedScriptCount
  };
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function resolveOutputPath(outputArg) {
  if (!outputArg || !outputArg.trim()) {
    return path.resolve(process.cwd(), DEFAULT_OUTPUT);
  }
  const trimmed = outputArg.trim();
  const hasPathSep = trimmed.includes('/') || trimmed.includes('\\');
  if (hasPathSep || trimmed.toLowerCase().endsWith('.json')) {
    return path.resolve(process.cwd(), trimmed);
  }
  return path.resolve(process.cwd(), 'output', `${trimmed}.json`);
}

function isJavaScriptResponse(response) {
  const url = response.url();
  if (SKIP_SCRIPT_URL_RE.test(url)) return false;

  const resourceType = response.request()?.resourceType?.() || '';
  const contentType = (response.headers()['content-type'] || '').toLowerCase();
  if (contentType.includes('javascript') || contentType.includes('ecmascript')) {
    return true;
  }
  if (resourceType === 'script') {
    return true;
  }
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith('.js') || pathname.endsWith('.mjs');
  } catch {
    return false;
  }
}

async function scanDom(inputArg, outputArg, maxNodesOverride = null, options = {}) {
  const t0 = performance.now();
  const isRemoteUrl = isHttpUrl(inputArg);
  const outputPath = resolveOutputPath(outputArg);
  const envCap = Number(process.env.STRATUM_MAX_NODES);
  const maxNodes =
    Number.isInteger(maxNodesOverride) && maxNodesOverride > 0
      ? maxNodesOverride
      : Number.isInteger(envCap) && envCap > 0
        ? envCap
        : DEFAULT_MAX_NODES;
  const blockHeavyResources =
    options.blockHeavyResources !== undefined ? Boolean(options.blockHeavyResources) : true;
  const rootSelector =
    typeof options.rootSelector === 'string' && options.rootSelector.trim() !== ''
      ? options.rootSelector.trim()
      : null;

  let targetUrl;
  let sourceLabel;
  let targetOrigin = null;

  if (isRemoteUrl) {
    targetUrl = inputArg.trim();
    sourceLabel = targetUrl;
    targetOrigin = new URL(targetUrl).origin;
  } else {
    const inputPath = path.resolve(process.cwd(), inputArg || DEFAULT_INPUT);
    await readFile(inputPath, 'utf8');
    targetUrl = pathToFileURL(inputPath).href;
    sourceLabel = path.relative(process.cwd(), inputPath) || inputPath;
  }

  const externalScripts = [];
  const seenExternalUrls = new Set();
  const pendingExternalReads = [];
  let skippedExternalScriptCount = 0;

  const onResponse =
    isRemoteUrl && targetOrigin
      ? (response) => {
          const resUrl = response.url();
          if (seenExternalUrls.has(resUrl)) return;

          let resOrigin;
          try {
            resOrigin = new URL(resUrl).origin;
          } catch {
            return;
          }
          if (resOrigin !== targetOrigin) return;

          const status = response.status();
          if (status < 200 || status >= 300) return;
          if (!isJavaScriptResponse(response)) {
            const contentType = (response.headers()['content-type'] || '').toLowerCase();
            if (
              SKIP_SCRIPT_URL_RE.test(resUrl) &&
              (contentType.includes('javascript') || response.request()?.resourceType?.() === 'script')
            ) {
              skippedExternalScriptCount += 1;
            }
            return;
          }

          const contentLength = Number(response.headers()['content-length'] || 0);
          if (contentLength > MAX_EXTERNAL_SCRIPT_BYTES) {
            skippedExternalScriptCount += 1;
            return;
          }

          seenExternalUrls.add(resUrl);
          const task = (async () => {
            try {
              const text = await response.text();
              if (Buffer.byteLength(text, 'utf8') > MAX_EXTERNAL_SCRIPT_BYTES) {
                skippedExternalScriptCount += 1;
                return;
              }
              externalScripts.push({
                code: text,
                origin: 'external',
                label: resUrl
              });
            } catch {
              skippedExternalScriptCount += 1;
            }
          })();
          pendingExternalReads.push(task);
        }
      : null;

  const { page, navMs } = await getOrOpenActivePage(targetUrl, {
    viewport: VIEWPORT,
    ignoreHTTPSErrors: true,
    blockHeavyResources,
    extraBlockedTypes: isRemoteUrl ? ['websocket'] : [],
    blockUrlRe: COMBINED_BLOCK_URL_RE,
    timeout: REMOTE_GOTO_TIMEOUT_MS,
    settleWaitMs: isRemoteUrl ? REMOTE_SETTLE_WAIT_MS : 100,
    onResponse,
    forceReload: options.forceReload === true
  });

  if (pendingExternalReads.length > 0) {
    await Promise.race([
      Promise.allSettled(pendingExternalReads),
      new Promise((resolve) => setTimeout(resolve, 3000))
    ]);
  }

  const walkStart = performance.now();
  const {
      nodes,
      scripts,
      styles,
      totalElementsSeen,
      totalRawNodes,
      skippedWrappers,
      skippedHidden,
      skippedLeafNoise,
      skippedFoldedSiblings,
      foldedGroups
    } = await page.evaluate(
      ({ maxNodesCap, leafNoiseThreshold, rootSel }) => {
      const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK', 'META']);
      const WRAPPER_TAGS = new Set(['div', 'span']);
      const LEAF_NOISE_TAGS = new Set(['sup', 'sub', 'b', 'i', 'em', 'strong', 'small', 'br', 'wbr', 'cite']);
      const SUBTREE_NOISE_TAGS = new Set(['sup', 'cite']);
      const STRUCTURAL_TAGS = new Set(['nav', 'footer', 'header', 'main', 'aside', 'section', 'article', 'form', 'table', 'ul', 'ol']);
      const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
      const MODAL_DRAWER_RE = /modal|drawer/i;
      const FOLD_THRESHOLD = 4;
      const FOLD_KEEP_COUNT = 3;

      const scanRoot = rootSel ? document.querySelector(rootSel) : document.body;
      if (!scanRoot) {
        throw new Error(`Root selector "${rootSel}" not found on page`);
      }

      const totalDocElements = scanRoot.getElementsByTagName('*').length;
      const isLargeDocument = totalDocElements > leafNoiseThreshold;

      const collectedNodes = [];
      const collectedById = new Map();
      const depthById = new Map();
      let nextId = 1;
      let totalSeen = 0;
      let wrappersSkipped = 0;
      let hiddenSkipped = 0;
      let leafNoiseSkipped = 0;
      let foldedSiblingsSkipped = 0;
      let foldedGroupCount = 0;

      const ARIA_ROLE_MAP = {
        button: 'button',
        menuitem: 'button',
        menuitemcheckbox: 'button',
        menuitemradio: 'button',
        tab: 'button',
        switch: 'button',
        link: 'link',
        textbox: 'input',
        searchbox: 'input',
        combobox: 'input',
        listbox: 'input',
        spinbutton: 'input',
        checkbox: 'input',
        radio: 'input',
        slider: 'input',
        heading: 'heading',
        img: 'image',
        figure: 'image',
        'graphics-document': 'image',
        list: 'list',
        menu: 'list',
        menubar: 'list',
        tablist: 'list',
        tree: 'list',
        grid: 'list',
        listitem: 'listItem',
        treeitem: 'listItem',
        option: 'listItem',
        dialog: 'dialog',
        alertdialog: 'dialog',
        navigation: 'nav',
        nav: 'nav',
        contentinfo: 'footer',
        footer: 'footer',
        status: 'text',
        alert: 'text',
        tooltip: 'text'
      };

      const TAG_ROLE_MAP = {
        button: 'button',
        summary: 'button',
        a: 'link',
        input: 'input',
        textarea: 'input',
        select: 'input',
        h1: 'heading',
        h2: 'heading',
        h3: 'heading',
        h4: 'heading',
        h5: 'heading',
        h6: 'heading',
        img: 'image',
        picture: 'image',
        svg: 'image',
        canvas: 'image',
        video: 'image',
        audio: 'image',
        figure: 'image',
        ul: 'list',
        ol: 'list',
        dl: 'list',
        menu: 'list',
        datalist: 'list',
        li: 'listItem',
        dt: 'listItem',
        dd: 'listItem',
        option: 'listItem',
        dialog: 'dialog',
        nav: 'nav',
        footer: 'footer',
        p: 'text',
        span: 'text',
        label: 'text',
        strong: 'text',
        em: 'text',
        b: 'text',
        i: 'text',
        small: 'text',
        code: 'text',
        pre: 'text',
        blockquote: 'text',
        cite: 'text',
        time: 'text',
        mark: 'text',
        sub: 'text',
        sup: 'text',
        abbr: 'text',
        q: 'text',
        figcaption: 'text',
        caption: 'text',
        legend: 'text',
        output: 'text'
      };

      function normalizeRole(el, tag, attrs, directText) {
        const ariaRole = (attrs.role || '').trim().toLowerCase().split(/\s+/)[0];
        if (ariaRole && ARIA_ROLE_MAP[ariaRole]) {
          return ARIA_ROLE_MAP[ariaRole];
        }
        if ((attrs['aria-modal'] || '').trim().toLowerCase() === 'true') {
          return 'dialog';
        }
        if (tag === 'input') {
          const inputType = (attrs.type || '').trim().toLowerCase();
          if (inputType === 'button' || inputType === 'submit' || inputType === 'reset') {
            return 'button';
          }
          return 'input';
        }
        if (TAG_ROLE_MAP[tag]) {
          return TAG_ROLE_MAP[tag];
        }
        if (el.children.length === 0 && directText !== '') {
          return 'text';
        }
        return 'container';
      }

      function getTokens(el) {
        const raw = el.getAttribute('class') || '';
        const parts = raw.trim().split(/\s+/).filter(Boolean);
        return [...new Set(parts)];
      }

      function buildLabel(tag, attrs, tokens, domPath) {
        if (attrs.id && attrs.id.trim() !== '') return `#${attrs.id.trim()}`;
        if (tokens.length > 0) return `${tag}.${tokens[0]}`;
        return domPath || tag;
      }

      function getDirectText(el) {
        let text = '';
        for (const child of el.childNodes) {
          if (child.nodeType === Node.TEXT_NODE) {
            text += child.textContent;
          }
        }
        return text.replace(/\s+/g, ' ').trim();
      }

      function getAttributes(el) {
        const attrs = {};
        for (const attr of el.attributes) {
          attrs[attr.name] = attr.value;
        }
        return attrs;
      }

      function hasAriaAttribute(el) {
        for (const attr of el.attributes) {
          if (attr.name.toLowerCase().startsWith('aria-')) return true;
        }
        return false;
      }

      function hasDataAttribute(el) {
        for (const attr of el.attributes) {
          if (attr.name.startsWith('data-')) return true;
        }
        return false;
      }

      function hasInlineEventHandler(el) {
        for (const attr of el.attributes) {
          if (attr.name.toLowerCase().startsWith('on')) return true;
        }
        return false;
      }

      function getStructuralSignature(el) {
        const tag = el.tagName.toLowerCase();
        const rawCls = (el.getAttribute('class') || '').trim();
        const sortedClasses = rawCls ? rawCls.split(/\s+/).filter(Boolean).sort().join('.') : '';
        const childTags = [];
        const kids = el.children;
        for (let i = 0; i < kids.length; i += 1) {
          const kt = kids[i].tagName;
          if (SKIP_TAGS.has(kt)) continue;
          childTags.push(kt.toLowerCase());
        }
        return `${tag}|${sortedClasses}|${childTags.join(',')}`;
      }

      function escapeIdSelector(id) {
        const raw = String(id || '').trim();
        if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(raw)) {
          return `#${raw}`;
        }
        return `[id="${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
      }

      function escapeClassSelector(cls) {
        return `.${CSS.escape(cls)}`;
      }

      function roundFinite(val) {
        return Number.isFinite(val) ? Math.round(val * 100) / 100 : 0;
      }

      function buildPathSegment(el, tag, attrs, tokens, sameTagIndex, sameTagCount) {
        if (attrs.id && attrs.id.trim() !== '') {
          return `${tag}${escapeIdSelector(attrs.id.trim())}`;
        }
        const cls = tokens[0];
        let seg = cls ? `${tag}${escapeClassSelector(cls)}` : tag;
        if (sameTagCount > 1) {
          seg += `:nth-of-type(${sameTagIndex})`;
        }
        return seg;
      }

      function shouldKeepHidden(el) {
        if (el.id && el.id.trim() !== '') return true;
        if (hasAriaAttribute(el)) return true;
        if (hasDataAttribute(el)) return true;
        if (hasInlineEventHandler(el)) return true;
        if ((el.getAttribute('role') || '').trim() !== '') return true;
        const cls = el.getAttribute('class') || '';
        if (MODAL_DRAWER_RE.test(cls)) return true;
        return false;
      }

      function isEmptyStructuralWrapper(el, directText) {
        const tag = el.tagName.toLowerCase();
        if (!WRAPPER_TAGS.has(tag)) return false;
        if (el.id && el.id.trim() !== '') return false;
        if ((el.getAttribute('class') || '').trim() !== '') return false;
        if (hasDataAttribute(el)) return false;
        if (hasInlineEventHandler(el)) return false;
        if (directText !== '') return false;
        return el.children.length === 1;
      }

      function isFormattingLeafNoise(el, tag, attrs, tokens) {
        if (!isLargeDocument) return { skipNode: false, skipSubtree: false };
        if (attrs.id && attrs.id.trim() !== '') return { skipNode: false, skipSubtree: false };
        if (hasInlineEventHandler(el)) return { skipNode: false, skipSubtree: false };

        if (LEAF_NOISE_TAGS.has(tag)) {
          return {
            skipNode: true,
            skipSubtree: SUBTREE_NOISE_TAGS.has(tag) || el.children.length === 0
          };
        }

        if (tag === 'span' && tokens.length === 0 && !hasDataAttribute(el)) {
          return { skipNode: true, skipSubtree: false };
        }

        return { skipNode: false, skipSubtree: false };
      }

      function walkChildren(kids, parentId, parentPath, nextAncestorHidden, depth) {
        if (!kids || kids.length === 0) return;

        const tagCounts = new Map();
        for (let i = 0; i < kids.length; i += 1) {
          const kt = kids[i].tagName;
          tagCounts.set(kt, (tagCounts.get(kt) || 0) + 1);
        }

        // Sibling Template Folding: when > 5 direct children share exact structural signature
        // (tagName + sorted classList + direct child tag pattern), keep first 3 representatives,
        // attach repeatCount to the first one, and skip walking the remaining duplicate siblings.
        let sigTotals = null;
        if (kids.length > FOLD_THRESHOLD) {
          sigTotals = new Map();
          for (let i = 0; i < kids.length; i += 1) {
            const child = kids[i];
            if (SKIP_TAGS.has(child.tagName)) continue;
            const sig = getStructuralSignature(child);
            sigTotals.set(sig, (sigTotals.get(sig) || 0) + 1);
          }
          let anyFoldable = false;
          for (const cnt of sigTotals.values()) {
            if (cnt > FOLD_THRESHOLD) {
              anyFoldable = true;
              foldedGroupCount += 1;
            }
          }
          if (!anyFoldable) sigTotals = null;
        }

        const sigSeen = sigTotals ? new Map() : null;
        const tagSeen = new Map();

        for (let i = 0; i < kids.length; i += 1) {
          const child = kids[i];
          const kt = child.tagName;
          const idx = (tagSeen.get(kt) || 0) + 1;
          tagSeen.set(kt, idx);

          if (SKIP_TAGS.has(kt)) continue;

          let repeatCount = 0;
          if (sigTotals) {
            const sig = getStructuralSignature(child);
            const totalForSig = sigTotals.get(sig) || 0;
            if (totalForSig > FOLD_THRESHOLD) {
              const seenCount = (sigSeen.get(sig) || 0) + 1;
              sigSeen.set(sig, seenCount);
              if (seenCount > FOLD_KEEP_COUNT) {
                foldedSiblingsSkipped += 1;
                continue;
              }
              if (seenCount === 1) {
                repeatCount = totalForSig;
              }
            }
          }

          walkElement(child, parentId, parentPath, nextAncestorHidden, depth + 1, idx, tagCounts.get(kt), repeatCount);
        }
      }

      function walkElement(el, parentId, parentPath, ancestorHidden, depth, sameTagIndex, sameTagCount, repeatCount = 0) {
        if (SKIP_TAGS.has(el.tagName)) return;
        totalSeen += 1;

        const tag = el.tagName.toLowerCase();
        const isSvg = tag === 'svg';
        const attrs = getAttributes(el);
        const tokens = getTokens(el);

        const noise = isFormattingLeafNoise(el, tag, attrs, tokens);
        if (noise.skipNode) {
          leafNoiseSkipped += 1;
          if (!noise.skipSubtree && !isSvg) {
            walkChildren(el.children, parentId, parentPath, ancestorHidden, depth);
          }
          return;
        }

        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const selfHidden =
          ancestorHidden ||
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          parseFloat(style.opacity) === 0;
        const isZeroArea = rect.width === 0 && rect.height === 0;
        const isVisible = !selfHidden && !isZeroArea;
        const directText = getDirectText(el);

        const skipWrapper = isEmptyStructuralWrapper(el, directText);
        const skipZeroAreaDecorative = isZeroArea && !shouldKeepHidden(el) && directText === '';
        const keep = !skipWrapper && !skipZeroAreaDecorative && (isVisible || shouldKeepHidden(el));

        if (!keep) {
          if (skipWrapper || skipZeroAreaDecorative) wrappersSkipped += 1;
          else hiddenSkipped += 1;
        }

        const seg = buildPathSegment(el, tag, attrs, tokens, sameTagIndex, sameTagCount);
        const domPath = attrs.id && attrs.id.trim() !== '' && tag === 'body'
          ? seg
          : parentPath
            ? `${parentPath} > ${seg}`
            : seg;

        let currentId = parentId;
        if (keep) {
          const id = `node-${nextId}`;
          nextId += 1;

          const role = normalizeRole(el, tag, attrs, directText);
          const label = buildLabel(tag, attrs, tokens, domPath);

          const bounds = isVisible
            ? {
                x: roundFinite(rect.x),
                y: roundFinite(rect.y),
                w: roundFinite(rect.width),
                h: roundFinite(rect.height)
              }
            : { x: 0, y: 0, w: 0, h: 0 };

          const record = {
            id,
            role,
            label,
            path: domPath,
            text: directText,
            parentId,
            childrenIds: [],
            bounds,
            isVisible,
            signals: {
              tokens,
              events: [],
              stateKeys: []
            },
            platformRaw: {
              tag,
              attributes: attrs,
              computedStyle: {
                display: style.display,
                position: style.position,
                color: style.color,
                backgroundColor: style.backgroundColor,
                fontSize: style.fontSize
              }
            }
          };

          if (repeatCount > 1) {
            record.repeatCount = repeatCount;
          }

          collectedNodes.push(record);
          collectedById.set(id, record);
          depthById.set(id, depth);
          if (parentId !== null) {
            const parentRecord = collectedById.get(parentId);
            if (parentRecord) parentRecord.childrenIds.push(id);
          }
          currentId = id;
        }

        // Keep <svg> itself as a single atomic leaf node (do not walk <path>, <g>, <circle>)
        if (isSvg) return;

        // If an element is display:none and has no kept hidden descendants, skip walking unless root
        const nextAncestorHidden = ancestorHidden || style.display === 'none' || parseFloat(style.opacity) === 0;
        walkChildren(el.children, currentId, domPath, nextAncestorHidden, depth);
      }

      walkElement(scanRoot, null, '', false, 0, 1, 1, 0);

      const rawNodeCount = collectedNodes.length;
      let finalNodes = collectedNodes;

      // Prioritize structural containers, interactive elements, headings, and ID/event elements
      if (collectedNodes.length > maxNodesCap) {
        const scored = collectedNodes.map((n, orderIdx) => {
          let score = 0;
          if (n.parentId === null) score = 10000;
          else {
            const tag = n.platformRaw.tag;
            const attrs = n.platformRaw.attributes;
            if (attrs.id && attrs.id.trim() !== '') score += 40;
            for (const key of Object.keys(attrs)) {
              if (key.toLowerCase().startsWith('on')) {
                score += 35;
                break;
              }
            }
            if (n.role === 'button' || n.role === 'input' || n.role === 'dialog') score += 35;
            else if (STRUCTURAL_TAGS.has(tag) || n.role === 'nav' || n.role === 'footer') score += 25;
            else if (HEADING_TAGS.has(tag) || n.role === 'heading') score += 22;
            else if (n.role === 'link') score += 10;
            const depth = depthById.get(n.id) || 0;
            score += Math.max(0, 14 - depth);
          }
          return { id: n.id, score, orderIdx };
        });

        scored.sort((a, b) => b.score - a.score || a.orderIdx - b.orderIdx);
        const keepIds = new Set();
        for (let i = 0; i < maxNodesCap; i += 1) {
          keepIds.add(scored[i].id);
        }

        const kept = [];
        for (let i = 0; i < collectedNodes.length; i += 1) {
          const n = collectedNodes[i];
          if (!keepIds.has(n.id)) continue;
          let pid = n.parentId;
          while (pid !== null && !keepIds.has(pid)) {
            const parent = collectedById.get(pid);
            pid = parent ? parent.parentId : null;
          }
          n.parentId = pid;
          n.childrenIds = [];
          kept.push(n);
        }

        const keptById = new Map(kept.map((n) => [n.id, n]));
        for (let i = 0; i < kept.length; i += 1) {
          const n = kept[i];
          if (n.parentId !== null) {
            const pRec = keptById.get(n.parentId);
            if (pRec) pRec.childrenIds.push(n.id);
          }
        }
        finalNodes = kept;
      }

      const inlineScripts = Array.from(document.querySelectorAll('script'))
        .filter((s) => {
          if (s.hasAttribute('src')) return false;
          const type = (s.getAttribute('type') || '').trim().toLowerCase();
          return type === '' || type === 'text/javascript' || type === 'application/javascript' || type === 'module';
        })
        .map((s, idx) => ({
          code: s.textContent || '',
          origin: 'inline',
          label: `inline script #${idx + 1}`
        }));

      // Capture raw inline <style> tags and readable stylesheet rules
      const collectedStyles = [];
      const inlineStyleEls = new Set(Array.from(document.querySelectorAll('style')));
      inlineStyleEls.forEach((el, idx) => {
        const cssText = el.textContent || '';
        const rules = [];
        try {
          if (el.sheet && el.sheet.cssRules) {
            for (const rule of el.sheet.cssRules) {
              rules.push({
                selectorText: rule.selectorText || null,
                cssText: rule.cssText || ''
              });
            }
          }
        } catch {
          // Ignore unreadable inline sheet rules
        }
        collectedStyles.push({
          origin: 'inline',
          label: `inline style #${idx + 1}`,
          cssText,
          rules
        });
      });

      let externalStyleIdx = 0;
      for (const sheet of Array.from(document.styleSheets)) {
        if (sheet.ownerNode && inlineStyleEls.has(sheet.ownerNode)) continue;
        externalStyleIdx += 1;
        const label = sheet.href || `stylesheet #${externalStyleIdx}`;
        const rules = [];
        let cssText = '';
        try {
          for (const rule of sheet.cssRules) {
            rules.push({
              selectorText: rule.selectorText || null,
              cssText: rule.cssText || ''
            });
          }
          cssText = rules.map((r) => r.cssText).join('\n');
        } catch {
          // Cross-origin stylesheet blocked by CORS; skip rules safely
          continue;
        }
        if (rules.length > 0 || cssText.trim().length > 0) {
          collectedStyles.push({
            origin: sheet.href ? 'external' : 'cssom',
            label,
            cssText,
            rules
          });
        }
      }

      return {
        nodes: finalNodes,
        scripts: inlineScripts,
        styles: collectedStyles,
        totalElementsSeen: totalSeen,
        totalRawNodes: rawNodeCount,
        skippedWrappers: wrappersSkipped,
        skippedHidden: hiddenSkipped,
        skippedLeafNoise: leafNoiseSkipped,
        skippedFoldedSiblings: foldedSiblingsSkipped,
        foldedGroups: foldedGroupCount
      };
      },
      { maxNodesCap: maxNodes, leafNoiseThreshold: LEAF_NOISE_DOC_THRESHOLD, rootSel: rootSelector }
    );

    const rawViewport = page.viewportSize() || VIEWPORT;
    const viewport = {
      w: Number.isFinite(rawViewport.width) && rawViewport.width > 0 ? rawViewport.width : VIEWPORT.width,
      h: Number.isFinite(rawViewport.height) && rawViewport.height > 0 ? rawViewport.height : VIEWPORT.height
    };

    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    // Emit hierarchy edges
    const hierarchyEdges = [];
    for (const node of nodes) {
      if (node.parentId === null) continue;
      const parentNode = nodeMap.get(node.parentId);
      hierarchyEdges.push({
        source: node.parentId,
        target: node.id,
        type: 'hierarchy',
        weight: EDGE_WEIGHTS.hierarchy,
        confidence: 'static',
        evidence: [
          `${formatNodeLabel(parentNode)} directly contains ${formatNodeLabel(node)} in the DOM tree`
        ]
      });
    }

    // Analyze inline + captured same-origin external scripts with Acorn + acorn-walk
    const allScripts = [...scripts, ...externalScripts];
    const {
      stateObjects,
      eventBindingEdges,
      dataBindingEdges,
      parsedScriptCount,
      failedScriptCount
    } = analyzeScripts(allScripts, nodes, nodeMap);

    const allRawEdges = [...hierarchyEdges, ...eventBindingEdges, ...dataBindingEdges];
    const edges = allRawEdges.map((edge, idx) => ({
      id: `edge-${idx + 1}`,
      ...edge
    }));

    const edgeCountsByType = {
      hierarchy: hierarchyEdges.length,
      eventBinding: eventBindingEdges.length,
      dataBinding: dataBindingEdges.length
    };

    const walkMs = Math.round(performance.now() - walkStart);
    const hiddenCount = nodes.filter((n) => !n.isVisible).length;
    const rawTotalCount = totalRawNodes + skippedFoldedSiblings;
    const output = {
      meta: {
        schemaVersion: '2.0',
        targetKind: 'web',
        scanMode: 'playwright',
        source: sourceLabel,
        viewport,
        extractedAt: new Date().toISOString(),
        fileUrl: targetUrl,
        isRemoteUrl,
        inlineScriptCount: scripts.length,
        externalScriptCount: externalScripts.length,
        skippedExternalScriptCount,
        parsedScriptCount,
        failedScriptCount,
        stateObjects,
        totalElementsSeen,
        rawNodeCount: rawTotalCount,
        keptNodeCount: nodes.length,
        totalRawNodes: rawTotalCount,
        sampledNodes: nodes.length,
        maxNodes,
        rootSelector: rootSelector || 'body',
        skippedWrappers,
        skippedHidden,
        skippedLeafNoise,
        skippedFoldedSiblings,
        foldedGroups,
        nodeCount: nodes.length,
        visibleNodeCount: nodes.length - hiddenCount,
        hiddenNodeCount: hiddenCount,
        edgeCount: edges.length,
        edgeCountsByType,
        timings: { fetchMs: navMs, walkMs }
      },
      nodes,
      edges
    };

    const isLargeOutput = nodes.length > 1000;
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(
      outputPath,
      isLargeOutput ? JSON.stringify(output) : JSON.stringify(output, null, 2),
      'utf8'
    );

    const bundlePath = path.join(path.dirname(outputPath), 'source-bundle.json');
    const sourceBundle = {
      meta: {
        schemaVersion: '2.0',
        targetKind: 'web',
        source: sourceLabel,
        fileUrl: targetUrl,
        isRemoteUrl,
        extractedAt: output.meta.extractedAt
      },
      styles,
      scripts: allScripts.map((s) => ({
        origin: s.origin || 'inline',
        label: s.label || 'script',
        code: typeof s === 'string' ? s : s.code || ''
      }))
    };
    await writeFile(
      bundlePath,
      isLargeOutput ? JSON.stringify(sourceBundle) : JSON.stringify(sourceBundle, null, 2),
      'utf8'
    );

    const scanMs = Math.round(performance.now() - t0);
    console.error(`[perf] mode=playwright fetch/nav=${navMs}ms walk=${walkMs}ms cluster=0ms extract=0ms`);
    console.error(`Scanned ${sourceLabel} -> ${path.relative(process.cwd(), outputPath)} (${scanMs}ms)`);
    console.error(`Saved source bundle -> ${path.relative(process.cwd(), bundlePath)} (${styles.length} stylesheets, ${sourceBundle.scripts.length} scripts)`);
    console.error(
      `Elements: ${totalElementsSeen} seen -> ${rawTotalCount} raw -> ${nodes.length} kept (cap ${maxNodes}, root ${rootSelector || 'body'}, ${output.meta.visibleNodeCount} visible, ${hiddenCount} hidden, ${skippedFoldedSiblings} siblings folded in ${foldedGroups} group(s), ${skippedLeafNoise} leaf noise skipped, ${skippedWrappers} empty wrappers skipped, ${skippedHidden} hidden skipped)`
    );
    console.error(
      `Scripts: ${parsedScriptCount} parsed, ${failedScriptCount} failed (${scripts.length} inline, ${externalScripts.length} same-origin external, ${skippedExternalScriptCount} external skipped)`
    );
    console.error(
      `Edges: ${edges.length} (hierarchy: ${edgeCountsByType.hierarchy}, eventBinding: ${edgeCountsByType.eventBinding}, dataBinding: ${edgeCountsByType.dataBinding})`
    );
    if (stateObjects.length > 0) {
      console.error(`Shared state objects: ${stateObjects.join(', ')}`);
    }

    return { topology: output, outputPath, bundlePath, scanMode: 'playwright', fetchMs: navMs, walkMs, scanMs };
}

/**
 * Callable in-process scan API (uses shared Playwright browser pool).
 */
export async function runScan(target, opts = {}) {
  const outputPath = opts.outputPath || DEFAULT_OUTPUT;
  const maxNodes = opts.maxNodes ?? null;
  return scanDom(target, outputPath, maxNodes, opts);
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const cliArgs = process.argv.slice(2);
  let cliMaxNodes = null;
  let cliRootSelector = null;
  const positionalArgs = [];
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg.startsWith('--max-nodes=')) {
      const parsed = Number(arg.split('=')[1]);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max-nodes value: ${arg}`);
      }
      cliMaxNodes = parsed;
    } else if (arg.startsWith('--root=')) {
      cliRootSelector = arg.slice('--root='.length).trim() || null;
    } else if (arg === '--root' && i + 1 < cliArgs.length) {
      cliRootSelector = cliArgs[i + 1].trim() || null;
      i += 1;
    } else {
      positionalArgs.push(arg);
    }
  }

  runScan(positionalArgs[0], {
    outputPath: positionalArgs[1],
    maxNodes: cliMaxNodes,
    rootSelector: cliRootSelector
  })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closeBrowser();
    });
}
