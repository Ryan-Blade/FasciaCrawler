import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import esbuild from 'esbuild';
import { chromium } from 'playwright';

const VIEWPORT = { width: 1280, height: 900 };
const DEFAULT_CLUSTERS_PATH = 'output/clusters.json';
const DEFAULT_VAULT_DIR = 'vault';
const MAX_EXTERNAL_SCRIPT_BYTES = 250 * 1024;
const REMOTE_GOTO_TIMEOUT_MS = 30000;
const REMOTE_SETTLE_WAIT_MS = 1500;
const SKIP_SCRIPT_URL_RE = /(google-analytics|googletagmanager|gtag|analytics|doubleclick|facebook\.net|connect\.facebook|hotjar|segment\.io|clarity\.ms|sentry|mixpanel|amplitude|intercom|adsbygoogle|telemetry|beacon)/i;
const VAR_REF_RE = /var\(\s*(--[A-Za-z0-9_-]+)/g;
const CUSTOM_PROP_DECL_RE = /(--[A-Za-z0-9_-]+)\s*:\s*([^;]+)/g;
const PSEUDO_STATE_RE = /:(hover|focus-visible|focus-within|focus|active)\b/gi;

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function slugify(value) {
  const cleaned = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'widget';
}

function deriveSlug(cluster) {
  const root = cluster.roots?.[0] || `cluster-${cluster.id}`;
  return slugify(`c${cluster.id}-${root}`);
}

function parseScriptAst(code) {
  try {
    return acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      ranges: true
    });
  } catch {
    return acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      ranges: true
    });
  }
}

function isJavaScriptResponse(response) {
  const url = response.url();
  if (SKIP_SCRIPT_URL_RE.test(url)) return false;
  const resourceType = response.request()?.resourceType?.() || '';
  const contentType = (response.headers()['content-type'] || '').toLowerCase();
  if (contentType.includes('javascript') || contentType.includes('ecmascript')) return true;
  if (resourceType === 'script') return true;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith('.js') || pathname.endsWith('.mjs');
  } catch {
    return false;
  }
}

/**
 * Resolves the actual page source URL or file path from clusters.json metadata.
 * Note: clusters.meta.source typically points to output/topology.json, whose own
 * meta.source holds the scanned URL or local HTML fixture path.
 */
async function resolveTargetSource(clustersData, explicitSource) {
  if (explicitSource && explicitSource.trim()) {
    const src = explicitSource.trim();
    return isHttpUrl(src) ? src : path.resolve(process.cwd(), src);
  }

  const metaSource = clustersData.meta?.source || '';
  if (isHttpUrl(metaSource)) return metaSource;

  if (metaSource && metaSource.toLowerCase().endsWith('.json')) {
    const topoPath = path.resolve(process.cwd(), metaSource);
    const topo = JSON.parse(await readFile(topoPath, 'utf8'));
    const realSrc = topo.meta?.source || topo.meta?.fileUrl;
    if (realSrc) {
      return isHttpUrl(realSrc) ? realSrc : path.resolve(process.cwd(), realSrc);
    }
  }

  if (metaSource) {
    return path.resolve(process.cwd(), metaSource);
  }

  throw new Error('Could not determine source URL or file path from clusters.json');
}

function rewriteRootSelector(selector) {
  return selector.replace(/(^|[\s,])\s*:root(?=[\s,:{.#[>~+]|$)/g, '$1:host');
}

function formatCssRule(selector, cssText, mediaText = null) {
  const cleanSelector = rewriteRootSelector(selector.trim());
  const cleanBody = cssText
    .trim()
    .split(';')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `  ${line};`)
    .join('\n');

  if (!cleanSelector || !cleanBody) return '';
  const block = `${cleanSelector} {\n${cleanBody}\n}`;
  if (mediaText) {
    return `@media ${mediaText} {\n${block.replace(/^/gm, '  ')}\n}`;
  }
  return block;
}

/**
 * Extracts matched CSS rules, pseudo-class rules, and referenced :root custom properties
 * for all resolved cluster nodes via Chrome DevTools Protocol (CDP).
 */
async function extractCssViaCdp(page, cdp, clusterNodes) {
  const { root: docRoot } = await cdp.send('DOM.getDocument', { depth: 0 });

  // Map cluster nodes to live CDP nodeIds
  const cdpNodeIds = [];
  const seenCdpIds = new Set();
  const rootSelectorCandidates = [];

  for (const node of clusterNodes) {
    let foundId = 0;
    const queries = [];
    if (node.attributes?.id) {
      queries.push(`#${node.attributes.id}`);
    }
    if (node.domPath) {
      queries.push(node.domPath);
    }

    for (const q of queries) {
      try {
        const res = await cdp.send('DOM.querySelector', {
          nodeId: docRoot.nodeId,
          selector: q
        });
        if (res?.nodeId) {
          foundId = res.nodeId;
          break;
        }
      } catch {
        // Ignore invalid/unresolvable selector and try next fallback
      }
    }

    if (foundId && !seenCdpIds.has(foundId)) {
      seenCdpIds.add(foundId);
      cdpNodeIds.push({ node, cdpNodeId: foundId });
      if (node.attributes?.id) rootSelectorCandidates.push(`#${node.attributes.id}`);
    }
  }

  const ruleMap = new Map(); // dedupeKey -> formatted rule block
  const customPropDefs = new Map(); // '--var' -> value
  const referencedVars = new Set();
  const inheritedBaseProps = new Map(); // font-family, color, line-height

  const collectVarRefs = (text) => {
    if (!text) return;
    let m;
    VAR_REF_RE.lastIndex = 0;
    while ((m = VAR_REF_RE.exec(text)) !== null) {
      referencedVars.add(m[1]);
    }
  };

  const collectCustomProps = (cssText) => {
    if (!cssText) return;
    let m;
    CUSTOM_PROP_DECL_RE.lastIndex = 0;
    while ((m = CUSTOM_PROP_DECL_RE.exec(cssText)) !== null) {
      const prop = m[1].trim();
      const val = m[2].trim();
      if (!customPropDefs.has(prop)) {
        customPropDefs.set(prop, val);
      }
    }
  };

  const recordMatchedRule = (ruleMatch, mediaFallback = null) => {
    const rule = ruleMatch?.rule;
    if (!rule || rule.origin === 'user-agent') return;
    const selector = rule.selectorList?.text;
    const cssText = rule.style?.cssText;
    if (!selector || !cssText || !cssText.trim()) return;

    collectCustomProps(cssText);
    collectVarRefs(cssText);

    const mediaText =
      mediaFallback ||
      (Array.isArray(rule.media) && rule.media.length > 0
        ? rule.media.map((m) => m.text).filter(Boolean).join(', ')
        : null);

    // Strip custom-property-only :root declarations since we emit referenced ones in :host
    const isRootOnly = /^\s*:root\s*$/.test(selector);
    if (isRootOnly) {
      return;
    }

    const key = `${mediaText || ''}|${selector.trim()}|${cssText.trim()}`;
    if (!ruleMap.has(key)) {
      const formatted = formatCssRule(selector, cssText, mediaText);
      if (formatted) ruleMap.set(key, formatted);
    }
  };

  // Fetch matched styles for every resolved cluster node
  for (const { node, cdpNodeId } of cdpNodeIds) {
    let matched;
    try {
      matched = await cdp.send('CSS.getMatchedStylesForNode', { nodeId: cdpNodeId });
    } catch {
      continue;
    }

    for (const ruleMatch of matched.matchedCSSRules || []) {
      recordMatchedRule(ruleMatch);
    }

    // Pseudo-element rules (::before, ::after)
    for (const pseudo of matched.pseudoElements || []) {
      for (const ruleMatch of pseudo.matches || []) {
        recordMatchedRule(ruleMatch);
      }
    }

    // Inline styles (collect custom prop refs & definitions)
    if (matched.inlineStyle?.cssText) {
      collectCustomProps(matched.inlineStyle.cssText);
      collectVarRefs(matched.inlineStyle.cssText);
    }

    // Inherited rules for :root custom properties and base font/color
    for (const inherited of matched.inherited || []) {
      for (const ruleMatch of inherited.matchedCSSRules || []) {
        const rule = ruleMatch?.rule;
        if (!rule || rule.origin === 'user-agent') continue;
        const cssText = rule.style?.cssText || '';
        collectCustomProps(cssText);

        const sel = (rule.selectorList?.text || '').trim();
        if (/(^|,)\s*(html|body|:root)\s*(,|$)/.test(sel)) {
          for (const decl of cssText.split(';')) {
            const idx = decl.indexOf(':');
            if (idx === -1) continue;
            const prop = decl.slice(0, idx).trim().toLowerCase();
            const val = decl.slice(idx + 1).trim();
            if (
              val &&
              !inheritedBaseProps.has(prop) &&
              ['font-family', 'color', 'line-height', 'font-size', 'box-sizing'].includes(prop)
            ) {
              inheritedBaseProps.set(prop, val);
              collectVarRefs(val);
            }
          }
        }
      }
    }

    // Capture :hover / :focus / :active rules via CDP forcePseudoState on interactive elements
    if (['a', 'button', 'input', 'select', 'textarea'].includes(node.type) || node.eventListeners?.length > 0) {
      for (const pseudoState of ['hover', 'focus', 'active']) {
        try {
          await cdp.send('CSS.forcePseudoState', {
            nodeId: cdpNodeId,
            forcedPseudoClasses: [pseudoState]
          });
          const forcedMatched = await cdp.send('CSS.getMatchedStylesForNode', {
            nodeId: cdpNodeId
          });
          for (const ruleMatch of forcedMatched.matchedCSSRules || []) {
            const sel = ruleMatch?.rule?.selectorList?.text || '';
            if (PSEUDO_STATE_RE.test(sel)) {
              PSEUDO_STATE_RE.lastIndex = 0;
              recordMatchedRule(ruleMatch);
            }
            PSEUDO_STATE_RE.lastIndex = 0;
          }
        } catch {
          // Ignore individual pseudo-state query failures
        }
      }
      try {
        await cdp.send('CSS.forcePseudoState', {
          nodeId: cdpNodeId,
          forcedPseudoClasses: []
        });
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  // Also scan accessible document.styleSheets for pseudo-class (:hover/:focus/:active)
  // and dynamic state-toggle class rules (.is-open, .open, .active, .show, etc.) matching cluster elements
  const clusterPaths = clusterNodes.map((n) => n.domPath).filter(Boolean);
  const clusterIds = clusterNodes.map((n) => n.attributes?.id).filter(Boolean);
  const extraPseudoRules = await page.evaluate(
    ({ paths, ids }) => {
      const targetEls = new Set();
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el) targetEls.add(el);
      }
      for (const p of paths) {
        try {
          const el = document.querySelector(p);
          if (el) targetEls.add(el);
        } catch {
          // ignore
        }
      }

      const found = [];
      const pseudoRe = /:(hover|focus-visible|focus-within|focus|active)\b/gi;
      const stateClassRe = /\.(is-open|is-active|is-visible|is-hidden|open|active|show|visible|expanded|selected)\b/gi;

      function scanRules(ruleList, mediaText) {
        if (!ruleList) return;
        for (const rule of ruleList) {
          if (rule instanceof CSSMediaRule) {
            scanRules(rule.cssRules, rule.conditionText || rule.media?.mediaText || null);
          } else if (rule instanceof CSSStyleRule) {
            const sel = rule.selectorText || '';
            const hasPseudo = pseudoRe.test(sel);
            pseudoRe.lastIndex = 0;
            const hasStateClass = stateClassRe.test(sel);
            stateClassRe.lastIndex = 0;
            if (!hasPseudo && !hasStateClass) continue;

            const stripped = sel.replace(pseudoRe, '').replace(stateClassRe, '').trim();
            if (!stripped) continue;

            let matchesCluster = false;
            for (const part of stripped.split(',')) {
              const candidate = part.trim();
              if (!candidate) continue;
              for (const el of targetEls) {
                try {
                  if (el.matches(candidate)) {
                    matchesCluster = true;
                    break;
                  }
                } catch {
                  // ignore unsupported selector
                }
              }
              if (matchesCluster) break;
            }

            if (matchesCluster && rule.style?.cssText) {
              found.push({
                selector: sel,
                cssText: rule.style.cssText,
                mediaText
              });
            }
          }
        }
      }

      for (const sheet of document.styleSheets) {
        try {
          scanRules(sheet.cssRules, null);
        } catch {
          // Cross-origin stylesheet; handled via CDP above where possible
        }
      }
      return found;
    },
    { paths: clusterPaths, ids: clusterIds }
  );

  for (const extra of extraPseudoRules) {
    collectCustomProps(extra.cssText);
    collectVarRefs(extra.cssText);
    const key = `${extra.mediaText || ''}|${extra.selector.trim()}|${extra.cssText.trim()}`;
    if (!ruleMap.has(key)) {
      const formatted = formatCssRule(extra.selector, extra.cssText, extra.mediaText);
      if (formatted) ruleMap.set(key, formatted);
    }
  }

  // Transitive closure of referenced CSS custom properties (--*)
  const resolvedVars = new Map();
  const varQueue = [...referencedVars];
  const varSeen = new Set();
  while (varQueue.length > 0) {
    const varName = varQueue.shift();
    if (varSeen.has(varName)) continue;
    varSeen.add(varName);
    if (!customPropDefs.has(varName)) continue;
    const value = customPropDefs.get(varName);
    resolvedVars.set(varName, value);
    let m;
    VAR_REF_RE.lastIndex = 0;
    while ((m = VAR_REF_RE.exec(value)) !== null) {
      if (!varSeen.has(m[1])) varQueue.push(m[1]);
    }
  }

  // Build final styles.css with :host custom properties + base reset + matched rules
  const hostLines = ['  display: block;', '  box-sizing: border-box;'];
  for (const [prop, val] of inheritedBaseProps.entries()) {
    if (prop !== 'box-sizing') hostLines.push(`  ${prop}: ${val};`);
  }
  for (const [varName, val] of resolvedVars.entries()) {
    hostLines.push(`  ${varName}: ${val};`);
  }

  const sections = [
    `/* Extracted by Stratum staticExtractor via CDP (${ruleMap.size} rules, ${resolvedVars.size} custom properties) */`,
    `:host {\n${hostLines.join('\n')}\n}`,
    `*, *::before, *::after {\n  box-sizing: border-box;\n}`,
    ...ruleMap.values()
  ];

  return {
    css: sections.join('\n\n') + '\n',
    ruleCount: ruleMap.size,
    customPropertyCount: resolvedVars.size,
    resolvedNodeCount: cdpNodeIds.length
  };
}

/**
 * Serializes top-level cluster root element HTML cleanly from the live page,
 * stripping <script>/<style>/<noscript> tags and absolutizing relative URLs for remote sources.
 */
async function extractRootMarkup(page, rootNodes, isRemote) {
  const descriptors = rootNodes.map((n) => ({
    id: n.attributes?.id || null,
    domPath: n.domPath,
    fallbackTag: n.type
  }));

  const htmlParts = await page.evaluate(
    ({ roots, resolveRelative }) => {
      const baseHref = document.baseURI;
      const results = [];

      function absolutize(raw) {
        if (!raw) return raw;
        const trimmed = raw.trim();
        if (
          trimmed.startsWith('#') ||
          trimmed.startsWith('data:') ||
          trimmed.startsWith('javascript:') ||
          trimmed.startsWith('mailto:') ||
          trimmed.startsWith('tel:')
        ) {
          return raw;
        }
        try {
          return new URL(trimmed, baseHref).href;
        } catch {
          return raw;
        }
      }

      for (const desc of roots) {
        let el = desc.id ? document.getElementById(desc.id) : null;
        if (!el && desc.domPath) {
          try {
            el = document.querySelector(desc.domPath);
          } catch {
            el = null;
          }
        }
        if (!el) continue;

        const clone = el.cloneNode(true);
        clone.querySelectorAll('script, style, noscript').forEach((bad) => bad.remove());

        if (resolveRelative) {
          for (const node of [clone, ...clone.querySelectorAll('[src], [href]')]) {
            if (node.hasAttribute('src')) {
              node.setAttribute('src', absolutize(node.getAttribute('src')));
            }
            if (node.hasAttribute('href') && node.tagName.toLowerCase() === 'a') {
              node.setAttribute('href', absolutize(node.getAttribute('href')));
            }
          }
        }

        results.push(clone.outerHTML);
      }
      return results;
    },
    { roots: descriptors, resolveRelative: isRemote }
  );

  return htmlParts.join('\n\n') + '\n';
}

function selectorMatchesCluster(selector, clusterIds, clusterClasses) {
  if (!selector || typeof selector !== 'string') return false;
  const idMatches = [...selector.matchAll(/#([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
  if (idMatches.some((id) => clusterIds.has(id))) return true;

  const classMatches = [...selector.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
  if (classMatches.length > 0 && classMatches.some((cls) => clusterClasses.has(cls))) {
    return true;
  }
  return false;
}

function extractDomLookupFromExpr(expr) {
  if (!expr || expr.type !== 'CallExpression') return null;
  if (expr.callee.type !== 'MemberExpression' || expr.callee.computed) return null;
  const method = expr.callee.property.name;
  const arg = expr.arguments[0];
  if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') return null;
  if (method === 'getElementById') return `#${arg.value}`;
  if (method === 'querySelector' || method === 'querySelectorAll') return arg.value;
  return null;
}

/**
 * Slices cluster-relevant JS statements (state variables, DOM bindings, helper functions,
 * and addEventListener blocks) from inline + same-origin external scripts using Acorn,
 * rewriting document.getElementById / document.querySelector / document.querySelectorAll
 * to target shadowRoot.
 */
function sliceBehaviorJs(scripts, clusterIds, clusterClasses, clusterNodes) {
  // Only treat classes that are reasonably present in the cluster (avoid generic single-letter clashes)
  const localClusterClasses = new Set(clusterClasses);
  const clusterNodeIdsByClass = new Map();
  for (const n of clusterNodes) {
    for (const c of (n.attributes?.class || '').split(/\s+/).filter(Boolean)) {
      clusterNodeIdsByClass.set(c, (clusterNodeIdsByClass.get(c) || 0) + 1);
    }
  }

  const slicedBlocks = [];
  let matchedStatements = 0;

  for (const script of scripts) {
    let ast;
    try {
      ast = parseScriptAst(script.code);
    } catch {
      continue;
    }

    const body = ast.body || [];
    if (body.length === 0) continue;

    // Classify every top-level statement
    const metaList = body.map((stmt, idx) => {
      const definedVars = new Set();
      const referencedVars = new Set();
      let isDomBinding = false;
      let isStateVar = false;
      let isFunctionDef = false;
      let isListenerStmt = false;
      let touchesClusterSelector = false;
      let isDocumentListener = false;

      if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
        definedVars.add(stmt.id.name);
        isFunctionDef = true;
      } else if (stmt.type === 'VariableDeclaration') {
        for (const decl of stmt.declarations) {
          if (decl.id.type !== 'Identifier') continue;
          definedVars.add(decl.id.name);
          if (decl.init) {
            const sel = extractDomLookupFromExpr(decl.init);
            if (sel) {
              isDomBinding = true;
              if (selectorMatchesCluster(sel, clusterIds, localClusterClasses)) {
                touchesClusterSelector = true;
              }
            } else if (
              decl.init.type === 'FunctionExpression' ||
              decl.init.type === 'ArrowFunctionExpression'
            ) {
              isFunctionDef = true;
            } else if (
              decl.init.type === 'ObjectExpression' ||
              decl.init.type === 'ArrayExpression' ||
              decl.init.type === 'Literal' ||
              decl.init.type === 'NewExpression'
            ) {
              isStateVar = true;
            }
          }
        }
      }

      // Inspect references and addEventListener calls inside statement
      walk.ancestor(stmt, {
        CallExpression(node) {
          const sel = extractDomLookupFromExpr(node);
          if (sel && selectorMatchesCluster(sel, clusterIds, localClusterClasses)) {
            touchesClusterSelector = true;
          }
          if (
            node.callee.type === 'MemberExpression' &&
            !node.callee.computed &&
            node.callee.property.name === 'addEventListener'
          ) {
            isListenerStmt = true;
            if (node.callee.object.type === 'Identifier' && node.callee.object.name === 'document') {
              isDocumentListener = true;
            }
          }
        },
        Identifier(node, ancestors) {
          const parent = ancestors[ancestors.length - 2];
          if (!parent) return;
          // Skip property keys and declaration IDs
          if (parent.type === 'MemberExpression' && !parent.computed && parent.property === node) return;
          if (parent.type === 'Property' && !parent.computed && parent.key === node) return;
          if (parent.type === 'VariableDeclarator' && parent.id === node) return;
          if (parent.type === 'FunctionDeclaration' && parent.id === node) return;
          if (parent.type === 'FunctionExpression' && parent.id === node) return;
          if (
            (parent.type === 'FunctionDeclaration' ||
              parent.type === 'FunctionExpression' ||
              parent.type === 'ArrowFunctionExpression') &&
            parent.params.includes(node)
          ) {
            return;
          }
          referencedVars.add(node.name);
        }
      });

      return {
        idx,
        stmt,
        definedVars,
        referencedVars,
        isDomBinding,
        isStateVar,
        isFunctionDef,
        isListenerStmt,
        isDocumentListener,
        touchesClusterSelector
      };
    });

    const defIndex = new Map(); // varName -> stmt idx
    for (const m of metaList) {
      for (const v of m.definedVars) defIndex.set(v, m.idx);
    }

    // Seed selection: statements directly touching cluster selectors or cluster DOM vars
    const selected = new Set();
    const clusterDomVars = new Set();

    for (const m of metaList) {
      if (m.isDomBinding && m.touchesClusterSelector) {
        selected.add(m.idx);
        for (const v of m.definedVars) clusterDomVars.add(v);
      }
    }

    // Seed addEventListener statements referencing any cluster DOM var or selector
    for (const m of metaList) {
      if (!m.isListenerStmt) continue;
      if (m.touchesClusterSelector) {
        selected.add(m.idx);
        continue;
      }
      for (const v of m.referencedVars) {
        if (clusterDomVars.has(v)) {
          selected.add(m.idx);
          break;
        }
      }
    }

    // If a document-level listener (e.g. Escape key) calls a function that references cluster state/DOM, pull it in too
    let changed = true;
    while (changed) {
      changed = false;
      const neededVars = new Set();
      for (const idx of selected) {
        for (const v of metaList[idx].referencedVars) {
          neededVars.add(v);
        }
      }

      // Pull in definitions of any needed state vars, functions, or DOM bindings
      for (const v of neededVars) {
        if (!defIndex.has(v)) continue;
        const targetIdx = defIndex.get(v);
        if (selected.has(targetIdx)) continue;
        const target = metaList[targetIdx];
        if (target.isFunctionDef || target.isStateVar || target.isDomBinding) {
          selected.add(targetIdx);
          changed = true;
        }
      }

      // Pull in document listeners referencing selected functions/state (e.g., Escape closes cartDrawer)
      for (const m of metaList) {
        if (selected.has(m.idx) || !m.isDocumentListener) continue;
        for (const v of m.referencedVars) {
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

    // Slice selected statements in original order and rewrite document DOM queries -> shadowRoot
    const ordered = [...selected].sort((a, b) => a - b);
    const rewrittenStmts = [];

    for (const idx of ordered) {
      const m = metaList[idx];
      let slice = script.code.slice(m.stmt.start, m.stmt.end);
      const baseOffset = m.stmt.start;

      const replacements = [];
      walk.simple(m.stmt, {
        CallExpression(node) {
          if (
            node.callee.type === 'MemberExpression' &&
            !node.callee.computed &&
            node.callee.object.type === 'Identifier' &&
            node.callee.object.name === 'document' &&
            ['getElementById', 'querySelector', 'querySelectorAll'].includes(node.callee.property.name)
          ) {
            replacements.push({
              start: node.callee.object.start - baseOffset,
              end: node.callee.object.end - baseOffset,
              text: 'shadowRoot'
            });
          }
        }
      });

      // Apply reverse-sorted replacements so offsets stay valid
      replacements.sort((a, b) => b.start - a.start);
      for (const rep of replacements) {
        slice = slice.slice(0, rep.start) + rep.text + slice.slice(rep.end);
      }

      // Guard top-level direct `.addEventListener(` on potentially missing out-of-cluster vars
      if (m.isListenerStmt && !m.isDocumentListener && m.stmt.type === 'ExpressionStatement') {
        const expr = m.stmt.expression;
        if (
          expr.type === 'CallExpression' &&
          expr.callee.type === 'MemberExpression' &&
          expr.callee.property.name === 'addEventListener' &&
          expr.callee.object.type === 'Identifier'
        ) {
          const objName = expr.callee.object.name;
          if (!clusterDomVars.has(objName)) {
            slice = `if (${objName}) { ${slice} }`;
          }
        }
      }

      rewrittenStmts.push(slice);
      matchedStatements += 1;
    }

    slicedBlocks.push(
      `// Sliced from ${script.label}\n${rewrittenStmts.join('\n\n')}`
    );
  }

  let output;
  if (slicedBlocks.length === 0) {
    output = [
      '// No cluster-scoped JS behavior detected in inline/same-origin scripts.',
      'export function init(_shadowRoot) {}',
      ''
    ].join('\n');
  } else {
    const bodyText = slicedBlocks
      .join('\n\n')
      .split('\n')
      .map((line) => (line ? `  ${line}` : ''))
      .join('\n');
    output = [
      '// Extracted by Stratum staticExtractor (document queries scoped to shadowRoot)',
      'export function init(shadowRoot) {',
      bodyText,
      '}',
      ''
    ].join('\n');
  }

  // Validate syntax of generated module
  acorn.parse(output, { ecmaVersion: 'latest', sourceType: 'module' });

  return {
    js: output,
    statementCount: matchedStatements
  };
}

async function bundleCustomElement({ vaultPath, tagName, markup, styles }) {
  const distDir = path.join(vaultPath, 'dist');
  await mkdir(distDir, { recursive: true });
  const outfile = path.join(distDir, 'widget.bundle.js');

  const entrySource = `
import { init } from './source/behavior.js';

const TAG_NAME = ${JSON.stringify(tagName)};
const WIDGET_STYLES = ${JSON.stringify(styles)};
const WIDGET_MARKUP = ${JSON.stringify(markup)};

class StratumExtractedWidget extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    const shadow = this.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = WIDGET_STYLES;
    shadow.appendChild(styleEl);

    const template = document.createElement('template');
    template.innerHTML = WIDGET_MARKUP;
    shadow.appendChild(template.content.cloneNode(true));

    if (typeof init === 'function') {
      init(shadow);
    }
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, StratumExtractedWidget);
}
`;

  await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: vaultPath,
      sourcefile: 'widget-entry.js',
      loader: 'js'
    },
    bundle: true,
    format: 'iife',
    target: 'es2020',
    platform: 'browser',
    outfile
  });

  return outfile;
}

export async function extractCluster({
  clusterId,
  slug,
  source,
  clustersPath = DEFAULT_CLUSTERS_PATH,
  vaultDir = DEFAULT_VAULT_DIR
} = {}) {
  if (clusterId === undefined || clusterId === null || Number.isNaN(Number(clusterId))) {
    throw new Error('extractCluster requires a numeric clusterId');
  }
  const numericClusterId = Number(clusterId);

  const absClustersPath = path.resolve(process.cwd(), clustersPath);
  const clustersData = JSON.parse(await readFile(absClustersPath, 'utf8'));

  const cluster = (clustersData.clusters || []).find((c) => Number(c.id) === numericClusterId);
  if (!cluster) {
    const validIds = (clustersData.clusters || []).map((c) => c.id).join(', ');
    throw new Error(`Cluster ${numericClusterId} not found in ${clustersPath}. Valid IDs: ${validIds}`);
  }

  const finalSlug = slug ? slugify(slug) : deriveSlug(cluster);
  const tagName = `stratum-${finalSlug}`;
  const targetSource = await resolveTargetSource(clustersData, source);
  const isRemote = isHttpUrl(targetSource);
  const gotoUrl = isRemote ? targetSource : pathToFileURL(targetSource).href;
  const targetOrigin = isRemote ? new URL(targetSource).origin : null;

  const memberIdSet = new Set(cluster.nodeIds || []);
  const clusterNodes = (clustersData.nodes || []).filter((n) => memberIdSet.has(n.id));
  const rootNodes = clusterNodes.filter((n) => !n.parent || !memberIdSet.has(n.parent));

  const clusterIds = new Set();
  const clusterClasses = new Set();
  for (const node of clusterNodes) {
    if (node.attributes?.id) clusterIds.add(node.attributes.id);
    for (const cls of (node.attributes?.class || '').split(/\s+/).filter(Boolean)) {
      clusterClasses.add(cls);
    }
  }

  const externalScripts = [];
  const seenExternalUrls = new Set();
  const pendingExternalReads = [];

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });

    if (isRemote && targetOrigin) {
      page.on('response', (response) => {
        const resUrl = response.url();
        if (seenExternalUrls.has(resUrl)) return;
        let resOrigin;
        try {
          resOrigin = new URL(resUrl).origin;
        } catch {
          return;
        }
        if (resOrigin !== targetOrigin) return;
        if (response.status() < 200 || response.status() >= 300) return;
        if (!isJavaScriptResponse(response)) return;
        const contentLength = Number(response.headers()['content-length'] || 0);
        if (contentLength > MAX_EXTERNAL_SCRIPT_BYTES) return;

        seenExternalUrls.add(resUrl);
        pendingExternalReads.push(
          (async () => {
            try {
              const text = await response.text();
              if (Buffer.byteLength(text, 'utf8') > MAX_EXTERNAL_SCRIPT_BYTES) return;
              externalScripts.push({ code: text, origin: 'external', label: resUrl });
            } catch {
              // ignore unreadable response body
            }
          })()
        );
      });
    }

    if (isRemote) {
      await page.goto(gotoUrl, { waitUntil: 'domcontentloaded', timeout: REMOTE_GOTO_TIMEOUT_MS });
      await page.waitForTimeout(REMOTE_SETTLE_WAIT_MS);
    } else {
      await page.goto(gotoUrl, { waitUntil: 'load', timeout: REMOTE_GOTO_TIMEOUT_MS });
    }

    if (pendingExternalReads.length > 0) {
      await Promise.allSettled(pendingExternalReads);
    }

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');

    const [cssResult, markup, inlineScripts] = await Promise.all([
      extractCssViaCdp(page, cdp, clusterNodes),
      extractRootMarkup(page, rootNodes, isRemote),
      page.evaluate(() =>
        Array.from(document.querySelectorAll('script'))
          .filter((s) => {
            if (s.hasAttribute('src')) return false;
            const t = (s.getAttribute('type') || '').trim().toLowerCase();
            return t === '' || t === 'text/javascript' || t === 'application/javascript' || t === 'module';
          })
          .map((s, idx) => ({
            code: s.textContent || '',
            origin: 'inline',
            label: `inline script #${idx + 1}`
          }))
      )
    ]);

    const behaviorResult = sliceBehaviorJs(
      [...inlineScripts, ...externalScripts],
      clusterIds,
      clusterClasses,
      clusterNodes
    );

    const vaultPath = path.resolve(process.cwd(), vaultDir, finalSlug);
    const sourceDir = path.join(vaultPath, 'source');
    await mkdir(sourceDir, { recursive: true });

    await Promise.all([
      writeFile(path.join(sourceDir, 'markup.html'), markup, 'utf8'),
      writeFile(path.join(sourceDir, 'styles.css'), cssResult.css, 'utf8'),
      writeFile(path.join(sourceDir, 'behavior.js'), behaviorResult.js, 'utf8')
    ]);

    const bundlePath = await bundleCustomElement({
      vaultPath,
      tagName,
      markup,
      styles: cssResult.css
    });

    const manifest = {
      id: tagName,
      slug: finalSlug,
      tagName,
      sourceUrl: isRemote ? targetSource : path.relative(process.cwd(), targetSource) || targetSource,
      clusterId: numericClusterId,
      extractorMode: 'static',
      confidence: 'static',
      createdAt: new Date().toISOString(),
      nodeCount: clusterNodes.length,
      selectors: {
        roots: rootNodes.map((n) => (n.attributes?.id ? `#${n.attributes.id}` : n.domPath)),
        ids: [...clusterIds],
        classes: [...clusterClasses]
      },
      stats: {
        cssRules: cssResult.ruleCount,
        customProperties: cssResult.customPropertyCount,
        resolvedCdpNodes: cssResult.resolvedNodeCount,
        jsStatements: behaviorResult.statementCount
      },
      files: {
        markup: 'source/markup.html',
        styles: 'source/styles.css',
        behavior: 'source/behavior.js',
        bundle: 'dist/widget.bundle.js'
      }
    };

    const manifestPath = path.join(vaultPath, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    console.log(`Extracted cluster ${numericClusterId} (${clusterNodes.length} nodes) -> ${path.relative(process.cwd(), vaultPath)}/`);
    console.log(`  sourceUrl: ${manifest.sourceUrl}`);
    console.log(`  custom element: <${tagName}></${tagName}>`);
    console.log(`  CSS: ${cssResult.ruleCount} rules, ${cssResult.customPropertyCount} :host vars | JS: ${behaviorResult.statementCount} sliced statements`);
    console.log(`  bundle: ${path.relative(process.cwd(), bundlePath)}`);

    return {
      manifest,
      vaultPath,
      bundlePath
    };
  } finally {
    await browser.close();
  }
}

function parseCliArgs(argv) {
  const positional = [];
  let source = undefined;
  let clustersPath = DEFAULT_CLUSTERS_PATH;

  for (const arg of argv) {
    if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length);
    } else if (arg.startsWith('--clusters=')) {
      clustersPath = arg.slice('--clusters='.length);
    } else if (!arg.startsWith('--')) {
      positional.push(arg);
    }
  }

  return {
    clusterId: positional[0],
    slug: positional[1],
    source,
    clustersPath
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.clusterId === undefined) {
    console.error('Usage: node src/extractor/staticExtractor.js <clusterId> [slug] [--source=<url|path>] [--clusters=<path>]');
    process.exit(1);
  }
  extractCluster(args).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
