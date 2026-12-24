import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const DEFAULT_CLUSTERS_PATH = 'output/clusters.json';
const DEFAULT_BUNDLE_PATH = 'output/source-bundle.json';

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
]);

const GENERIC_SKIP_SELECTORS = new Set(['*', ':root', 'html', 'body']);

export function parseClusterId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 ? raw : null;
  }
  const str = String(raw).trim();
  const match = str.match(/^c?(\d+)$/i);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

function getNodeTag(node) {
  const rawTag = node?.platformRaw?.tag;
  if (typeof rawTag === 'string' && rawTag.trim().length > 0) {
    return rawTag.trim().toLowerCase();
  }
  const roleMap = {
    button: 'button',
    link: 'a',
    input: 'input',
    heading: 'h2',
    image: 'img',
    list: 'ul',
    listItem: 'li',
    dialog: 'dialog',
    nav: 'nav',
    footer: 'footer',
    text: 'span',
    container: 'div'
  };
  return roleMap[node?.role] || 'div';
}

function getNodeAttributes(node) {
  const attrs = node?.platformRaw?.attributes;
  return attrs && typeof attrs === 'object' && !Array.isArray(attrs) ? attrs : {};
}

function getNodeIdAttr(node) {
  const attrs = getNodeAttributes(node);
  if (typeof attrs.id === 'string' && attrs.id.trim().length > 0) {
    return attrs.id.trim();
  }
  if (typeof node?.label === 'string' && node.label.startsWith('#')) {
    return node.label.slice(1).trim();
  }
  return '';
}

function renderHtmlSubtree(node, clusterNodeMap, depth = 0) {
  const indent = '  '.repeat(depth);
  const tag = getNodeTag(node);
  const attrs = getNodeAttributes(node);
  const attrStr = Object.entries(attrs)
    .map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${escapeAttr(v)}"`))
    .join('');

  if (VOID_TAGS.has(tag)) {
    return `${indent}<${tag}${attrStr}>`;
  }

  const children = (Array.isArray(node.childrenIds) ? node.childrenIds : [])
    .map((cid) => clusterNodeMap.get(cid))
    .filter(Boolean);

  const text = typeof node.text === 'string' ? node.text : '';
  if (children.length === 0) {
    return `${indent}<${tag}${attrStr}>${escapeHtml(text)}</${tag}>`;
  }

  const lines = [`${indent}<${tag}${attrStr}>`];
  if (text) {
    lines.push(`${indent}  ${escapeHtml(text)}`);
  }
  for (const child of children) {
    lines.push(renderHtmlSubtree(child, clusterNodeMap, depth + 1));
  }
  lines.push(`${indent}</${tag}>`);
  return lines.join('\n');
}

function buildStructureLayer(clusterNodes, clusterNodeMap) {
  const clusterIds = new Set(clusterNodes.map((n) => n.id));
  const roots = clusterNodes.filter((n) => !n.parentId || !clusterIds.has(n.parentId));
  const effectiveRoots = roots.length > 0 ? roots : clusterNodes.slice(0, 1);

  const html = effectiveRoots
    .map((root) => renderHtmlSubtree(root, clusterNodeMap, 0))
    .join('\n');

  const items = clusterNodes.map((node) => {
    const tag = getNodeTag(node);
    const attrs = getNodeAttributes(node);
    const hasPlatformRaw = Boolean(node.platformRaw && typeof node.platformRaw.tag === 'string');
    const attrStr = Object.entries(attrs)
      .map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${escapeAttr(v)}"`))
      .join('');
    const preview = VOID_TAGS.has(tag)
      ? `<${tag}${attrStr}>`
      : `<${tag}${attrStr}>${escapeHtml(node.text || '')}</${tag}>`;

    return {
      nodeId: node.id,
      role: node.role,
      label: node.label,
      path: node.path,
      tag,
      html: preview,
      confidence: hasPlatformRaw ? 'static' : 'inferred'
    };
  });

  return {
    rootIds: effectiveRoots.map((r) => r.id),
    nodeCount: clusterNodes.length,
    html,
    items
  };
}

/**
 * Strips comments and splits top-level CSS blocks (supporting nested @media / @supports / @layer).
 */
function parseCssRulesFromText(cssText) {
  const cleaned = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  const len = cleaned.length;

  while (i < len) {
    while (i < len && /\s/.test(cleaned[i])) i += 1;
    if (i >= len) break;

    const headerStart = i;
    while (i < len && cleaned[i] !== '{' && cleaned[i] !== ';') i += 1;
    if (i >= len) break;

    if (cleaned[i] === ';') {
      i += 1;
      continue;
    }

    const header = cleaned.slice(headerStart, i).trim();
    const blockStart = i;
    let depth = 0;
    while (i < len) {
      if (cleaned[i] === '{') depth += 1;
      else if (cleaned[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }

    const body = cleaned.slice(blockStart + 1, Math.max(blockStart + 1, i - 1)).trim();
    const fullText = `${header} { ${body} }`;

    if (header.startsWith('@')) {
      const lower = header.toLowerCase();
      if (lower.startsWith('@media') || lower.startsWith('@supports') || lower.startsWith('@layer')) {
        const inner = parseCssRulesFromText(body);
        for (const r of inner) {
          rules.push({
            selectorText: r.selectorText,
            cssText: `${header} { ${r.cssText} }`,
            atRule: header
          });
        }
      } else if (lower.startsWith('@keyframes')) {
        rules.push({ selectorText: null, cssText: fullText, atRule: header });
      }
    } else if (header) {
      rules.push({
        selectorText: header,
        cssText: fullText,
        atRule: null
      });
    }
  }

  return rules;
}

function splitSelectorList(selectorText) {
  const parts = [];
  let cur = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function matchSelectorAgainstCluster(selector, tagSet, idSet, tokenSet) {
  const trimmed = selector.trim();
  if (!trimmed || GENERIC_SKIP_SELECTORS.has(trimmed.toLowerCase())) return null;

  // Inspect the compound selectors; primarily match rightmost key compound
  const stripped = trimmed
    .replace(/::?[a-zA-Z0-9_-]+(\([^)]*\))?/g, '')
    .replace(/\[[^\]]*\]/g, '');
  const parts = stripped.split(/\s*[>+~]\s*|\s+/).filter(Boolean);
  if (parts.length === 0) return null;

  const keyPart = parts[parts.length - 1];
  const ids = [...keyPart.matchAll(/#([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
  const classes = [...keyPart.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
  const tagPart = keyPart
    .replace(/#[A-Za-z0-9_-]+/g, '')
    .replace(/\.[A-Za-z0-9_-]+/g, '')
    .trim()
    .toLowerCase();

  const matchedBy = [];
  for (const id of ids) {
    if (idSet.has(id)) matchedBy.push(`#${id}`);
    else return null;
  }
  for (const cls of classes) {
    if (tokenSet.has(cls)) matchedBy.push(`.${cls}`);
    else return null;
  }
  if (tagPart && tagPart !== '*') {
    if (tagSet.has(tagPart)) {
      if (matchedBy.length === 0) matchedBy.push(tagPart);
    } else {
      return null;
    }
  }

  if (matchedBy.length === 0) return null;

  // Pure tag-only selector matches are less specific than #id or .class token matches
  const hasStrongMatch = matchedBy.some((m) => m.startsWith('#') || m.startsWith('.'));
  return {
    matchedBy,
    confidence: hasStrongMatch ? 'static' : 'inferred'
  };
}

function buildStyleLayer(clusterNodes, styles) {
  const tagSet = new Set();
  const idSet = new Set();
  const tokenSet = new Set();

  for (const node of clusterNodes) {
    tagSet.add(getNodeTag(node));
    const idAttr = getNodeIdAttr(node);
    if (idAttr) idSet.add(idAttr);
    if (Array.isArray(node.signals?.tokens)) {
      for (const tok of node.signals.tokens) {
        if (typeof tok === 'string' && tok.trim()) tokenSet.add(tok.trim());
      }
    }
  }

  const seenCss = new Set();
  const items = [];

  for (const sheet of Array.isArray(styles) ? styles : []) {
    const rawRules =
      Array.isArray(sheet.rules) && sheet.rules.length > 0
        ? sheet.rules
        : parseCssRulesFromText(sheet.cssText || '');

    const expandedRules = [];
    for (const r of rawRules) {
      if (!r || !r.cssText) continue;
      if (r.selectorText) {
        expandedRules.push(r);
      } else if (/@(media|supports|layer)\b/i.test(r.cssText)) {
        expandedRules.push(...parseCssRulesFromText(r.cssText));
      }
    }

    for (const rule of expandedRules) {
      if (!rule.selectorText) continue;
      const selectors = splitSelectorList(rule.selectorText);
      const allMatches = new Set();
      let hasStatic = false;
      let matched = false;

      for (const sel of selectors) {
        const res = matchSelectorAgainstCluster(sel, tagSet, idSet, tokenSet);
        if (!res) continue;
        matched = true;
        if (res.confidence === 'static' && !rule.atRule) hasStatic = true;
        for (const m of res.matchedBy) allMatches.add(m);
      }

      if (!matched) continue;
      const normalizedKey = rule.cssText.replace(/\s+/g, ' ').trim();
      if (seenCss.has(normalizedKey)) continue;
      seenCss.add(normalizedKey);

      items.push({
        selector: rule.selectorText,
        cssText: rule.cssText,
        matchedBy: [...allMatches],
        origin: sheet.origin || 'inline',
        sourceLabel: sheet.label || 'stylesheet',
        confidence: hasStatic ? 'static' : 'inferred'
      });
    }
  }

  return {
    ruleCount: items.length,
    css: items.map((i) => i.cssText).join('\n\n'),
    items
  };
}

function parseScriptAst(code) {
  try {
    return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', ranges: true });
  } catch {
    return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', ranges: true });
  }
}

function extractSelectorString(callNode) {
  if (!callNode || callNode.type !== 'CallExpression') return null;
  if (callNode.callee.type !== 'MemberExpression' || callNode.callee.computed) return null;
  const method = callNode.callee.property.name;
  const arg = callNode.arguments[0];
  if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') return null;
  if (method === 'getElementById') return `#${arg.value}`;
  if (method === 'querySelector' || method === 'querySelectorAll') return arg.value;
  return null;
}

function selectorMatchesCluster(selector, idSet, tokenSet) {
  if (!selector || typeof selector !== 'string') return [];
  const matches = [];
  for (const m of selector.matchAll(/#([A-Za-z0-9_-]+)/g)) {
    if (idSet.has(m[1])) matches.push(`#${m[1]}`);
  }
  for (const m of selector.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
    if (tokenSet.has(m[1])) matches.push(`.${m[1]}`);
  }
  return matches;
}

function buildBehaviorAndData(clusterNodes, allEdges, scripts) {
  const clusterIds = new Set(clusterNodes.map((n) => n.id));
  const clusterNodeMap = new Map(clusterNodes.map((n) => [n.id, n]));
  const idSet = new Set();
  const tokenSet = new Set();
  const stateKeySet = new Set();

  for (const node of clusterNodes) {
    const idAttr = getNodeIdAttr(node);
    if (idAttr) idSet.add(idAttr);
    for (const tok of node.signals?.tokens || []) {
      if (typeof tok === 'string' && tok.trim()) tokenSet.add(tok.trim());
    }
    for (const sk of node.signals?.stateKeys || []) {
      if (typeof sk === 'string' && sk.trim()) stateKeySet.add(sk.trim());
    }
  }

  // Event & data edges touching this cluster
  const eventEdges = allEdges.filter(
    (e) => e.type === 'eventBinding' && (clusterIds.has(e.source) || clusterIds.has(e.target))
  );
  const dataEdges = allEdges.filter(
    (e) => e.type === 'dataBinding' && (clusterIds.has(e.source) || clusterIds.has(e.target))
  );

  // Extract JS event handlers & referenced state initializers via Acorn
  const behaviorItems = [];
  const seenBehaviorCode = new Set();
  const stateInitializers = new Map();
  const stateVarNames = new Set(stateKeySet);

  for (const script of Array.isArray(scripts) ? scripts : []) {
    const code = typeof script === 'string' ? script : script.code || '';
    const sourceLabel = typeof script === 'string' ? 'inline script' : script.label || 'script';
    if (!code.trim()) continue;

    let ast;
    try {
      ast = parseScriptAst(code);
    } catch {
      continue;
    }

    const domVars = new Map(); // varName -> { selector, matches }
    const fnDefs = new Map(); // fnName -> AST node

    for (const stmt of ast.body) {
      if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
        fnDefs.set(stmt.id.name, stmt);
        continue;
      }
      if (stmt.type !== 'VariableDeclaration') continue;
      for (const decl of stmt.declarations) {
        if (decl.id.type !== 'Identifier' || !decl.init) continue;
        const name = decl.id.name;

        const sel = extractSelectorString(decl.init);
        if (sel) {
          const matches = selectorMatchesCluster(sel, idSet, tokenSet);
          if (matches.length > 0) {
            domVars.set(name, { selector: sel, matches });
          }
          continue;
        }

        if (
          decl.init.type === 'FunctionExpression' ||
          decl.init.type === 'ArrowFunctionExpression'
        ) {
          fnDefs.set(name, stmt);
          continue;
        }

        if (stateVarNames.has(name)) {
          stateInitializers.set(name, {
            code: code.slice(decl.start, decl.end),
            sourceLabel
          });
        }
      }
    }

    const resolveBinding = (expr, localDomVars) => {
      if (!expr) return null;
      if (expr.type === 'Identifier') {
        return localDomVars.get(expr.name) || domVars.get(expr.name) || null;
      }
      const sel = extractSelectorString(expr);
      if (sel) {
        const matches = selectorMatchesCluster(sel, idSet, tokenSet);
        if (matches.length > 0) return { selector: sel, matches };
      }
      return null;
    };

    const usedFnNames = new Set();

    walk.ancestor(ast, {
      CallExpression(callNode, ancestors) {
        if (
          callNode.callee.type !== 'MemberExpression' ||
          callNode.callee.computed ||
          callNode.callee.property.name !== 'addEventListener'
        ) {
          return;
        }

        const eventArg = callNode.arguments[0];
        const handlerArg = callNode.arguments[1];
        if (!eventArg || eventArg.type !== 'Literal' || typeof eventArg.value !== 'string') return;
        if (!handlerArg) return;

        // Check enclosing .forEach callbacks for local DOM aliases
        const localDomVars = new Map();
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
              const target = resolveBinding(anc.callee.object, localDomVars);
              if (target) localDomVars.set(cb.params[0].name, target);
            }
          }
        }

        const target = resolveBinding(callNode.callee.object, localDomVars);
        const handlerSnippet = code.slice(callNode.start, callNode.end);

        // Also match if handler body references any cluster DOM variable or selector
        let bodyMatches = [];
        let handlerName = 'inline';
        if (handlerArg.type === 'Identifier') {
          handlerName = handlerArg.name;
          const fnNode = fnDefs.get(handlerName);
          if (fnNode) {
            const fnText = code.slice(fnNode.start, fnNode.end);
            for (const [vName, info] of domVars.entries()) {
              if (new RegExp(`\\b${vName}\\b`).test(fnText)) {
                bodyMatches.push(...info.matches);
              }
            }
          }
        } else {
          for (const [vName, info] of domVars.entries()) {
            if (new RegExp(`\\b${vName}\\b`).test(handlerSnippet)) {
              bodyMatches.push(...info.matches);
            }
          }
        }

        if (!target && bodyMatches.length === 0) return;

        const key = handlerSnippet.replace(/\s+/g, ' ').trim();
        if (seenBehaviorCode.has(key)) return;
        seenBehaviorCode.add(key);

        if (handlerArg.type === 'Identifier' && fnDefs.has(handlerArg.name)) {
          usedFnNames.add(handlerArg.name);
        }

        // Collect directly called helper functions inside handler snippet
        for (const fnName of fnDefs.keys()) {
          if (new RegExp(`\\b${fnName}\\s*\\(`).test(handlerSnippet)) {
            usedFnNames.add(fnName);
          }
        }

        behaviorItems.push({
          eventType: eventArg.value,
          handlerName,
          matchedBy: [...new Set([...(target?.matches || []), ...bodyMatches])],
          sourceLabel,
          code: handlerSnippet,
          confidence: target ? 'static' : 'inferred'
        });
      }
    });

    // Include referenced named helper functions for complete vertical slice
    const queue = [...usedFnNames];
    const visitedFns = new Set();
    while (queue.length > 0) {
      const fnName = queue.shift();
      if (visitedFns.has(fnName)) continue;
      visitedFns.add(fnName);
      const fnNode = fnDefs.get(fnName);
      if (!fnNode) continue;
      const fnCode = code.slice(fnNode.start, fnNode.end);
      const key = fnCode.replace(/\s+/g, ' ').trim();
      if (!seenBehaviorCode.has(key)) {
        seenBehaviorCode.add(key);
        behaviorItems.push({
          eventType: null,
          handlerName: fnName,
          matchedBy: [fnName],
          sourceLabel,
          code: fnCode,
          confidence: 'inferred'
        });
      }
      for (const otherName of fnDefs.keys()) {
        if (!visitedFns.has(otherName) && new RegExp(`\\b${otherName}\\s*\\(`).test(fnCode)) {
          queue.push(otherName);
        }
      }
    }
  }

  // Fallback entries from eventBinding edges if no JS AST handler matched directly
  if (behaviorItems.length === 0 && eventEdges.length > 0) {
    for (const edge of eventEdges) {
      behaviorItems.push({
        eventType: null,
        handlerName: null,
        matchedBy: [edge.source, edge.target],
        sourceLabel: 'topology-edge',
        code: '',
        evidence: edge.evidence || [],
        confidence: edge.confidence === 'inferred' ? 'inferred' : 'static'
      });
    }
  }

  // Data layer: referenced stateKeys + dataBinding edges
  const dataBuckets = new Map();
  const ensureDataBucket = (stateKey) => {
    if (!dataBuckets.has(stateKey)) {
      dataBuckets.set(stateKey, {
        stateKey,
        nodeIds: new Set(),
        evidence: new Set(),
        confidence: 'static'
      });
    }
    return dataBuckets.get(stateKey);
  };

  for (const node of clusterNodes) {
    for (const sk of node.signals?.stateKeys || []) {
      ensureDataBucket(sk).nodeIds.add(node.id);
    }
  }

  for (const edge of dataEdges) {
    const evList = Array.isArray(edge.evidence) ? edge.evidence : [];
    let matchedAnyKey = false;
    for (const ev of evList) {
      const m = String(ev).match(/Shared state '([^']+)'/);
      if (m) {
        const bucket = ensureDataBucket(m[1]);
        if (clusterNodeMap.has(edge.source)) bucket.nodeIds.add(edge.source);
        if (clusterNodeMap.has(edge.target)) bucket.nodeIds.add(edge.target);
        bucket.evidence.add(ev);
        if (edge.confidence === 'inferred') bucket.confidence = 'inferred';
        matchedAnyKey = true;
      }
    }
    if (!matchedAnyKey) {
      const fallbackKey = [...stateKeySet][0] || `edge:${edge.id}`;
      const bucket = ensureDataBucket(fallbackKey);
      if (clusterNodeMap.has(edge.source)) bucket.nodeIds.add(edge.source);
      if (clusterNodeMap.has(edge.target)) bucket.nodeIds.add(edge.target);
      for (const ev of evList) bucket.evidence.add(ev);
      bucket.confidence = 'inferred';
    }
  }

  const dataItems = [...dataBuckets.values()].map((bucket) => {
    const init = stateInitializers.get(bucket.stateKey) || null;
    return {
      stateKey: bucket.stateKey,
      nodeIds: [...bucket.nodeIds],
      initializer: init ? init.code : null,
      sourceLabel: init ? init.sourceLabel : null,
      evidence: [...bucket.evidence],
      confidence: bucket.confidence === 'inferred' ? 'inferred' : 'static'
    };
  });

  return {
    behavior: {
      handlerCount: behaviorItems.length,
      eventBindingEdgeCount: eventEdges.length,
      js: behaviorItems.map((i) => i.code).filter(Boolean).join('\n\n'),
      items: behaviorItems
    },
    data: {
      stateKeyCount: dataItems.length,
      dataBindingEdgeCount: dataEdges.length,
      stateKeys: dataItems.map((d) => d.stateKey),
      items: dataItems
    }
  };
}

function buildShadowLinks(clusterId, clusterIds, allEdges, nodeMap) {
  const shadowLinks = [];
  const seen = new Set();

  for (const edge of allEdges) {
    if (edge.type !== 'eventBinding' && edge.type !== 'dataBinding') continue;
    const srcIn = clusterIds.has(edge.source);
    const dstIn = clusterIds.has(edge.target);
    if (srcIn === dstIn) continue; // both inside or both outside

    const direction = srcIn ? 'outgoing' : 'incoming';
    const localNode = nodeMap.get(srcIn ? edge.source : edge.target);
    const externalNode = nodeMap.get(srcIn ? edge.target : edge.source);
    if (!localNode || !externalNode) continue;

    const dedupeKey = `${edge.type}|${localNode.id}|${externalNode.id}|${direction}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    shadowLinks.push({
      edgeId: edge.id,
      type: edge.type,
      direction,
      localNodeId: localNode.id,
      localLabel: localNode.label,
      externalNodeId: externalNode.id,
      externalLabel: externalNode.label,
      externalRole: externalNode.role,
      externalClusterId: Number.isInteger(externalNode.clusterId) ? externalNode.clusterId : -1,
      weight: edge.weight,
      confidence: edge.confidence === 'inferred' ? 'inferred' : 'static',
      evidence: Array.isArray(edge.evidence) ? edge.evidence : []
    });
  }

  return shadowLinks;
}

export async function verticalSplit({
  clusterId,
  clustersPath = DEFAULT_CLUSTERS_PATH,
  bundlePath = DEFAULT_BUNDLE_PATH
} = {}) {
  const numericId = parseClusterId(clusterId);
  if (numericId === null) {
    throw new Error(`Invalid clusterId "${clusterId}". Expected e.g. 2 or C2.`);
  }

  const absClusters = path.resolve(process.cwd(), clustersPath);
  const absBundle = path.resolve(process.cwd(), bundlePath);

  const clustersData = JSON.parse(await readFile(absClusters, 'utf8'));
  const cluster = (clustersData.clusters || []).find((c) => Number(c.id) === numericId);
  if (!cluster) {
    const err = new Error(`Cluster ${numericId} not found in ${clustersPath}`);
    err.code = 'CLUSTER_NOT_FOUND';
    throw err;
  }

  let sourceBundle = { styles: [], scripts: [] };
  let bundleFound = true;
  try {
    sourceBundle = JSON.parse(await readFile(absBundle, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      bundleFound = false;
    } else {
      throw err;
    }
  }

  const allNodes = Array.isArray(clustersData.nodes) ? clustersData.nodes : [];
  const allEdges = Array.isArray(clustersData.edges) ? clustersData.edges : [];
  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));

  const clusterNodes = allNodes.filter((n) => Number(n.clusterId) === numericId);
  const clusterNodeMap = new Map(clusterNodes.map((n) => [n.id, n]));
  const clusterIds = new Set(clusterNodes.map((n) => n.id));

  const structure = buildStructureLayer(clusterNodes, clusterNodeMap);
  const style = buildStyleLayer(clusterNodes, sourceBundle.styles);
  const { behavior, data } = buildBehaviorAndData(clusterNodes, allEdges, sourceBundle.scripts);
  const shadowLinks = buildShadowLinks(numericId, clusterIds, allEdges, nodeMap);

  return {
    meta: {
      schemaVersion: '2.0',
      clusterId: numericId,
      clusterTag: `C${numericId}`,
      clusterName: cluster.name,
      source: clustersData.meta?.source || null,
      bundleFound,
      extractedAt: new Date().toISOString()
    },
    cluster,
    layers: {
      structure,
      style,
      behavior,
      data
    },
    structure,
    style,
    behavior,
    data,
    shadowLinks
  };
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const clusterArg = process.argv[2];
  if (!clusterArg) {
    console.error('Usage: node src/extractor/verticalSplit.js <clusterId> (e.g. C2 or 2)');
    process.exit(1);
  }
  verticalSplit({
    clusterId: clusterArg,
    clustersPath: process.argv[3] || DEFAULT_CLUSTERS_PATH,
    bundlePath: process.argv[4] || DEFAULT_BUNDLE_PATH
  })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(err.message || err);
      process.exit(1);
    });
}
