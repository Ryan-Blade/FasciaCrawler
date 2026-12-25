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
const FORM_CONTROL_TAGS = new Set(['button', 'input', 'select', 'textarea']);
const VAR_REF_RE = /var\(\s*(--[A-Za-z0-9_-]+)/g;
const CUSTOM_PROP_DECL_RE = /(--[A-Za-z0-9_-]+)\s*:\s*([^;]+)/g;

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

function promoteEnclosingForms(clusterNodes, allNodeMap) {
  const includedIds = new Set(clusterNodes.map((n) => n.id));
  for (const node of clusterNodes) {
    if (!FORM_CONTROL_TAGS.has(getNodeTag(node))) continue;
    const chain = [];
    let cursor = node.parentId ? allNodeMap.get(node.parentId) : null;
    while (cursor) {
      chain.push(cursor);
      if (getNodeTag(cursor) === 'form') {
        if (!includedIds.has(cursor.id)) {
          for (const anc of chain) includedIds.add(anc.id);
        }
        break;
      }
      cursor = cursor.parentId ? allNodeMap.get(cursor.parentId) : null;
    }
  }
  return includedIds;
}

function buildStructureLayer(clusterNodes, clusterNodeMap, allNodeMap = clusterNodeMap) {
  const includedIds = promoteEnclosingForms(clusterNodes, allNodeMap);
  const includedNodeMap = new Map();
  const includedNodes = [];
  for (const id of includedIds) {
    const node = allNodeMap.get(id);
    if (node) {
      includedNodeMap.set(id, node);
      includedNodes.push(node);
    }
  }

  const roots = includedNodes.filter((n) => !n.parentId || !includedIds.has(n.parentId));
  const effectiveRoots = roots.length > 0 ? roots : includedNodes.slice(0, 1);

  const html = effectiveRoots
    .map((root) => renderHtmlSubtree(root, includedNodeMap, 0))
    .join('\n');

  const items = includedNodes.map((node) => {
    const tag = getNodeTag(node);
    const attrs = getNodeAttributes(node);
    const hasPlatformRaw = Boolean(node.platformRaw && typeof node.platformRaw.tag === 'string');
    const isPromotedFormWrapper = !clusterNodeMap.has(node.id);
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
      confidence: hasPlatformRaw && !isPromotedFormWrapper ? 'static' : 'inferred'
    };
  });

  return {
    rootIds: effectiveRoots.map((r) => r.id),
    nodeCount: includedNodes.length,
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

function collectDynamicClassesFromJs(js) {
  const classes = new Set();
  if (!js || !js.trim()) return classes;

  const addRaw = (raw) => {
    if (typeof raw !== 'string') return;
    for (const cls of raw.split(/\s+/)) {
      const cleaned = cls.trim();
      if (cleaned && /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(cleaned)) {
        classes.add(cleaned);
      }
    }
  };

  let ast;
  try {
    ast = parseScriptAst(js);
  } catch {
    return classes;
  }

  walk.simple(ast, {
    AssignmentExpression(node) {
      if (
        node.left.type === 'MemberExpression' &&
        !node.left.computed &&
        node.left.property.name === 'className'
      ) {
        if (node.right.type === 'Literal' && typeof node.right.value === 'string') {
          addRaw(node.right.value);
        } else if (node.right.type === 'TemplateLiteral') {
          for (const q of node.right.quasis) addRaw(q.value.cooked);
        }
      }
    },
    CallExpression(node) {
      if (node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      const prop = node.callee.property.name;
      if (
        ['add', 'remove', 'toggle', 'replace'].includes(prop) &&
        node.callee.object.type === 'MemberExpression' &&
        !node.callee.object.computed &&
        node.callee.object.property.name === 'classList'
      ) {
        for (const arg of node.arguments) {
          if (arg.type === 'Literal' && typeof arg.value === 'string') {
            addRaw(arg.value);
          }
        }
      }
    }
  });

  return classes;
}

function buildStyleLayer(clusterNodes, styles, dynamicClasses = new Set()) {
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
  const matchTokenSet = new Set([...tokenSet, ...dynamicClasses]);

  const seenCss = new Set();
  const items = [];
  const customPropDefs = new Map();
  const referencedVars = new Set();

  const collectCustomProps = (text) => {
    if (!text) return;
    let m;
    CUSTOM_PROP_DECL_RE.lastIndex = 0;
    while ((m = CUSTOM_PROP_DECL_RE.exec(text)) !== null) {
      const prop = m[1].trim();
      const val = m[2].trim();
      if (!customPropDefs.has(prop)) customPropDefs.set(prop, val);
    }
  };

  const collectVarRefs = (text) => {
    if (!text) return;
    let m;
    VAR_REF_RE.lastIndex = 0;
    while ((m = VAR_REF_RE.exec(text)) !== null) {
      referencedVars.add(m[1]);
    }
  };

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
      if (/^\s*:root\s*$/.test(rule.selectorText)) {
        collectCustomProps(rule.cssText);
        continue;
      }

      const selectors = splitSelectorList(rule.selectorText);
      const allMatches = new Set();
      let hasStatic = false;
      let matched = false;

      for (const sel of selectors) {
        const res = matchSelectorAgainstCluster(sel, tagSet, idSet, matchTokenSet);
        if (!res) continue;
        matched = true;
        if (res.confidence === 'static' && !rule.atRule) hasStatic = true;
        for (const m of res.matchedBy) allMatches.add(m);
      }

      if (!matched) continue;
      const normalizedKey = rule.cssText.replace(/\s+/g, ' ').trim();
      if (seenCss.has(normalizedKey)) continue;
      seenCss.add(normalizedKey);
      collectVarRefs(rule.cssText);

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

  // Prepend :root with transitively referenced custom properties so sandbox cards style cleanly
  const resolvedVars = [];
  const varQueue = [...referencedVars];
  const varSeen = new Set();
  while (varQueue.length > 0) {
    const prop = varQueue.shift();
    if (varSeen.has(prop)) continue;
    varSeen.add(prop);
    if (!customPropDefs.has(prop)) continue;
    const val = customPropDefs.get(prop);
    resolvedVars.push(`  ${prop}: ${val};`);
    let m;
    VAR_REF_RE.lastIndex = 0;
    while ((m = VAR_REF_RE.exec(val)) !== null) {
      if (!varSeen.has(m[1])) varQueue.push(m[1]);
    }
  }

  if (resolvedVars.length > 0) {
    items.unshift({
      selector: ':root',
      cssText: `:root {\n${resolvedVars.join('\n')}\n}`,
      matchedBy: [':root'],
      origin: 'inline',
      sourceLabel: 'custom-properties',
      confidence: 'static'
    });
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

function extractDomLookupInfo(callNode) {
  if (!callNode || callNode.type !== 'CallExpression') return null;
  if (callNode.callee.type !== 'MemberExpression' || callNode.callee.computed) return null;
  const method = callNode.callee.property.name;
  const arg = callNode.arguments[0];
  if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') return null;
  if (method === 'getElementById') {
    return { method, selector: `#${arg.value}`, isSingle: true };
  }
  if (method === 'querySelector') {
    return { method, selector: arg.value, isSingle: true };
  }
  if (method === 'querySelectorAll') {
    return { method, selector: arg.value, isSingle: false };
  }
  return null;
}

function collectPatternNames(pattern, out) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') {
    out.add(pattern.name);
  } else if (pattern.type === 'AssignmentPattern') {
    collectPatternNames(pattern.left, out);
  } else if (pattern.type === 'RestElement') {
    collectPatternNames(pattern.argument, out);
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) collectPatternNames(el, out);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
      else collectPatternNames(prop.value, out);
    }
  }
}

function collectHoistedVars(node, out) {
  if (!node || typeof node !== 'object') return;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    return;
  }
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of node.declarations) collectPatternNames(decl.id, out);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'loc' || k === 'range') continue;
    if (Array.isArray(v)) {
      for (const item of v) collectHoistedVars(item, out);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') {
      collectHoistedVars(v, out);
    }
  }
}

/**
 * Scope-aware free-identifier collector using acorn-walk.
 * Returns every identifier referenced inside `stmt` that is not bound locally within `stmt`
 * (or, for top-level declarations, excluding its own declared name unless self-referenced).
 */
function collectFreeIdentifiers(rootNode) {
  const freeRefs = new Set();

  const isBound = (name, scopes) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      if (scopes[i].has(name)) return true;
    }
    return false;
  };

  const addRef = (name, scopes) => {
    if (name && !isBound(name, scopes)) {
      freeRefs.add(name);
    }
  };

  const visitFn = (node, scopes, c) => {
    const fnScope = new Set();
    if (node.type === 'FunctionExpression' && node.id?.name) {
      fnScope.add(node.id.name);
    }
    for (const param of node.params || []) {
      collectPatternNames(param, fnScope);
    }
    if (node.body && node.body.type === 'BlockStatement') {
      collectHoistedVars(node.body, fnScope);
      for (const inner of node.body.body) {
        if (inner.type === 'FunctionDeclaration' && inner.id?.name) {
          fnScope.add(inner.id.name);
        }
      }
    }
    const nextScopes = [...scopes, fnScope];
    for (const param of node.params || []) {
      visitDefaultExprs(param, nextScopes, c);
    }
    if (node.body) c(node.body, nextScopes);
  };

  const visitDefaultExprs = (pattern, scopes, c) => {
    if (!pattern) return;
    if (pattern.type === 'AssignmentPattern') {
      visitDefaultExprs(pattern.left, scopes, c);
      c(pattern.right, scopes);
    } else if (pattern.type === 'RestElement') {
      visitDefaultExprs(pattern.argument, scopes, c);
    } else if (pattern.type === 'ArrayPattern') {
      for (const el of pattern.elements) visitDefaultExprs(el, scopes, c);
    } else if (pattern.type === 'ObjectPattern') {
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          visitDefaultExprs(prop.argument, scopes, c);
        } else {
          if (prop.computed) c(prop.key, scopes);
          visitDefaultExprs(prop.value, scopes, c);
        }
      }
    }
  };

  const visitors = {
    Identifier(node, scopes) {
      addRef(node.name, scopes);
    },
    MemberExpression(node, scopes, c) {
      c(node.object, scopes);
      if (node.computed) c(node.property, scopes);
    },
    Property(node, scopes, c) {
      if (node.computed) c(node.key, scopes);
      c(node.value, scopes);
    },
    VariableDeclaration(node, scopes, c) {
      for (const decl of node.declarations) {
        visitDefaultExprs(decl.id, scopes, c);
        if (decl.init) c(decl.init, scopes);
      }
    },
    FunctionDeclaration(node, scopes, c) {
      visitFn(node, scopes, c);
    },
    FunctionExpression(node, scopes, c) {
      visitFn(node, scopes, c);
    },
    ArrowFunctionExpression(node, scopes, c) {
      visitFn(node, scopes, c);
    },
    ClassDeclaration(node, scopes, c) {
      if (node.superClass) c(node.superClass, scopes);
      c(node.body, scopes);
    },
    ClassExpression(node, scopes, c) {
      if (node.superClass) c(node.superClass, scopes);
      const clsScope = node.id?.name ? new Set([node.id.name]) : new Set();
      const nextScopes = [...scopes, clsScope];
      c(node.body, nextScopes);
    },
    MethodDefinition(node, scopes, c) {
      if (node.computed) c(node.key, scopes);
      c(node.value, scopes);
    },
    BlockStatement(node, scopes, c) {
      const blockScope = new Set();
      for (const stmt of node.body || []) {
        if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
          for (const decl of stmt.declarations) collectPatternNames(decl.id, blockScope);
        } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
          blockScope.add(stmt.id.name);
        } else if (stmt.type === 'ClassDeclaration' && stmt.id?.name) {
          blockScope.add(stmt.id.name);
        }
      }
      const nextScopes = blockScope.size > 0 ? [...scopes, blockScope] : scopes;
      for (const stmt of node.body || []) c(stmt, nextScopes);
    },
    ForStatement(node, scopes, c) {
      const loopScope = new Set();
      if (node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var') {
        for (const decl of node.init.declarations) collectPatternNames(decl.id, loopScope);
      }
      const nextScopes = loopScope.size > 0 ? [...scopes, loopScope] : scopes;
      if (node.init) c(node.init, nextScopes);
      if (node.test) c(node.test, nextScopes);
      if (node.update) c(node.update, nextScopes);
      c(node.body, nextScopes);
    },
    ForInStatement(node, scopes, c) {
      const loopScope = new Set();
      if (node.left?.type === 'VariableDeclaration' && node.left.kind !== 'var') {
        for (const decl of node.left.declarations) collectPatternNames(decl.id, loopScope);
      }
      const nextScopes = loopScope.size > 0 ? [...scopes, loopScope] : scopes;
      c(node.left, nextScopes);
      c(node.right, nextScopes);
      c(node.body, nextScopes);
    },
    ForOfStatement(node, scopes, c) {
      const loopScope = new Set();
      if (node.left?.type === 'VariableDeclaration' && node.left.kind !== 'var') {
        for (const decl of node.left.declarations) collectPatternNames(decl.id, loopScope);
      }
      const nextScopes = loopScope.size > 0 ? [...scopes, loopScope] : scopes;
      c(node.left, nextScopes);
      c(node.right, nextScopes);
      c(node.body, nextScopes);
    },
    CatchClause(node, scopes, c) {
      const catchScope = new Set();
      if (node.param) collectPatternNames(node.param, catchScope);
      const nextScopes = catchScope.size > 0 ? [...scopes, catchScope] : scopes;
      if (node.param) visitDefaultExprs(node.param, nextScopes, c);
      c(node.body, nextScopes);
    },
    LabeledStatement(node, scopes, c) {
      c(node.body, scopes);
    },
    BreakStatement() {},
    ContinueStatement() {},
    UpdateExpression(node, scopes, c) {
      c(node.argument, scopes);
    },
    AssignmentExpression(node, scopes, c) {
      c(node.left, scopes);
      c(node.right, scopes);
    }
  };

  walk.recursive(rootNode, [], visitors);
  return freeRefs;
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

/**
 * Adds minimal null guards for:
 *  - cross-cluster single-element DOM bindings referenced in statements
 *  - `.closest(...)` variables immediately dereferenced inside callbacks
 */
function guardDomReferencesInStatement(stmt, code, singleDomVars, crossClusterDomVars, isListenerStmt, isDocumentListener) {
  const baseOffset = stmt.start;
  let slice = code.slice(stmt.start, stmt.end);
  const replacements = [];

  const referencesCrossVar = (node) => {
    let hit = null;
    walk.simple(node, {
      MemberExpression(me) {
        if (!hit && me.object.type === 'Identifier' && crossClusterDomVars.has(me.object.name)) {
          hit = me.object.name;
        }
      }
    });
    return hit;
  };

  // Guard member writes/calls inside nested block statements for cross-cluster nullable DOM refs
  // and guard `const x = el.closest(...)` with `if (!x) return;`
  walk.ancestor(stmt, {
    BlockStatement(blockNode, ancestors) {
      // Skip guarding top-level statements that we handle explicitly below
      void ancestors;
      const body = blockNode.body || [];
      for (const inner of body) {
        if (inner.type === 'VariableDeclaration' && inner.declarations.length === 1) {
          const decl = inner.declarations[0];
          if (
            decl.id.type === 'Identifier' &&
            decl.init?.type === 'CallExpression' &&
            decl.init.callee.type === 'MemberExpression' &&
            !decl.init.callee.computed &&
            decl.init.callee.property.name === 'closest'
          ) {
            replacements.push({
              start: inner.end - baseOffset,
              end: inner.end - baseOffset,
              text: ` if (!${decl.id.name}) return;`,
              kind: 'insert'
            });
          }
          continue;
        }
        if (inner.type === 'ExpressionStatement') {
          const crossVar = referencesCrossVar(inner.expression);
          if (crossVar) {
            const innerSrc = code.slice(inner.start, inner.end);
            replacements.push({
              start: inner.start - baseOffset,
              end: inner.end - baseOffset,
              text: `if (${crossVar}) { ${innerSrc} }`,
              kind: 'replace'
            });
          }
        }
      }
    }
  });

  // Sort replacements safely (innermost first, skip any overlapping ranges)
  replacements.sort((a, b) => b.start - a.start || b.end - a.end);
  const applied = [];
  for (const rep of replacements) {
    const overlaps = applied.some(
      (prev) => rep.start < prev.end && rep.end > prev.start
    );
    if (overlaps) continue;
    slice = slice.slice(0, rep.start) + rep.text + slice.slice(rep.end);
    applied.push(rep);
  }

  // Guard top-level direct `.addEventListener(...)` / member call on single-element DOM binding
  if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'CallExpression') {
    const expr = stmt.expression;
    if (
      expr.callee.type === 'MemberExpression' &&
      !expr.callee.computed &&
      expr.callee.object.type === 'Identifier'
    ) {
      const objName = expr.callee.object.name;
      const shouldGuard =
        (!isDocumentListener && isListenerStmt && singleDomVars.has(objName)) ||
        crossClusterDomVars.has(objName);
      if (shouldGuard) {
        const indented = slice
          .split('\n')
          .map((line) => (line ? `  ${line}` : ''))
          .join('\n');
        slice = `if (${objName}) {\n${indented}\n}`;
      }
    }
  } else if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'AssignmentExpression') {
    const left = stmt.expression.left;
    if (
      left.type === 'MemberExpression' &&
      left.object.type === 'Identifier' &&
      crossClusterDomVars.has(left.object.name)
    ) {
      slice = `if (${left.object.name}) { ${slice} }`;
    }
  }

  return slice;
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

  const eventEdges = allEdges.filter(
    (e) => e.type === 'eventBinding' && (clusterIds.has(e.source) || clusterIds.has(e.target))
  );
  const dataEdges = allEdges.filter(
    (e) => e.type === 'dataBinding' && (clusterIds.has(e.source) || clusterIds.has(e.target))
  );

  const behaviorItems = [];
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

    const body = ast.body || [];
    if (body.length === 0) continue;

    const metaList = body.map((stmt, idx) => {
      const definedVars = new Set();
      let isDeclarationStmt = false;
      let isDomBinding = false;
      let isSingleDomBinding = false;
      let isFunctionDef = false;
      let isListenerStmt = false;
      let isDocumentListener = false;
      let touchesClusterSelector = false;
      const matches = new Set();

      if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
        definedVars.add(stmt.id.name);
        isDeclarationStmt = true;
        isFunctionDef = true;
      } else if (stmt.type === 'ClassDeclaration' && stmt.id?.name) {
        definedVars.add(stmt.id.name);
        isDeclarationStmt = true;
      } else if (stmt.type === 'VariableDeclaration') {
        isDeclarationStmt = true;
        for (const decl of stmt.declarations) {
          collectPatternNames(decl.id, definedVars);
          if (decl.id.type === 'Identifier' && decl.init) {
            const lookup = extractDomLookupInfo(decl.init);
            if (lookup) {
              isDomBinding = true;
              if (lookup.isSingle) isSingleDomBinding = true;
              const hit = selectorMatchesCluster(lookup.selector, idSet, tokenSet);
              if (hit.length > 0) {
                touchesClusterSelector = true;
                for (const h of hit) matches.add(h);
              }
            } else if (
              decl.init.type === 'FunctionExpression' ||
              decl.init.type === 'ArrowFunctionExpression'
            ) {
              isFunctionDef = true;
            } else if (stateVarNames.has(decl.id.name)) {
              stateInitializers.set(decl.id.name, {
                code: code.slice(decl.start, decl.end),
                sourceLabel
              });
            }
          }
        }
      }

      const freeRefs = collectFreeIdentifiers(stmt);
      for (const name of definedVars) freeRefs.delete(name);

      walk.simple(stmt, {
        CallExpression(node) {
          const lookup = extractDomLookupInfo(node);
          if (lookup) {
            const hit = selectorMatchesCluster(lookup.selector, idSet, tokenSet);
            if (hit.length > 0) {
              touchesClusterSelector = true;
              for (const h of hit) matches.add(h);
            }
          }
          if (
            node.callee.type === 'MemberExpression' &&
            !node.callee.computed &&
            node.callee.property.name === 'addEventListener'
          ) {
            isListenerStmt = true;
            if (
              node.callee.object.type === 'Identifier' &&
              (node.callee.object.name === 'document' || node.callee.object.name === 'window')
            ) {
              isDocumentListener = true;
            }
          }
        }
      });

      return {
        idx,
        stmt,
        definedVars,
        freeRefs,
        isDeclarationStmt,
        isDomBinding,
        isSingleDomBinding,
        isFunctionDef,
        isListenerStmt,
        isDocumentListener,
        touchesClusterSelector,
        matches: [...matches]
      };
    });

    const defIndex = new Map();
    for (const m of metaList) {
      for (const v of m.definedVars) defIndex.set(v, m.idx);
    }

    // Seed selection with cluster DOM bindings and listeners directly targeting the cluster
    const selected = new Set();
    const directMatched = new Set();
    const clusterDomVars = new Set();
    const singleDomVars = new Set();
    const crossClusterDomVars = new Set();

    for (const m of metaList) {
      if (m.isSingleDomBinding) {
        for (const v of m.definedVars) singleDomVars.add(v);
      }
      if (m.isDomBinding && m.touchesClusterSelector) {
        selected.add(m.idx);
        directMatched.add(m.idx);
        for (const v of m.definedVars) clusterDomVars.add(v);
      }
    }

    for (const m of metaList) {
      if (!m.isListenerStmt) continue;
      if (m.touchesClusterSelector) {
        selected.add(m.idx);
        directMatched.add(m.idx);
        continue;
      }
      for (const v of m.freeRefs) {
        if (clusterDomVars.has(v)) {
          selected.add(m.idx);
          directMatched.add(m.idx);
          break;
        }
      }
    }

    // Fixed-point transitive closure: pull in all referenced top-level VariableDeclaration,
    // FunctionDeclaration, and ClassDeclaration nodes (plus document listeners touching kept state/fns)
    let changed = true;
    while (changed) {
      changed = false;
      const neededVars = new Set();
      for (const idx of selected) {
        for (const v of metaList[idx].freeRefs) {
          neededVars.add(v);
        }
      }

      for (const v of neededVars) {
        if (!defIndex.has(v)) continue;
        const targetIdx = defIndex.get(v);
        if (selected.has(targetIdx)) continue;
        const target = metaList[targetIdx];
        if (target.isDeclarationStmt) {
          selected.add(targetIdx);
          changed = true;
        }
      }

      for (const m of metaList) {
        if (selected.has(m.idx) || !m.isDocumentListener) continue;
        for (const v of m.freeRefs) {
          const defIdx = defIndex.get(v);
          if (defIdx !== undefined && selected.has(defIdx)) {
            selected.add(m.idx);
            changed = true;
            break;
          }
        }
      }
    }

    if (selected.size === 0) continue;

    for (const idx of selected) {
      const m = metaList[idx];
      if (m.isSingleDomBinding && !m.touchesClusterSelector) {
        for (const v of m.definedVars) crossClusterDomVars.add(v);
      }
    }

    // Emit strictly in original source order so every declaration precedes its use
    const ordered = [...selected].sort((a, b) => a - b);
    for (const idx of ordered) {
      const m = metaList[idx];
      const guardedCode = guardDomReferencesInStatement(
        m.stmt,
        code,
        singleDomVars,
        crossClusterDomVars,
        m.isListenerStmt,
        m.isDocumentListener
      );
      const isStatic = directMatched.has(idx);
      const firstDef = [...m.definedVars][0] || null;
      const eventMatch = m.isListenerStmt
        ? guardedCode.match(/addEventListener\(\s*['"]([^'"]+)['"]/)
        : null;

      behaviorItems.push({
        eventType: eventMatch ? eventMatch[1] : null,
        handlerName: firstDef || (m.isListenerStmt ? 'listener' : 'statement'),
        matchedBy: m.matches.length > 0 ? m.matches : [...m.definedVars],
        sourceLabel,
        code: guardedCode,
        confidence: isStatic ? 'static' : 'inferred'
      });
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

function buildDesktopLayers(clusterNodes, clusterNodeMap, allEdges, nodeMap) {
  const clusterIds = new Set(clusterNodes.map((n) => n.id));
  const roots = clusterNodes.filter((n) => !n.parentId || !clusterNodeMap.has(n.parentId));
  const orderedRoots = roots.length > 0 ? roots : clusterNodes.slice(0, 1);

  // 1. Structure: Control Tree
  const treeLines = [];
  const structureItems = [];
  const visited = new Set();

  const walkTree = (node, depth) => {
    if (!node || visited.has(node.id)) return;
    visited.add(node.id);
    const pad = '  '.repeat(depth);
    const raw = node.platformRaw || {};
    const aid = raw.automationId ? ` #${raw.automationId}` : '';
    const cType = raw.controlType || node.role;
    const b = node.bounds || { x: 0, y: 0, w: 0, h: 0 };
    const line = `${pad}[${cType}${aid}] ${node.label} (${b.w}×${b.h} @ ${b.x},${b.y})`;
    treeLines.push(line);
    structureItems.push({
      nodeId: node.id,
      role: node.role,
      controlType: cType,
      automationId: raw.automationId || '',
      className: raw.className || '',
      frameworkId: raw.frameworkId || '',
      label: node.label,
      text: node.text || '',
      bounds: b,
      isVisible: Boolean(node.isVisible),
      isEnabled: raw.isEnabled !== false,
      isOffscreen: Boolean(raw.isOffscreen),
      patterns: Array.isArray(raw.patterns) ? raw.patterns : [],
      confidence: 'static'
    });
    const children = (node.childrenIds || [])
      .map((cid) => clusterNodeMap.get(cid))
      .filter(Boolean);
    for (const child of children) walkTree(child, depth + 1);
  };

  for (const root of orderedRoots) walkTree(root, 0);
  for (const n of clusterNodes) {
    if (!visited.has(n.id)) walkTree(n, 0);
  }

  // 2. Style: Layout & Properties
  const propBlocks = [];
  const styleItems = [];
  for (const node of clusterNodes) {
    const raw = node.platformRaw || {};
    const b = node.bounds || { x: 0, y: 0, w: 0, h: 0 };
    const tokens = Array.isArray(node.signals?.tokens) ? node.signals.tokens : [];
    const block = [
      `${node.label} (${raw.controlType || node.role}) {`,
      `  framework: ${raw.frameworkId || 'unknown'};`,
      `  className: ${raw.className || '(none)'};`,
      `  bounds: ${b.x}, ${b.y}, ${b.w} × ${b.h};`,
      `  enabled: ${raw.isEnabled !== false}; offscreen: ${Boolean(raw.isOffscreen)};`,
      `  tokens: [${tokens.join(', ')}];`,
      `}`
    ].join('\n');
    propBlocks.push(block);
    styleItems.push({
      nodeId: node.id,
      label: node.label,
      className: raw.className || '',
      frameworkId: raw.frameworkId || '',
      isEnabled: raw.isEnabled !== false,
      isOffscreen: Boolean(raw.isOffscreen),
      bounds: b,
      tokens,
      cssText: block,
      confidence: 'static'
    });
  }

  // 3. Behavior: UIA Interaction Patterns (reference JSON descriptors, NOT browser JS)
  const behaviorItems = [];
  const PATTERN_MAP = {
    Invoke: 'click',
    Toggle: 'toggle',
    Value: 'input',
    SelectionItem: 'select',
    ExpandCollapse: 'expand'
  };
  const PATTERN_PS_SNIPPET = {
    Invoke: '$el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()',
    Toggle: '$el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle()',
    Value: '$el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue("...")',
    SelectionItem: '$el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()',
    ExpandCollapse: '$el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()'
  };

  for (const node of clusterNodes) {
    const raw = node.platformRaw || {};
    const patterns = Array.isArray(raw.patterns) ? raw.patterns : [];
    const mappedEvents = Array.isArray(node.signals?.events) ? node.signals.events : [];
    if (patterns.length === 0 && mappedEvents.length === 0) continue;

    const psReferences = patterns
      .map((p) => PATTERN_PS_SNIPPET[p])
      .filter(Boolean);
    const descriptor = {
      nodeId: node.id,
      label: node.label,
      controlType: raw.controlType || node.role,
      automationId: raw.automationId || '',
      patterns,
      mappedEvents: patterns.map((p) => PATTERN_MAP[p]).filter(Boolean),
      ...(psReferences.length > 0 ? { psReference: psReferences } : {})
    };
    behaviorItems.push({
      eventType: mappedEvents[0]?.type || null,
      handlerName: patterns.join('+') || 'uia-control',
      matchedBy: patterns,
      sourceLabel: raw.processName || 'desktop-uia',
      descriptor,
      confidence: 'static'
    });
  }

  const descriptorPayload = {
    descriptorType: 'uia-automation-descriptor',
    note: 'Reference descriptors for Windows UI Automation (not executable browser JS).',
    controls: behaviorItems.map((i) => i.descriptor)
  };

  // 4. Data: Value / State Bindings
  const DATA_PATTERNS = new Set(['Value', 'Toggle', 'SelectionItem', 'RangeValue']);
  const dataItems = [];
  const dataKeys = [];
  for (const node of clusterNodes) {
    const raw = node.platformRaw || {};
    const dataPats = (Array.isArray(raw.patterns) ? raw.patterns : []).filter((p) =>
      DATA_PATTERNS.has(p)
    );
    const stateKeys = Array.isArray(node.signals?.stateKeys) ? node.signals.stateKeys : [];
    if (dataPats.length === 0 && stateKeys.length === 0) continue;

    const bindingKey = raw.automationId || stateKeys[0] || node.label;
    dataKeys.push(bindingKey);
    dataItems.push({
      stateKey: bindingKey,
      nodeIds: [node.id],
      initializer: dataPats.length > 0 ? `UIA Patterns: ${dataPats.join(', ')}` : null,
      sourceLabel: raw.processName || 'desktop-uia',
      evidence: dataPats.map((p) => `${node.label} exposes UIA ${p} pattern`),
      confidence: 'static'
    });
  }

  const dataEdges = allEdges.filter(
    (e) => e.type === 'dataBinding' && (clusterIds.has(e.source) || clusterIds.has(e.target))
  );
  const eventEdges = allEdges.filter(
    (e) => e.type === 'eventBinding' && (clusterIds.has(e.source) || clusterIds.has(e.target))
  );

  return {
    structure: {
      nodeCount: clusterNodes.length,
      html: treeLines.join('\n'),
      items: structureItems,
      confidence: 'static'
    },
    style: {
      ruleCount: styleItems.length,
      css: propBlocks.join('\n\n'),
      items: styleItems,
      confidence: 'static'
    },
    behavior: {
      handlerCount: behaviorItems.length,
      eventBindingEdgeCount: eventEdges.length,
      format: 'uia-descriptor',
      js: JSON.stringify(descriptorPayload, null, 2),
      items: behaviorItems,
      confidence: 'static'
    },
    data: {
      stateKeyCount: dataItems.length,
      dataBindingEdgeCount: dataEdges.length,
      stateKeys: dataKeys,
      items: dataItems,
      confidence: 'static'
    }
  };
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

  const targetKind = clustersData.meta?.targetKind || 'web';
  const allNodes = Array.isArray(clustersData.nodes) ? clustersData.nodes : [];
  const allEdges = Array.isArray(clustersData.edges) ? clustersData.edges : [];
  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));

  const clusterNodes = allNodes.filter((n) => Number(n.clusterId) === numericId);
  const clusterNodeMap = new Map(clusterNodes.map((n) => [n.id, n]));
  const clusterIds = new Set(clusterNodes.map((n) => n.id));
  const shadowLinks = buildShadowLinks(numericId, clusterIds, allEdges, nodeMap);

  if (targetKind === 'desktop') {
    const desktop = buildDesktopLayers(clusterNodes, clusterNodeMap, allEdges, nodeMap);
    return {
      meta: {
        schemaVersion: '2.0',
        targetKind: 'desktop',
        clusterId: numericId,
        clusterTag: `C${numericId}`,
        clusterName: cluster.name,
        source: clustersData.meta?.source || null,
        layerLabels: {
          structure: 'Control Tree',
          style: 'Layout & Properties',
          behavior: 'UIA Patterns',
          data: 'Value / State Bindings'
        },
        bundleFound: true,
        extractedAt: new Date().toISOString()
      },
      cluster,
      layers: {
        structure: desktop.structure,
        style: desktop.style,
        behavior: desktop.behavior,
        data: desktop.data
      },
      structure: desktop.structure,
      style: desktop.style,
      behavior: desktop.behavior,
      data: desktop.data,
      shadowLinks
    };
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

  const structure = buildStructureLayer(clusterNodes, clusterNodeMap, nodeMap);
  const { behavior, data } = buildBehaviorAndData(clusterNodes, allEdges, sourceBundle.scripts);
  const dynamicClasses = collectDynamicClassesFromJs(behavior.js);
  const style = buildStyleLayer(clusterNodes, sourceBundle.styles, dynamicClasses);

  return {
    meta: {
      schemaVersion: '2.0',
      targetKind,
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
