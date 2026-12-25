import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import esbuild from 'esbuild';
import { getOrOpenActivePage, closeBrowser } from '../browser/pool.js';

function toSafeIdSelector(id) {
  const raw = String(id || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(raw)) return `#${raw}`;
  return `[id="${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
}

const VIEWPORT = { width: 1280, height: 900 };
const DEFAULT_CLUSTERS_PATH = 'output/clusters.json';
const DEFAULT_VAULT_DIR = 'vault';
const MAX_EXTERNAL_SCRIPT_BYTES = 250 * 1024;
const REMOTE_GOTO_TIMEOUT_MS = 25000;
const REMOTE_SETTLE_WAIT_MS = 800;
const CDP_CONCURRENCY = 12;
const ASSET_CACHE_MAX_URLS = 5;
const VIDEO_URL_RE = /\.(mp4|webm|m3u8|mov|avi|ogg|mkv)(\?|$)/i;
const SKIP_SCRIPT_URL_RE = /(google-analytics|googletagmanager|gtag|analytics|doubleclick|facebook\.net|connect\.facebook|hotjar|segment\.io|clarity\.ms|sentry|mixpanel|amplitude|intercom|adsbygoogle|telemetry|beacon)/i;
const COMBINED_BLOCK_URL_RE = new RegExp(`${VIDEO_URL_RE.source}|${SKIP_SCRIPT_URL_RE.source}`, 'i');
const VAR_REF_RE = /var\(\s*(--[A-Za-z0-9_-]+)/g;
const CUSTOM_PROP_DECL_RE = /(--[A-Za-z0-9_-]+)\s*:\s*([^;]+)/g;
const PSEUDO_STATE_RE = /:(hover|focus-visible|focus-within|focus|active)\b/gi;
const STATE_CLASS_RE = /\.(is-open|is-active|is-visible|is-hidden|open|active|show|visible|expanded|selected)\b/gi;
const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

/**
 * Runs `fn(item, index)` across `items` with at most `concurrency` promises in flight,
 * preserving result order.
 */
async function mapWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, list.length));
  const results = new Array(list.length);
  let nextIdx = 0;

  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= list.length) break;
      results[idx] = await fn(list[idx], idx);
    }
  });

  await Promise.all(workers);
  return results;
}

// In-memory LRU cache (max 5 normalized target URLs) for fetched same-origin scripts,
// parsed script ASTs, and raw stylesheet texts so back-to-back C0/C1/C2 extractions
// skip re-downloading and re-parsing the same assets.
const assetLruCache = new Map();
let assetCacheHits = 0;
let assetCacheMisses = 0;

function normalizeAssetCacheKey(targetSource) {
  const raw = String(targetSource || '').trim();
  if (!raw) return '';
  if (isHttpUrl(raw)) {
    try {
      const u = new URL(raw);
      u.hash = '';
      return u.href;
    } catch {
      return raw;
    }
  }
  return path.resolve(raw).replace(/\\/g, '/').toLowerCase();
}

function getCachedAssets(cacheKey) {
  if (!cacheKey || !assetLruCache.has(cacheKey)) {
    assetCacheMisses += 1;
    return null;
  }
  const entry = assetLruCache.get(cacheKey);
  // Refresh LRU recency
  assetLruCache.delete(cacheKey);
  assetLruCache.set(cacheKey, entry);
  assetCacheHits += 1;
  return entry;
}

function setCachedAssets(cacheKey, entry) {
  if (!cacheKey) return;
  if (assetLruCache.has(cacheKey)) {
    assetLruCache.delete(cacheKey);
  } else if (assetLruCache.size >= ASSET_CACHE_MAX_URLS) {
    const oldestKey = assetLruCache.keys().next().value;
    if (oldestKey !== undefined) assetLruCache.delete(oldestKey);
  }
  assetLruCache.set(cacheKey, entry);
}

export function clearAssetCache() {
  assetLruCache.clear();
  assetCacheHits = 0;
  assetCacheMisses = 0;
}

export function getAssetCacheStats() {
  return {
    size: assetLruCache.size,
    maxSize: ASSET_CACHE_MAX_URLS,
    hits: assetCacheHits,
    misses: assetCacheMisses,
    keys: [...assetLruCache.keys()]
  };
}

/**
 * Rewrites relative url(...) paths inside CSS text against baseUrl,
 * leaving absolute http(s), data:, blob:, about:, and fragment URLs untouched.
 */
function absolutizeCssUrls(cssText, baseUrl) {
  if (!cssText || !baseUrl || !isHttpUrl(baseUrl)) return cssText;
  return cssText.replace(CSS_URL_RE, (full, quote, rawUrl) => {
    const trimmed = rawUrl.trim();
    if (
      !trimmed ||
      trimmed.startsWith('data:') ||
      trimmed.startsWith('blob:') ||
      trimmed.startsWith('about:') ||
      trimmed.startsWith('#') ||
      /^https?:\/\//i.test(trimmed)
    ) {
      return full;
    }
    try {
      const abs = new URL(trimmed, baseUrl).href;
      return `url(${quote || '"'}${abs}${quote || '"'})`;
    } catch {
      return full;
    }
  });
}

/**
 * Lightweight brace-balanced CSS rule parser over raw text returned by CDP
 * CSS.getStyleSheetText (avoids CORS SecurityError from document.styleSheets).
 */
function parseCssRulesFromText(rawCss) {
  if (!rawCss) return [];
  // Strip block comments cleanly without breaking indices
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];

  function walkBlock(startIdx, endIdx, mediaText) {
    let i = startIdx;
    while (i < endIdx) {
      // Skip whitespace
      while (i < endIdx && /\s/.test(css[i])) i += 1;
      if (i >= endIdx) break;

      const braceOpen = css.indexOf('{', i);
      const semi = css.indexOf(';', i);

      // Handle top-level statement at-rules like @import / @charset / @namespace
      if (semi !== -1 && (braceOpen === -1 || semi < braceOpen) && semi < endIdx) {
        i = semi + 1;
        continue;
      }
      if (braceOpen === -1 || braceOpen >= endIdx) break;

      const prelude = css.slice(i, braceOpen).trim();

      // Find matching closing brace
      let depth = 1;
      let j = braceOpen + 1;
      let inQuote = null;
      while (j < endIdx && depth > 0) {
        const ch = css[j];
        if (inQuote) {
          if (ch === '\\') {
            j += 2;
            continue;
          }
          if (ch === inQuote) inQuote = null;
        } else if (ch === '"' || ch === "'") {
          inQuote = ch;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
        }
        j += 1;
      }
      if (depth !== 0) break;
      const bodyStart = braceOpen + 1;
      const bodyEnd = j - 1;

      if (prelude.startsWith('@')) {
        if (/^@media\b/i.test(prelude)) {
          const cond = prelude.replace(/^@media\b/i, '').trim();
          const combined = mediaText ? `${mediaText} and ${cond}` : cond;
          walkBlock(bodyStart, bodyEnd, combined);
        } else if (/^@supports\b/i.test(prelude) || /^@layer\b/i.test(prelude)) {
          walkBlock(bodyStart, bodyEnd, mediaText);
        }
        // @keyframes / @font-face bodies are skipped here (not selector-matched style rules)
      } else if (prelude) {
        const cssText = css.slice(bodyStart, bodyEnd).trim();
        if (cssText) {
          rules.push({ selector: prelude, cssText, mediaText });
        }
      }

      i = j;
    }
  }

  walkBlock(0, css.length, null);
  return rules;
}

const KNOWN_PSEUDO_RE = /^:(?:not|is|where|has|nth-child|nth-last-child|nth-of-type|nth-last-of-type|first-child|last-child|only-child|first-of-type|last-of-type|only-of-type|hover|focus|focus-visible|focus-within|active|visited|link|checked|disabled|enabled|empty|root|target|placeholder-shown|required|optional|valid|invalid|read-only|read-write|before|after)\b/i;

function cssEscapeIdent(raw) {
  const str = String(raw);
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const code = str.charCodeAt(i);
    if (code === 0) {
      out += '\uFFFD';
    } else if ((code >= 1 && code <= 31) || code === 127 || (i === 0 && code >= 48 && code <= 57)) {
      out += `\\${code.toString(16)} `;
    } else if (i === 1 && code >= 48 && code <= 57 && str.charCodeAt(0) === 45) {
      out += `\\${code.toString(16)} `;
    } else if (i === 0 && ch === '-' && str.length === 1) {
      out += '\\-';
    } else if (/^[A-Za-z0-9_-]$/.test(ch) || code >= 0x80) {
      out += ch;
    } else {
      out += `\\${ch}`;
    }
  }
  return out;
}

/**
 * Sanitizes unescaped numeric IDs (#50976255 -> [id="50976255"]) and Tailwind/special
 * class tokens (e.g., .sm:flex, .w-1/2, .p-[12px]) while preserving real pseudo-classes.
 */
export function sanitizeCssSelector(selector) {
  if (!selector || typeof selector !== 'string') return '';
  // First escape Tailwind-style bracketed arbitrary values inside class tokens (e.g. .p-[12px], .bg-[#fff])
  // without touching real attribute selectors containing "=" or standalone [attr]
  const preEscaped = selector.replace(/(\.[A-Za-z0-9_:\\/-]*)\[([^\]=]+)\]/g, (full, prefix, inner) => {
    // Preserve real attribute presence selectors like .btn[disabled]
    if (/^(disabled|checked|hidden|selected|open|required|readonly|multiple|href|src|type|role|id|name|value|aria-|data-)/i.test(inner)) {
      return full;
    }
    const escapedInner = inner.replace(/([#:.\/()!%,])/g, '\\$1');
    return `${prefix}\\[${escapedInner}\\]`;
  });

  // Process each compound selector segment while keeping combinators and real attribute brackets intact.
  // Also absorbs escaped Tailwind bracket values like .bg-\[#fff\] before matching #id tokens.
  return preEscaped.replace(/(\[[^\]]*\]|"(?:\\.|[^"])*"|'(?:\\.|[^'])*')|([#.])((?:\\.|[^\s>+~.#[\],])+)/g, (full, quotedOrAttr, sigil, token) => {
    if (quotedOrAttr) return quotedOrAttr;

    if (sigil === '#') {
      // Unescape first so we don't double-escape already-escaped tokens
      const rawId = token.replace(/\\(.)/g, '$1');
      if (/^\d/.test(rawId) || /[^A-Za-z0-9_-]/.test(rawId)) {
        const escapedAttr = rawId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        return `[id="${escapedAttr}"]`;
      }
      return `#${cssEscapeIdent(rawId)}`;
    }

    // Class token: split off any trailing known pseudo-class/element (e.g. .title:nth-of-type(1))
    let classPart = token;
    let trailingPseudo = '';
    const colonIdx = token.indexOf(':');
    if (colonIdx !== -1) {
      // Check from right to left for a real CSS pseudo-class/element suffix
      let searchIdx = colonIdx;
      while (searchIdx !== -1) {
        const candidate = token.slice(searchIdx);
        if (KNOWN_PSEUDO_RE.test(candidate)) {
          classPart = token.slice(0, searchIdx);
          trailingPseudo = candidate;
          break;
        }
        searchIdx = token.indexOf(':', searchIdx + 1);
      }
    }

    const rawCls = classPart.replace(/\\(.)/g, '$1');
    return `.${cssEscapeIdent(rawCls)}${trailingPseudo}`;
  });
}

/**
 * Strips numeric #id / [id="123..."] segments from a selector so live-shifting
 * rows (e.g., Hacker News tr#50976255) fall back to their structural path.
 */
export function stripNumericIdsFromSelector(selector) {
  if (!selector || typeof selector !== 'string') return '';
  const stripped = selector
    .replace(/\[id=["']?\d[^"'\]]*["']?\]/gi, '')
    .replace(/#\d[^\s>+~.:[\],]*/g, '')
    .replace(/\s*>\s*>\s*/g, ' > ')
    .replace(/^\s*>\s*|\s*>\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return stripped === selector.trim() ? '' : stripped;
}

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

function normalizeSelectorKey(selector) {
  return rewriteRootSelector(selector)
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s*([>+~])\s*/g, ' $1 ')
    .trim();
}

function normalizeColorValue(value) {
  // #rgb -> rgb(r, g, b)
  let out = value.replace(/#([0-9a-f]{3,4})\b/gi, (_, hex) => {
    const r = parseInt(hex[0] + hex[0], 16);
    const g = parseInt(hex[1] + hex[1], 16);
    const b = parseInt(hex[2] + hex[2], 16);
    if (hex.length === 4) {
      const a = Math.round((parseInt(hex[3] + hex[3], 16) / 255) * 1000) / 1000;
      return a === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`;
    }
    return `rgb(${r}, ${g}, ${b})`;
  });

  // #rrggbb / #rrggbbaa -> rgb/rgba
  out = out.replace(/#([0-9a-f]{6}|[0-9a-f]{8})\b/gi, (_, hex) => {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    if (hex.length === 8) {
      const a = Math.round((parseInt(hex.slice(6, 8), 16) / 255) * 1000) / 1000;
      return a === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`;
    }
    return `rgb(${r}, ${g}, ${b})`;
  });

  // Normalize rgb()/rgba() spacing and alpha=1
  out = out.replace(/rgba?\(([^)]+)\)/gi, (match, inner) => {
    const parts = inner.split(',').map((p) => p.trim());
    if (parts.length === 3) return `rgb(${parts.join(', ')})`;
    if (parts.length === 4) {
      const alpha = Number(parts[3]);
      if (alpha === 1) return `rgb(${parts[0]}, ${parts[1]}, ${parts[2]})`;
      return `rgba(${parts[0]}, ${parts[1]}, ${parts[2]}, ${Number.isFinite(alpha) ? alpha : parts[3]})`;
    }
    return match;
  });

  return out;
}

function normalizeDeclKey(cssText) {
  const decls = cssText
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => {
      const idx = d.indexOf(':');
      if (idx === -1) return d.toLowerCase();
      const prop = d.slice(0, idx).trim().toLowerCase();
      const rawVal = d.slice(idx + 1).trim().replace(/\s+/g, ' ');
      const normVal = normalizeColorValue(rawVal)
        .replace(/\b0px\b/gi, '0')
        .replace(/\(\s+/g, '(')
        .replace(/\s+\)/g, ')')
        .toLowerCase();
      return `${prop}: ${normVal}`;
    });
  decls.sort();
  return decls.join('; ');
}

function buildRuleDedupeKey(selector, cssText, mediaText = null) {
  const normMedia = mediaText ? mediaText.replace(/\s+/g, ' ').trim().toLowerCase() : '';
  return `${normMedia}|${normalizeSelectorKey(selector)}|${normalizeDeclKey(cssText)}`;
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
 * Parses sliced behavior.js with Acorn + acorn-walk to collect:
 *  - dynamicClasses: class names assigned via className, classList.*, or setAttribute('class', ...)
 *  - closestSelectors: string literal selectors passed to .closest('...')
 */
function inspectBehaviorAst(behaviorJs) {
  const dynamicClasses = new Set();
  const closestSelectors = new Set();

  const addClassString = (raw) => {
    if (typeof raw !== 'string') return;
    for (const cls of raw.split(/\s+/)) {
      const cleaned = cls.trim();
      if (cleaned && /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(cleaned)) {
        dynamicClasses.add(cleaned);
      }
    }
  };

  let ast;
  try {
    ast = acorn.parse(behaviorJs, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch {
    return { dynamicClasses: [], closestSelectors: [] };
  }

  walk.simple(ast, {
    AssignmentExpression(node) {
      if (
        node.left.type === 'MemberExpression' &&
        !node.left.computed &&
        node.left.property.name === 'className'
      ) {
        if (node.right.type === 'Literal' && typeof node.right.value === 'string') {
          addClassString(node.right.value);
        } else if (node.right.type === 'TemplateLiteral') {
          for (const q of node.right.quasis) addClassString(q.value.cooked);
        }
      }
    },
    CallExpression(node) {
      if (node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      const prop = node.callee.property.name;

      // el.classList.add('a', 'b'), toggle('a'), remove('a'), replace('a', 'b')
      if (
        ['add', 'remove', 'toggle', 'replace'].includes(prop) &&
        node.callee.object.type === 'MemberExpression' &&
        !node.callee.object.computed &&
        node.callee.object.property.name === 'classList'
      ) {
        for (const arg of node.arguments) {
          if (arg.type === 'Literal' && typeof arg.value === 'string') {
            addClassString(arg.value);
          }
        }
        return;
      }

      // el.setAttribute('class', 'a b')
      if (
        prop === 'setAttribute' &&
        node.arguments[0]?.type === 'Literal' &&
        node.arguments[0].value === 'class' &&
        node.arguments[1]?.type === 'Literal' &&
        typeof node.arguments[1].value === 'string'
      ) {
        addClassString(node.arguments[1].value);
        return;
      }

      // el.closest('.product-card')
      if (
        prop === 'closest' &&
        node.arguments[0]?.type === 'Literal' &&
        typeof node.arguments[0].value === 'string'
      ) {
        const sel = node.arguments[0].value.trim();
        if (sel) closestSelectors.add(sel);
      }
    }
  });

  return {
    dynamicClasses: [...dynamicClasses],
    closestSelectors: [...closestSelectors]
  };
}

/**
 * Extracts matched CSS rules for every element in each extracted root's FULL DOM subtree
 * (plus cluster nodes), pseudo-class/state-class rules, rules matching dynamically assigned
 * JS classes, and transitively referenced :root custom properties converted to :host.
 */
export async function extractCssViaCdp(page, cdp, clusterNodes, rootNodes, dynamicClasses = [], options = {}) {
  const pageBaseUrl = options.baseUrl || (await page.evaluate(() => document.baseURI));
  const cachedStylesheets = options.cachedStylesheets instanceof Map ? options.cachedStylesheets : null;
  const cachedParsedRules = options.cachedParsedRules instanceof Map ? options.cachedParsedRules : null;
  const styleSheetsMap = new Map(); // styleSheetId -> { styleSheetId, sourceURL, cacheKey }
  let inlineSheetSeq = 0;
  if (Array.isArray(options.styleSheets)) {
    for (const sh of options.styleSheets) {
      if (sh?.styleSheetId && sh.origin !== 'user-agent') {
        const sourceURL = sh.sourceURL || '';
        const cacheKey = sourceURL ? `url:${sourceURL}` : `inline:${inlineSheetSeq++}`;
        styleSheetsMap.set(sh.styleSheetId, {
          styleSheetId: sh.styleSheetId,
          sourceURL,
          cacheKey
        });
      }
    }
  }

  const { root: docRoot } = await cdp.send('DOM.getDocument', { depth: 0 });

  // Collect unique CDP nodeIds from cluster nodes AND full descendant subtrees of each root
  const cdpNodes = []; // { nodeId, tagName, classKey, parentTag }
  const seenCdpIds = new Set();
  const listenerNodeIds = new Set();
  const tagByCdpNodeId = new Map();
  const rootPathsForSheetScan = [];
  const rootIdsForSheetScan = [];

  const getNodeAttrs = (node) => node?.attributes || node?.platformRaw?.attributes || {};
  const getNodeTag = (node) => (node?.type || node?.platformRaw?.tag || '').toLowerCase();
  const getNodePath = (node) => node?.domPath || node?.path || '';
  const getNodeEvents = (node) => node?.eventListeners || node?.signals?.events || [];
  const sortedClassKeyFromString = (raw) => {
    if (!raw || typeof raw !== 'string') return '';
    const parts = raw.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '';
    if (parts.length === 1) return parts[0];
    return [...new Set(parts)].sort().join('.');
  };
  const classKeyFromAttrArray = (attrs) => {
    if (!Array.isArray(attrs)) return '';
    for (let i = 0; i < attrs.length - 1; i += 2) {
      if (attrs[i] === 'class') return sortedClassKeyFromString(attrs[i + 1]);
    }
    return '';
  };

  const clusterNodeById = new Map();
  for (const n of clusterNodes) {
    if (n?.id) clusterNodeById.set(n.id, n);
  }

  const queryNodeId = async (node) => {
    const queries = [];
    const nodePath = getNodePath(node);
    const nodeAttrs = getNodeAttrs(node);
    // Prefer exact domPath (preserves :nth-of-type for repeated classes like li.col-xs-6 / div.page_inner)
    if (nodePath) queries.push(nodePath);
    if (nodeAttrs.id) queries.push(toSafeIdSelector(nodeAttrs.id));

    const expanded = [];
    for (const q of queries) {
      expanded.push(q);
      const sanitized = sanitizeCssSelector(q);
      if (sanitized && sanitized !== q) expanded.push(sanitized);
      const stripped = stripNumericIdsFromSelector(sanitized || q);
      if (stripped) expanded.push(stripped);
    }

    for (const q of expanded) {
      try {
        const res = await cdp.send('DOM.querySelector', {
          nodeId: docRoot.nodeId,
          selector: q
        });
        if (res?.nodeId) return res.nodeId;
      } catch {
        // Ignore invalid/unresolvable selector and try next fallback
      }
    }
    return 0;
  };

  const addCdpNode = (nodeId, tagName = '', hasListener = false, classKey = '', parentTag = '') => {
    const normTag = (tagName || '').toLowerCase();
    if (!nodeId || seenCdpIds.has(nodeId)) {
      if (hasListener && nodeId) listenerNodeIds.add(nodeId);
      return;
    }
    seenCdpIds.add(nodeId);
    if (normTag) tagByCdpNodeId.set(nodeId, normTag);
    if (hasListener) listenerNodeIds.add(nodeId);
    cdpNodes.push({
      nodeId,
      tagName: normTag,
      classKey: classKey || '',
      parentTag: (parentTag || '').toLowerCase()
    });
  };

  // Resolve cluster nodes in parallel (bounded concurrency 12)
  const resolvedCluster = await mapWithConcurrency(clusterNodes, CDP_CONCURRENCY, async (node) => {
    const nid = await queryNodeId(node);
    if (!nid) return null;
    const attrs = getNodeAttrs(node);
    const parentId = node.parentId ?? node.parent ?? null;
    const parentTag = parentId && clusterNodeById.has(parentId)
      ? getNodeTag(clusterNodeById.get(parentId))
      : '';
    return {
      nid,
      tag: getNodeTag(node),
      hasListener: getNodeEvents(node).length > 0,
      classKey: sortedClassKeyFromString(attrs.class || (Array.isArray(node.signals?.tokens) ? node.signals.tokens.join(' ') : '')),
      parentTag
    };
  });
  for (const item of resolvedCluster) {
    if (item) addCdpNode(item.nid, item.tag, item.hasListener, item.classKey, item.parentTag);
  }

  // Walk EVERY descendant inside each root's live DOM subtree with bounded parallel CDP batching
  const resolvedRoots = await mapWithConcurrency(rootNodes, CDP_CONCURRENCY, async (rootNode) => {
    const rootAttrs = getNodeAttrs(rootNode);
    const rootPath = getNodePath(rootNode);
    if (rootAttrs.id) rootIdsForSheetScan.push(rootAttrs.id);
    if (rootPath) rootPathsForSheetScan.push(rootPath);

    const rootCdpId = await queryNodeId(rootNode);
    if (!rootCdpId) return null;
    return { rootNode, rootCdpId };
  });

  for (const entry of resolvedRoots) {
    if (!entry) continue;
    const { rootNode, rootCdpId } = entry;
    const rootTag = getNodeTag(rootNode);
    const rootAttrs = getNodeAttrs(rootNode);
    addCdpNode(
      rootCdpId,
      rootTag,
      getNodeEvents(rootNode).length > 0,
      sortedClassKeyFromString(rootAttrs.class || ''),
      ''
    );

    try {
      const { nodeIds: descIds = [] } = await cdp.send('DOM.querySelectorAll', {
        nodeId: rootCdpId,
        selector: '*'
      });
      const unseenDescIds = descIds.filter((did) => !seenCdpIds.has(did));
      const described = await mapWithConcurrency(unseenDescIds, CDP_CONCURRENCY, async (did) => {
        try {
          const desc = await cdp.send('DOM.describeNode', { nodeId: did, depth: 0 });
          const n = desc?.node;
          return {
            did,
            tagName: (n?.nodeName || '').toLowerCase(),
            classKey: classKeyFromAttrArray(n?.attributes),
            parentId: n?.parentId || 0
          };
        } catch {
          return { did, tagName: '', classKey: '', parentId: 0 };
        }
      });
      // Populate tagByCdpNodeId first so parentTag lookup works regardless of order
      for (const d of described) {
        if (d.tagName) tagByCdpNodeId.set(d.did, d.tagName);
      }
      for (const d of described) {
        const parentTag = (d.parentId && tagByCdpNodeId.get(d.parentId)) || rootTag || '';
        addCdpNode(d.did, d.tagName, false, d.classKey, parentTag);
      }
    } catch {
      // ignore if subtree traversal fails
    }
  }

  // Deduplicate elements sharing exact tag + sorted class list + parent tag inside the cluster
  // before querying CSS.getMatchedStylesForNode so repeated cards never fetch identical CSS 20x.
  const dedupedCdpNodes = [];
  const seenStyleSigs = new Set();
  let skippedDuplicateStyleNodes = 0;

  for (const item of cdpNodes) {
    const sig = `${item.tagName}|${item.classKey}|${item.parentTag}`;
    if (seenStyleSigs.has(sig)) {
      skippedDuplicateStyleNodes += 1;
      continue;
    }
    seenStyleSigs.add(sig);
    dedupedCdpNodes.push(item);
  }

  const ruleMap = new Map(); // normalizedKey -> formatted rule block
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

  const recordRule = (selector, cssText, mediaText = null) => {
    if (!selector || !cssText || !cssText.trim()) return;
    collectCustomProps(cssText);
    collectVarRefs(cssText);

    // Strip custom-property-only :root declarations since referenced ones emit in :host
    if (/^\s*:root\s*$/.test(selector)) return;

    const key = buildRuleDedupeKey(selector, cssText, mediaText);
    if (!ruleMap.has(key)) {
      const formatted = formatCssRule(selector, cssText, mediaText);
      if (formatted) ruleMap.set(key, formatted);
    }
  };

  const recordMatchedRule = (ruleMatch, mediaFallback = null) => {
    const rule = ruleMatch?.rule;
    if (!rule || rule.origin === 'user-agent') return;
    if (rule.styleSheetId && !styleSheetsMap.has(rule.styleSheetId)) {
      styleSheetsMap.set(rule.styleSheetId, {
        styleSheetId: rule.styleSheetId,
        sourceURL: ''
      });
    }
    const selector = rule.selectorList?.text;
    const rawCssText = rule.style?.cssText;
    const sheetUrl = (rule.styleSheetId && styleSheetsMap.get(rule.styleSheetId)?.sourceURL) || pageBaseUrl;
    const cssText = absolutizeCssUrls(rawCssText, sheetUrl);
    const mediaText =
      mediaFallback ||
      (Array.isArray(rule.media) && rule.media.length > 0
        ? rule.media.map((m) => m.text).filter(Boolean).join(', ')
        : null);
    recordRule(selector, cssText, mediaText);
  };

  // Fetch matched styles for deduplicated nodes in bounded parallel batches (12 at a time)
  const matchedResults = await mapWithConcurrency(
    dedupedCdpNodes,
    CDP_CONCURRENCY,
    async ({ nodeId: cdpNodeId, tagName }) => {
      try {
        const matched = await cdp.send('CSS.getMatchedStylesForNode', { nodeId: cdpNodeId });
        return { cdpNodeId, tagName, matched };
      } catch {
        return null;
      }
    }
  );

  const interactiveForPseudo = [];
  for (const entry of matchedResults) {
    if (!entry) continue;
    const { cdpNodeId, tagName, matched } = entry;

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
        if (rule.styleSheetId && !styleSheetsMap.has(rule.styleSheetId)) {
          styleSheetsMap.set(rule.styleSheetId, {
            styleSheetId: rule.styleSheetId,
            sourceURL: '',
            cacheKey: `inline:${inlineSheetSeq++}`
          });
        }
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

    if (['a', 'button', 'input', 'select', 'textarea'].includes(tagName) || listenerNodeIds.has(cdpNodeId)) {
      interactiveForPseudo.push(cdpNodeId);
    }
  }

  // Capture :hover / :focus / :active rules in bounded parallel batches across interactive signatures
  await mapWithConcurrency(interactiveForPseudo, CDP_CONCURRENCY, async (cdpNodeId) => {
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
  });

  // Fetch raw stylesheet text via CDP CSS.getStyleSheetText in parallel (12 at a time),
  // reusing cached stylesheet strings & parsed rules when present in the URL LRU cache.
  const dynClassPatterns = dynamicClasses.map((cls) => ({
    cls,
    re: new RegExp(`\\.${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`)
  }));

  const candidateStateRules = []; // { selector, cssText, mediaText, strippedParts }
  const selectorsToCheck = new Set();

  const sheetEntries = await mapWithConcurrency(
    [...styleSheetsMap.values()],
    CDP_CONCURRENCY,
    async (sheet) => {
      const sheetKey = sheet.cacheKey || (sheet.sourceURL ? `url:${sheet.sourceURL}` : sheet.styleSheetId);
      if (cachedParsedRules && sheet.sourceURL && cachedParsedRules.has(sheetKey)) {
        return { sheet, parsedRules: cachedParsedRules.get(sheetKey) };
      }

      let sheetText = '';
      if (cachedStylesheets && sheet.sourceURL && cachedStylesheets.has(sheetKey)) {
        sheetText = cachedStylesheets.get(sheetKey);
      } else {
        try {
          const res = await cdp.send('CSS.getStyleSheetText', { styleSheetId: sheet.styleSheetId });
          sheetText = res?.text || '';
          if (cachedStylesheets && sheet.sourceURL && sheetText) {
            cachedStylesheets.set(sheetKey, sheetText);
          }
        } catch {
          // Skip unreadable/detached stylesheets without throwing
          return null;
        }
      }
      if (!sheetText) return null;

      const parsedRules = parseCssRulesFromText(sheetText);
      if (cachedParsedRules && sheet.sourceURL) {
        cachedParsedRules.set(sheetKey, parsedRules);
      }
      return { sheet, parsedRules };
    }
  );

  for (const item of sheetEntries) {
    if (!item) continue;
    const { sheet, parsedRules } = item;
    const sheetBaseUrl = sheet.sourceURL || pageBaseUrl;

    for (const rule of parsedRules) {
      const sel = rule.selector || '';
      if (!sel || !rule.cssText) continue;

      const resolvedCssText = absolutizeCssUrls(rule.cssText, sheetBaseUrl);

      if (/^\s*:root\s*$/.test(sel)) {
        collectCustomProps(resolvedCssText);
        continue;
      }

      // Always include rules matching classes assigned dynamically inside behavior.js
      if (dynClassPatterns.some((p) => p.re.test(sel))) {
        recordRule(sel, resolvedCssText, rule.mediaText);
        continue;
      }

      // Queue pseudo-class / dynamic state-class rules to verify against live root subtrees
      const hasPseudo = PSEUDO_STATE_RE.test(sel);
      PSEUDO_STATE_RE.lastIndex = 0;
      const hasStateClass = STATE_CLASS_RE.test(sel);
      STATE_CLASS_RE.lastIndex = 0;
      if (!hasPseudo && !hasStateClass) continue;

      const stripped = sel.replace(PSEUDO_STATE_RE, '').replace(STATE_CLASS_RE, '').trim();
      PSEUDO_STATE_RE.lastIndex = 0;
      STATE_CLASS_RE.lastIndex = 0;
      if (!stripped) continue;

      const strippedParts = stripped
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      if (strippedParts.length === 0) continue;

      for (const part of strippedParts) selectorsToCheck.add(part);
      candidateStateRules.push({
        selector: sel,
        cssText: resolvedCssText,
        mediaText: rule.mediaText,
        strippedParts
      });
    }
  }

  // Batch-match stripped selectors against live root subtrees in page JS (never touches document.styleSheets)
  if (candidateStateRules.length > 0 && selectorsToCheck.size > 0) {
    const matchedSelectorSet = new Set(
      await page.evaluate(
        ({ rootPaths, rootIds, candidates }) => {
          const knownPseudoRe = /^:(?:not|is|where|has|nth-child|nth-last-child|nth-of-type|nth-last-of-type|first-child|last-child|only-child|first-of-type|last-of-type|only-of-type|hover|focus|focus-visible|focus-within|active|visited|link|checked|disabled|enabled|empty|root|target|placeholder-shown|required|optional|valid|invalid|read-only|read-write|before|after)\b/i;
          const sanitizeSel = (sel) =>
            String(sel || '')
              .replace(/(\.[A-Za-z0-9_:\\/-]*)\[([^\]=]+)\]/g, (full, prefix, inner) => {
                if (/^(disabled|checked|hidden|selected|open|required|readonly|multiple|href|src|type|role|id|name|value|aria-|data-)/i.test(inner)) return full;
                return `${prefix}\\[${inner.replace(/([#:.\/()!%,])/g, '\\$1')}\\]`;
              })
              .replace(/(\[[^\]]*\]|"(?:\\.|[^"])*"|'(?:\\.|[^'])*')|([#.])((?:\\.|[^\s>+~.#[\],])+)/g, (full, qa, sigil, tok) => {
              if (qa) return qa;
              if (sigil === '#') {
                const raw = tok.replace(/\\(.)/g, '$1');
                if (/^\d/.test(raw) || /[^A-Za-z0-9_-]/.test(raw)) {
                  return `[id="${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
                }
                return `#${CSS.escape(raw)}`;
              }
              let clsPart = tok;
              let pseudo = '';
              let idx = tok.indexOf(':');
              while (idx !== -1) {
                const cand = tok.slice(idx);
                if (knownPseudoRe.test(cand)) {
                  clsPart = tok.slice(0, idx);
                  pseudo = cand;
                  break;
                }
                idx = tok.indexOf(':', idx + 1);
              }
              return `.${CSS.escape(clsPart.replace(/\\(.)/g, '$1'))}${pseudo}`;
            });
          const stripNumIds = (sel) => {
            const s = String(sel || '')
              .replace(/\[id=["']?\d[^"'\]]*["']?\]/gi, '')
              .replace(/#\d[^\s>+~.:[\],]*/g, '')
              .replace(/\s*>\s*>\s*/g, ' > ')
              .replace(/^\s*>\s*|\s*>\s*$/g, '')
              .replace(/\s{2,}/g, ' ')
              .trim();
            return s === String(sel || '').trim() ? '' : s;
          };
          const safeQuerySelector = (root, sel) => {
            if (!root || !sel) return null;
            let el = null;
            try { el = root.querySelector(sel); } catch { el = null; }
            if (el) return el;
            const san = sanitizeSel(sel);
            if (san && san !== sel) {
              try { el = root.querySelector(san); } catch { el = null; }
              if (el) return el;
            }
            const stripped = stripNumIds(san || sel);
            if (stripped) {
              try { el = root.querySelector(stripped); } catch { el = null; }
            }
            return el;
          };

          const targetEls = new Set();
          const addSubtree = (el) => {
            if (!el) return;
            targetEls.add(el);
            el.querySelectorAll('*').forEach((desc) => targetEls.add(desc));
          };
          for (const id of rootIds) addSubtree(document.getElementById(id));
          for (const p of rootPaths) {
            addSubtree(safeQuerySelector(document, p));
          }

          const hits = [];
          for (const cand of candidates) {
            let matched = false;
            for (const el of targetEls) {
              try {
                if (el.matches(cand)) {
                  matched = true;
                  break;
                }
              } catch {
                // ignore unsupported selector
              }
            }
            if (matched) hits.push(cand);
          }
          return hits;
        },
        {
          rootPaths: rootPathsForSheetScan,
          rootIds: rootIdsForSheetScan,
          candidates: [...selectorsToCheck]
        }
      )
    );

    for (const rule of candidateStateRules) {
      if (rule.strippedParts.some((part) => matchedSelectorSet.has(part))) {
        recordRule(rule.selector, rule.cssText, rule.mediaText);
      }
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

  // Build final styles.css with :host custom properties + base reset + shim helper + matched rules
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
    `[data-stratum-shim="true"] {\n  display: contents;\n}`,
    ...ruleMap.values()
  ];

  return {
    css: sections.join('\n\n') + '\n',
    ruleCount: ruleMap.size,
    customPropertyCount: resolvedVars.size,
    resolvedNodeCount: cdpNodes.length,
    queriedStyleNodeCount: dedupedCdpNodes.length,
    dedupedStyleNodeCount: skippedDuplicateStyleNodes,
    dynamicClassesMatched: dynamicClasses
  };
}

/**
 * Single page.evaluate() CSS matcher over readable document.styleSheets rules
 * against deduplicated cluster subtree elements (tag + sorted classes + parent tag).
 * Reports unreadableSheetCount so caller falls back to CDP only for cross-origin sheets.
 */
async function extractCssInPage(page, clusterNodes, rootNodes, dynamicClasses = [], options = {}) {
  const rootDescriptors = rootNodes.map((n) => ({
    id: n?.attributes?.id || n?.platformRaw?.attributes?.id || null,
    domPath: n?.domPath || n?.path || ''
  }));
  const baseUrlOverride = options.baseUrl || null;

  return page.evaluate(
    ({ roots, dynClasses, baseOverride }) => {
      const baseHref = baseOverride || document.baseURI;
      const PSEUDO_RE = /:(hover|focus-visible|focus-within|focus|active)\b/gi;
      const VAR_RE = /var\(\s*(--[A-Za-z0-9_-]+)/g;
      const PROP_RE = /(--[A-Za-z0-9_-]+)\s*:\s*([^;]+)/g;
      const safeIdSel = (id) => {
        const raw = String(id || '').trim();
        if (!raw) return '';
        if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(raw)) return `#${raw}`;
        return `[id="${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
      };

      const absolutizeUrls = (cssText, sheetBase) => {
        if (!cssText || !/^https?:\/\//i.test(sheetBase || '')) return cssText;
        return cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, quote, rawUrl) => {
          const t = rawUrl.trim();
          if (!t || /^(data:|blob:|about:|#|https?:)/i.test(t)) return full;
          try {
            return `url(${quote || '"'}${new URL(t, sheetBase).href}${quote || '"'})`;
          } catch {
            return full;
          }
        });
      };

      // Locate live root elements safely (supports IDs with `:`, `?`, etc.)
      const liveRoots = [];
      for (const r of roots) {
        let el = null;
        if (r.id) {
          el = document.getElementById(r.id);
          if (!el) {
            try { el = document.querySelector(safeIdSel(r.id)); } catch {}
          }
        }
        if (!el && r.domPath) {
          try { el = document.querySelector(r.domPath); } catch {}
        }
        if (el && !liveRoots.includes(el)) liveRoots.push(el);
      }

      // Deduplicate elements sharing exact tag + sorted class list + parent tag
      const uniqueEls = [];
      const seenSigs = new Set();
      let totalNodes = 0;
      const pushEl = (el) => {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
        totalNodes += 1;
        const tag = el.tagName.toLowerCase();
        const cls = (el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).sort().join('.');
        const pTag = el.parentElement ? el.parentElement.tagName.toLowerCase() : '';
        const sig = `${tag}|${cls}|${pTag}`;
        if (seenSigs.has(sig)) return;
        seenSigs.add(sig);
        uniqueEls.push(el);
      };
      for (const root of liveRoots) {
        pushEl(root);
        root.querySelectorAll('*').forEach(pushEl);
      }

      const dynPatterns = (dynClasses || []).map((cls) => new RegExp(`\\.${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`));
      const customPropDefs = new Map();
      const referencedVars = new Set();
      const inheritedBase = new Map();
      const rules = [];
      const seenRuleKeys = new Set();
      let unreadableSheetCount = 0;

      const collectVars = (text) => {
        if (!text) return;
        let m;
        PROP_RE.lastIndex = 0;
        while ((m = PROP_RE.exec(text)) !== null) {
          if (!customPropDefs.has(m[1])) customPropDefs.set(m[1], m[2].trim());
        }
        VAR_RE.lastIndex = 0;
        while ((m = VAR_RE.exec(text)) !== null) {
          referencedVars.add(m[1]);
        }
      };

      const walkCssRules = (cssRuleList, mediaText, sheetBase) => {
        for (const rule of cssRuleList) {
          if (rule.type === CSSRule.MEDIA_RULE) {
            const cond = rule.conditionText || rule.media?.mediaText || '';
            walkCssRules(rule.cssRules, mediaText ? `${mediaText} and ${cond}` : cond, sheetBase);
            continue;
          }
          if (rule.type !== CSSRule.STYLE_RULE) continue;
          const sel = rule.selectorText || '';
          const rawBody = rule.style?.cssText || '';
          if (!sel || !rawBody.trim()) continue;
          const cssText = absolutizeUrls(rawBody, sheetBase);

          if (/^\s*:root\s*$/.test(sel)) {
            collectVars(cssText);
            continue;
          }
          if (/(^|,)\s*(html|body)\s*(,|$)/.test(sel)) {
            for (const d of cssText.split(';')) {
              const idx = d.indexOf(':');
              if (idx === -1) continue;
              const p = d.slice(0, idx).trim().toLowerCase();
              const v = d.slice(idx + 1).trim();
              if (v && !inheritedBase.has(p) && ['font-family', 'color', 'line-height', 'font-size'].includes(p)) {
                inheritedBase.set(p, v);
              }
            }
          }

          let matched = dynPatterns.some((re) => re.test(sel));
          if (!matched) {
            const stripped = sel.replace(PSEUDO_RE, '').trim();
            PSEUDO_RE.lastIndex = 0;
            const parts = stripped.split(',').map((p) => p.trim()).filter(Boolean);
            for (const part of parts) {
              if (matched) break;
              for (const el of uniqueEls) {
                try {
                  if (el.matches(part)) { matched = true; break; }
                } catch {}
              }
            }
          }
          if (!matched) continue;

          collectVars(cssText);
          const cleanSel = sel.replace(/(^|[\s,])\s*:root(?=[\s,:{.#[>~+]|$)/g, '$1:host');
          const key = `${mediaText || ''}|${cleanSel}|${cssText}`;
          if (seenRuleKeys.has(key)) continue;
          seenRuleKeys.add(key);

          const bodyLines = cssText
            .split(';')
            .map((l) => l.trim())
            .filter(Boolean)
            .map((l) => `  ${l};`)
            .join('\n');
          if (!bodyLines) continue;
          const block = `${cleanSel} {\n${bodyLines}\n}`;
          rules.push(mediaText ? `@media ${mediaText} {\n${block.replace(/^/gm, '  ')}\n}` : block);
        }
      };

      for (const sheet of Array.from(document.styleSheets)) {
        try {
          const cssRules = sheet.cssRules;
          if (cssRules) walkCssRules(cssRules, null, sheet.href || baseHref);
        } catch {
          unreadableSheetCount += 1;
        }
      }

      // Inline styles on cluster elements (collect custom property refs)
      for (const el of uniqueEls) {
        const inlineCss = el.getAttribute('style');
        if (inlineCss) collectVars(inlineCss);
      }

      // Transitive custom properties closure -> :host
      const resolvedVars = [];
      const queue = [...referencedVars];
      const seenVars = new Set();
      while (queue.length > 0) {
        const name = queue.shift();
        if (seenVars.has(name)) continue;
        seenVars.add(name);
        if (!customPropDefs.has(name)) continue;
        const val = customPropDefs.get(name);
        resolvedVars.push([name, val]);
        let m;
        VAR_RE.lastIndex = 0;
        while ((m = VAR_RE.exec(val)) !== null) {
          if (!seenVars.has(m[1])) queue.push(m[1]);
        }
      }

      const hostLines = ['  display: block;', '  box-sizing: border-box;'];
      for (const [p, v] of inheritedBase.entries()) hostLines.push(`  ${p}: ${v};`);
      for (const [n, v] of resolvedVars) hostLines.push(`  ${n}: ${v};`);

      const sections = [
        `/* Extracted by Stratum staticExtractor in-page matcher (${rules.length} rules, ${resolvedVars.length} custom properties) */`,
        `:host {\n${hostLines.join('\n')}\n}`,
        `*, *::before, *::after {\n  box-sizing: border-box;\n}`,
        `[data-stratum-shim="true"] {\n  display: contents;\n}`,
        ...rules
      ];

      return {
        css: sections.join('\n\n') + '\n',
        ruleCount: rules.length,
        customPropertyCount: resolvedVars.length,
        resolvedNodeCount: totalNodes,
        queriedStyleNodeCount: uniqueEls.length,
        dedupedStyleNodeCount: Math.max(0, totalNodes - uniqueEls.length),
        unreadableSheetCount,
        dynamicClassesMatched: dynClasses || []
      };
    },
    { roots: rootDescriptors, dynClasses: dynamicClasses, baseOverride: baseUrlOverride }
  );
}

/**
 * Serializes top-level cluster root element HTML cleanly from the live page,
 * stripping <script>/<style>/<noscript> tags, absolutizing relative URLs for remote sources,
 * and wrapping roots in minimal data-stratum-shim containers when behavior.js queries
 * cross-cluster ancestors via .closest('<selector>').
 */
async function extractRootMarkup(page, rootNodes, isRemote, closestSelectors = [], explicitBaseUrl = null) {
  const descriptors = rootNodes.map((n) => ({
    id: n.attributes?.id || n.platformRaw?.attributes?.id || null,
    domPath: n.domPath || n.path || '',
    fallbackTag: n.type || n.platformRaw?.tag || 'div'
  }));

  const { htmlParts, shimCount } = await page.evaluate(
    ({ roots, resolveRelative, closestSels, baseOverride }) => {
      const baseHref = baseOverride || document.baseURI;
      const liveRoots = [];

      function absolutize(raw) {
        if (!raw) return raw;
        const trimmed = raw.trim();
        if (
          !trimmed ||
          trimmed.startsWith('#') ||
          trimmed.startsWith('data:') ||
          trimmed.startsWith('blob:') ||
          trimmed.startsWith('about:') ||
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

      function absolutizeSrcset(rawSrcset) {
        if (!rawSrcset) return rawSrcset;
        return rawSrcset
          .split(',')
          .map((entry) => {
            const parts = entry.trim().split(/\s+/);
            if (parts.length === 0 || !parts[0]) return entry;
            parts[0] = absolutize(parts[0]);
            return parts.join(' ');
          })
          .join(', ');
      }

      function absolutizeInlineStyleUrls(rawStyle) {
        if (!rawStyle || !/url\(/i.test(rawStyle)) return rawStyle;
        return rawStyle.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, quote, url) => {
          const abs = absolutize(url);
          if (abs === url) return full;
          return `url(${quote || '"'}${abs}${quote || '"'})`;
        });
      }

      const knownPseudoRe = /^:(?:not|is|where|has|nth-child|nth-last-child|nth-of-type|nth-last-of-type|first-child|last-child|only-child|first-of-type|last-of-type|only-of-type|hover|focus|focus-visible|focus-within|active|visited|link|checked|disabled|enabled|empty|root|target|placeholder-shown|required|optional|valid|invalid|read-only|read-write|before|after)\b/i;
      const sanitizeSel = (sel) =>
        String(sel || '')
          .replace(/(\.[A-Za-z0-9_:\\/-]*)\[([^\]=]+)\]/g, (full, prefix, inner) => {
            if (/^(disabled|checked|hidden|selected|open|required|readonly|multiple|href|src|type|role|id|name|value|aria-|data-)/i.test(inner)) return full;
            return `${prefix}\\[${inner.replace(/([#:.\/()!%,])/g, '\\$1')}\\]`;
          })
          .replace(/(\[[^\]]*\]|"(?:\\.|[^"])*"|'(?:\\.|[^'])*')|([#.])((?:\\.|[^\s>+~.#[\],])+)/g, (full, qa, sigil, tok) => {
          if (qa) return qa;
          if (sigil === '#') {
            const raw = tok.replace(/\\(.)/g, '$1');
            if (/^\d/.test(raw) || /[^A-Za-z0-9_-]/.test(raw)) {
              return `[id="${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
            }
            return `#${CSS.escape(raw)}`;
          }
          let clsPart = tok;
          let pseudo = '';
          let idx = tok.indexOf(':');
          while (idx !== -1) {
            const cand = tok.slice(idx);
            if (knownPseudoRe.test(cand)) {
              clsPart = tok.slice(0, idx);
              pseudo = cand;
              break;
            }
            idx = tok.indexOf(':', idx + 1);
          }
          return `.${CSS.escape(clsPart.replace(/\\(.)/g, '$1'))}${pseudo}`;
        });
      const stripNumIds = (sel) => {
        const s = String(sel || '')
          .replace(/\[id=["']?\d[^"'\]]*["']?\]/gi, '')
          .replace(/#\d[^\s>+~.:[\],]*/g, '')
          .replace(/\s*>\s*>\s*/g, ' > ')
          .replace(/^\s*>\s*|\s*>\s*$/g, '')
          .replace(/\s{2,}/g, ' ')
          .trim();
        return s === String(sel || '').trim() ? '' : s;
      };
      const safeQuerySelector = (root, sel) => {
        if (!root || !sel) return null;
        let el = null;
        try { el = root.querySelector(sel); } catch { el = null; }
        if (el) return el;
        const san = sanitizeSel(sel);
        if (san && san !== sel) {
          try { el = root.querySelector(san); } catch { el = null; }
          if (el) return el;
        }
        const stripped = stripNumIds(san || sel);
        if (stripped) {
          try { el = root.querySelector(stripped); } catch { el = null; }
        }
        return el;
      };

      for (const desc of roots) {
        let el = null;
        // Prefer exact domPath (with :nth-of-type) so repeated classes match the exact cluster node
        if (desc.domPath) {
          el = safeQuerySelector(document, desc.domPath);
        }
        if (!el && desc.id) {
          el = document.getElementById(desc.id);
        }
        if (el) liveRoots.push(el);
      }

      // Avoid split form markup: if any root or descendant is a form control whose enclosing
      // <form> is not already inside liveRoots, promote that wrapping <form> into liveRoots.
      const formControlSelector = 'button, input, select, textarea';
      const promotedRoots = [];
      for (const el of liveRoots) {
        let target = el;
        const controls = [];
        if (el.matches && el.matches(formControlSelector)) controls.push(el);
        if (el.querySelectorAll) {
          el.querySelectorAll(formControlSelector).forEach((c) => controls.push(c));
        }
        for (const ctrl of controls) {
          const form = ctrl.closest('form');
          if (form && !liveRoots.some((r) => r === form || r.contains(form)) && !promotedRoots.includes(form)) {
            target = form;
            break;
          }
        }
        if (!promotedRoots.includes(target)) {
          promotedRoots.push(target);
        }
      }
      const dedupedRoots = promotedRoots.filter(
        (cand, idx) => !promotedRoots.some((other, oIdx) => oIdx !== idx && other.contains(cand))
      );
      liveRoots.length = 0;
      liveRoots.push(...dedupedRoots);

      const isInsideAnyRoot = (candidate) =>
        liveRoots.some((r) => r === candidate || r.contains(candidate));

      function buildShimElement(ancestor, selector) {
        // Use explicit tag name if selector requires one (e.g. article.product-card); otherwise div
        const tagMatch = selector.trim().match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
        const tagName = tagMatch ? tagMatch[1].toLowerCase() : 'div';
        const shim = document.createElement(tagName);

        // Preserve classes from the live ancestor (always covering any selector classes)
        const cls = ancestor.getAttribute('class');
        if (cls && cls.trim()) {
          shim.setAttribute('class', cls.trim());
        }

        // Preserve ID only if the .closest() selector explicitly targets #id
        const idMatch = selector.match(/#([A-Za-z0-9_-]+)/);
        if (idMatch && ancestor.id === idMatch[1]) {
          shim.setAttribute('id', ancestor.id);
        }

        shim.setAttribute('data-stratum-shim', 'true');

        // Copy all data-* attributes from the cross-cluster ancestor
        for (const attr of ancestor.attributes) {
          if (attr.name.startsWith('data-') && attr.name !== 'data-stratum-shim') {
            shim.setAttribute(attr.name, attr.value);
          }
        }

        return shim;
      }

      const results = [];
      let totalShims = 0;

      for (const el of liveRoots) {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('script, style, noscript').forEach((bad) => bad.remove());

        if (resolveRelative) {
          for (const node of [clone, ...clone.querySelectorAll('[src], [srcset], [href], [xlink\\:href], [style]')]) {
            if (node.hasAttribute('src')) {
              node.setAttribute('src', absolutize(node.getAttribute('src')));
            }
            if (node.hasAttribute('srcset')) {
              node.setAttribute('srcset', absolutizeSrcset(node.getAttribute('srcset')));
            }
            if (
              node.hasAttribute('href') &&
              ['a', 'area', 'use'].includes(node.tagName.toLowerCase())
            ) {
              node.setAttribute('href', absolutize(node.getAttribute('href')));
            }
            if (node.hasAttribute('xlink:href')) {
              node.setAttribute('xlink:href', absolutize(node.getAttribute('xlink:href')));
            }
            if (node.hasAttribute('style')) {
              node.setAttribute('style', absolutizeInlineStyleUrls(node.getAttribute('style')));
            }
          }
        }

        // Find unique cross-cluster ancestors matched by .closest('<selector>') calls
        const matchedAncestors = [];
        const seenAnc = new Set();
        for (const sel of closestSels) {
          try {
            // Check both the root element and descendants inside the root
            const candidates = [el, ...el.querySelectorAll('*')];
            for (const item of candidates) {
              const anc = item.closest(sel);
              if (anc && !isInsideAnyRoot(anc) && !seenAnc.has(anc)) {
                seenAnc.add(anc);
                matchedAncestors.push({ anc, sel });
              }
            }
          } catch {
            // Ignore invalid selector
          }
        }

        // Sort innermost ancestor first so wrapping preserves real DOM nesting order
        matchedAncestors.sort((a, b) => (a.anc.contains(b.anc) ? 1 : -1));

        let wrapped = clone;
        for (const { anc, sel } of matchedAncestors) {
          const shim = buildShimElement(anc, sel);
          shim.appendChild(wrapped);
          wrapped = shim;
          totalShims += 1;
        }

        results.push(wrapped.outerHTML);
      }
      return { htmlParts: results, shimCount: totalShims };
    },
    { roots: descriptors, resolveRelative: isRemote, closestSels: closestSelectors, baseOverride: isRemote ? explicitBaseUrl : null }
  );

  return {
    markup: htmlParts.join('\n\n') + '\n',
    shimCount
  };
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

function isSingleDomLookupCall(expr) {
  if (!expr || expr.type !== 'CallExpression') return false;
  if (expr.callee.type !== 'MemberExpression' || expr.callee.computed) return false;
  const method = expr.callee.property.name;
  return method === 'getElementById' || method === 'querySelector';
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

function collectFreeIdentifiers(rootNode) {
  const freeRefs = new Set();

  const isBound = (name, scopes) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      if (scopes[i].has(name)) return true;
    }
    return false;
  };

  const addRef = (name, scopes) => {
    if (name && !isBound(name, scopes)) freeRefs.add(name);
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

  const visitFn = (node, scopes, c) => {
    const fnScope = new Set();
    if (node.type === 'FunctionExpression' && node.id?.name) fnScope.add(node.id.name);
    for (const param of node.params || []) collectPatternNames(param, fnScope);
    if (node.body && node.body.type === 'BlockStatement') {
      collectHoistedVars(node.body, fnScope);
      for (const inner of node.body.body) {
        if (inner.type === 'FunctionDeclaration' && inner.id?.name) fnScope.add(inner.id.name);
      }
    }
    const nextScopes = [...scopes, fnScope];
    for (const param of node.params || []) visitDefaultExprs(param, nextScopes, c);
    if (node.body) c(node.body, nextScopes);
  };

  walk.recursive(rootNode, [], {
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
    FunctionDeclaration: visitFn,
    FunctionExpression: visitFn,
    ArrowFunctionExpression: visitFn,
    ClassDeclaration(node, scopes, c) {
      if (node.superClass) c(node.superClass, scopes);
      c(node.body, scopes);
    },
    ClassExpression(node, scopes, c) {
      if (node.superClass) c(node.superClass, scopes);
      const clsScope = node.id?.name ? new Set([node.id.name]) : new Set();
      c(node.body, [...scopes, clsScope]);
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
  });

  return freeRefs;
}

/**
 * Slices cluster-relevant JS statements (state variables, DOM bindings, helper functions,
 * and addEventListener blocks) from inline + same-origin external scripts using Acorn,
 * rewriting document.getElementById / document.querySelector / document.querySelectorAll
 * to target shadowRoot.
 */
function sliceBehaviorJs(scripts, clusterIds, clusterClasses, clusterNodes) {
  const localClusterClasses = new Set(clusterClasses);
  const clusterNodeIdsByClass = new Map();
  for (const n of clusterNodes) {
    const tokens = n.signals?.tokens || (n.attributes?.class || n.platformRaw?.attributes?.class || '').split(/\s+/).filter(Boolean);
    for (const c of tokens) {
      clusterNodeIdsByClass.set(c, (clusterNodeIdsByClass.get(c) || 0) + 1);
    }
  }

  const slicedBlocks = [];
  let matchedStatements = 0;

  for (const script of scripts) {
    let ast = script.ast || null;
    if (!ast) {
      try {
        ast = parseScriptAst(script.code);
        script.ast = ast;
      } catch {
        continue;
      }
    }

    const body = ast.body || [];
    if (body.length === 0) continue;

    try {
    // Classify every top-level statement using scope-aware free identifiers
    const metaList = body.map((stmt, idx) => {
      const definedVars = new Set();
      let isDeclarationStmt = false;
      let isDomBinding = false;
      let isSingleDomBinding = false;
      let isStateVar = false;
      let isFunctionDef = false;
      let isListenerStmt = false;
      let touchesClusterSelector = false;
      let isDocumentListener = false;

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
            const sel = extractDomLookupFromExpr(decl.init);
            if (sel) {
              isDomBinding = true;
              if (isSingleDomLookupCall(decl.init)) isSingleDomBinding = true;
              if (selectorMatchesCluster(sel, clusterIds, localClusterClasses)) {
                touchesClusterSelector = true;
              }
            } else if (
              decl.init.type === 'FunctionExpression' ||
              decl.init.type === 'ArrowFunctionExpression'
            ) {
              isFunctionDef = true;
            } else {
              isStateVar = true;
            }
          }
        }
      }

      const referencedVars = collectFreeIdentifiers(stmt);
      for (const v of definedVars) referencedVars.delete(v);

      walk.simple(stmt, {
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
        referencedVars,
        isDeclarationStmt,
        isDomBinding,
        isSingleDomBinding,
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
    const singleDomVars = new Set();
    const crossClusterDomVars = new Set();

    for (const m of metaList) {
      if (m.isSingleDomBinding) {
        for (const v of m.definedVars) singleDomVars.add(v);
      }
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

    // Fixed-point transitive dependency closure: pull in matching top-level
    // VariableDeclaration, FunctionDeclaration, and ClassDeclaration nodes until settled,
    // plus document/window listeners touching kept state/functions.
    let changed = true;
    while (changed) {
      changed = false;
      const neededVars = new Set();
      for (const idx of selected) {
        for (const v of metaList[idx].referencedVars) {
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

    for (const idx of selected) {
      const m = metaList[idx];
      if (m.isSingleDomBinding && !m.touchesClusterSelector) {
        for (const v of m.definedVars) crossClusterDomVars.add(v);
      }
    }

    // Slice selected statements in original source order and rewrite document DOM queries -> shadowRoot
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

      // Guard nested statements that dereference cross-cluster single-element DOM bindings
      if (crossClusterDomVars.size > 0) {
        walk.simple(m.stmt, {
          BlockStatement(blockNode) {
            for (const inner of blockNode.body || []) {
              if (inner.type !== 'ExpressionStatement') continue;
              let hit = null;
              walk.simple(inner.expression, {
                MemberExpression(me) {
                  if (!hit && me.object.type === 'Identifier' && crossClusterDomVars.has(me.object.name)) {
                    hit = me.object.name;
                  }
                }
              });
              if (hit) {
                let innerSrc = script.code.slice(inner.start, inner.end);
                const innerOffset = inner.start;
                const innerReps = [];
                walk.simple(inner, {
                  CallExpression(cn) {
                    if (
                      cn.callee.type === 'MemberExpression' &&
                      !cn.callee.computed &&
                      cn.callee.object.type === 'Identifier' &&
                      cn.callee.object.name === 'document' &&
                      ['getElementById', 'querySelector', 'querySelectorAll'].includes(cn.callee.property.name)
                    ) {
                      innerReps.push({
                        start: cn.callee.object.start - innerOffset,
                        end: cn.callee.object.end - innerOffset,
                        text: 'shadowRoot'
                      });
                    }
                  }
                });
                innerReps.sort((a, b) => b.start - a.start);
                for (const ir of innerReps) {
                  innerSrc = innerSrc.slice(0, ir.start) + ir.text + innerSrc.slice(ir.end);
                }
                replacements.push({
                  start: inner.start - baseOffset,
                  end: inner.end - baseOffset,
                  text: `if (${hit}) { ${innerSrc} }`
                });
              }
            }
          }
        });
      }

      // Apply reverse-sorted non-overlapping replacements so offsets stay valid
      replacements.sort((a, b) => b.start - a.start || b.end - a.end);
      const applied = [];
      for (const rep of replacements) {
        if (applied.some((prev) => rep.start < prev.end && rep.end > prev.start)) continue;
        slice = slice.slice(0, rep.start) + rep.text + slice.slice(rep.end);
        applied.push(rep);
      }

      // Guard top-level direct `.addEventListener(` / member access on cross-cluster or single-element DOM bindings
      if (!m.isDocumentListener && m.stmt.type === 'ExpressionStatement') {
        const expr = m.stmt.expression;
        if (
          expr.type === 'CallExpression' &&
          expr.callee.type === 'MemberExpression' &&
          expr.callee.object.type === 'Identifier'
        ) {
          const objName = expr.callee.object.name;
          if (
            (m.isListenerStmt && singleDomVars.has(objName)) ||
            crossClusterDomVars.has(objName)
          ) {
            slice = `if (${objName}) { ${slice} }`;
          }
        } else if (
          expr.type === 'AssignmentExpression' &&
          expr.left.type === 'MemberExpression' &&
          expr.left.object.type === 'Identifier' &&
          crossClusterDomVars.has(expr.left.object.name)
        ) {
          slice = `if (${expr.left.object.name}) { ${slice} }`;
        }
      }

      rewrittenStmts.push(slice);
      matchedStatements += 1;
    }

    slicedBlocks.push(
      `// Sliced from ${script.label}\n${rewrittenStmts.join('\n\n')}`
    );
    } catch (err) {
      console.warn(`Warning: skipped JS slicing for ${script.label} (${err.message})`);
      continue;
    }
  }

  let output;
  if (slicedBlocks.length === 0) {
    output = [
      '// No sliceable vanilla JS handlers detected for this cluster (visual-only extraction).',
      'export function init() {}',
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

  const hasNodeIdsList = Array.isArray(cluster.nodeIds) && cluster.nodeIds.length > 0;
  const memberIdSet = hasNodeIdsList
    ? new Set(cluster.nodeIds)
    : new Set(
        (clustersData.nodes || [])
          .filter((n) => Number(n.clusterId) === numericClusterId)
          .map((n) => n.id)
      );
  const clusterNodes = (clustersData.nodes || []).filter((n) => memberIdSet.has(n.id));
  const rootNodes = clusterNodes.filter((n) => {
    const pid = n.parentId !== undefined ? n.parentId : n.parent;
    return !pid || !memberIdSet.has(pid);
  });

  const clusterIds = new Set();
  const clusterClasses = new Set();
  for (const node of clusterNodes) {
    const attrs = node.attributes || node.platformRaw?.attributes || {};
    if (attrs.id) clusterIds.add(attrs.id);
    const tokens = Array.isArray(node.signals?.tokens)
      ? node.signals.tokens
      : (attrs.class || '').split(/\s+/).filter(Boolean);
    for (const cls of tokens) {
      clusterClasses.add(cls);
    }
  }

  const cacheKey = normalizeAssetCacheKey(targetSource);
  const cachedEntry = getCachedAssets(cacheKey);
  const cacheHit = Boolean(cachedEntry);
  const stylesheetsByKey = cachedEntry?.stylesheetsByKey || new Map();
  const parsedRulesByKey = cachedEntry?.parsedRulesByKey || new Map();

  const externalScripts = [];
  const seenExternalUrls = new Set();
  const pendingExternalReads = [];

  const onResponse =
    isRemote && targetOrigin && !cacheHit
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
        }
      : null;

  const { page, context, reused, navMs } = await getOrOpenActivePage(gotoUrl, {
    viewport: VIEWPORT,
    ignoreHTTPSErrors: true,
    blockHeavyResources: isRemote,
    extraBlockedTypes: isRemote ? ['websocket'] : [],
    blockUrlRe: isRemote ? COMBINED_BLOCK_URL_RE : null,
    timeout: REMOTE_GOTO_TIMEOUT_MS,
    settleWaitMs: isRemote ? REMOTE_SETTLE_WAIT_MS : 80,
    onResponse
  });

  if (pendingExternalReads.length > 0) {
    await Promise.race([
      Promise.allSettled(pendingExternalReads),
      new Promise((resolve) => setTimeout(resolve, 3000))
    ]);
  }

  let allScripts;
  if (cacheHit) {
    allScripts = cachedEntry.scripts;
  } else {
    const inlineScripts = await page.evaluate(() =>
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
    );
    allScripts = [...inlineScripts, ...externalScripts];
  }

  // Slice behavior.js first so dynamic classes and .closest() selectors inform CSS & HTML extraction
  const behaviorResult = sliceBehaviorJs(
    allScripts,
    clusterIds,
    clusterClasses,
    clusterNodes
  );
  const { dynamicClasses, closestSelectors } = inspectBehaviorAst(behaviorResult.js);

  // Fast single page.evaluate() CSS matcher; fall back to CDP only for unreadable cross-origin sheets
  const [inPageCss, markupResult] = await Promise.all([
    extractCssInPage(page, clusterNodes, rootNodes, dynamicClasses, {
      baseUrl: isRemote ? targetSource : undefined
    }),
    extractRootMarkup(page, rootNodes, isRemote, closestSelectors, isRemote ? targetSource : null)
  ]);

  let cssResult = inPageCss;
  let cssMode = 'in-page';
  if (inPageCss.unreadableSheetCount > 0) {
    const cdp = await context.newCDPSession(page);
    const collectedStyleSheets = [];
    const onStyleSheetAdded = (evt) => {
      const h = evt?.header;
      if (h?.styleSheetId && h.origin !== 'user-agent') {
        collectedStyleSheets.push({
          styleSheetId: h.styleSheetId,
          sourceURL: h.sourceURL || '',
          origin: h.origin || 'regular'
        });
      }
    };
    cdp.on('CSS.styleSheetAdded', onStyleSheetAdded);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    if (typeof cdp.off === 'function') {
      cdp.off('CSS.styleSheetAdded', onStyleSheetAdded);
    }
    cssResult = await extractCssViaCdp(page, cdp, clusterNodes, rootNodes, dynamicClasses, {
      baseUrl: isRemote ? targetSource : undefined,
      styleSheets: collectedStyleSheets,
      cachedStylesheets: stylesheetsByKey,
      cachedParsedRules: parsedRulesByKey
    });
    cssMode = 'cdp-fallback';
    await cdp.detach().catch(() => {});
  }
  const markup = markupResult.markup;

  // Populate / refresh LRU cache with fetched scripts, ASTs, and raw/parsed stylesheets
  setCachedAssets(cacheKey, {
    scripts: allScripts,
    stylesheetsByKey,
    parsedRulesByKey,
    cachedAt: Date.now()
  });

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

  const confidence = behaviorResult.statementCount > 0 ? 'static' : 'static-visual-only';
  const manifest = {
    id: tagName,
    slug: finalSlug,
    tagName,
    sourceUrl: isRemote ? targetSource : path.relative(process.cwd(), targetSource) || targetSource,
    clusterId: numericClusterId,
    extractorMode: 'static',
    confidence,
    createdAt: new Date().toISOString(),
    nodeCount: clusterNodes.length,
    selectors: {
      roots: rootNodes.map((n) => {
        const attrs = n.attributes || n.platformRaw?.attributes || {};
        return attrs.id ? toSafeIdSelector(attrs.id) : n.domPath || n.path || n.label;
      }),
      ids: [...clusterIds],
      classes: [...clusterClasses]
    },
    stats: {
      cssRules: cssResult.ruleCount,
      customProperties: cssResult.customPropertyCount,
      resolvedCdpNodes: cssMode === 'cdp-fallback' ? cssResult.resolvedNodeCount : 0,
      cssMode,
      dynamicClasses: dynamicClasses.length,
      shimWrappers: markupResult.shimCount,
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

  console.error(`Extracted cluster ${numericClusterId} (${clusterNodes.length} nodes) -> ${path.relative(process.cwd(), vaultPath)}/`);
  console.error(`  sourceUrl: ${manifest.sourceUrl} | activePage=${reused ? 'REUSED (0ms nav)' : `NAV (${navMs}ms)`} | css=${cssMode}`);
  console.error(`  custom element: <${tagName}></${tagName}>`);
  console.error(`  confidence: ${confidence} | CSS: ${cssResult.ruleCount} rules, ${cssResult.customPropertyCount} :host vars (${cssResult.queriedStyleNodeCount}/${cssResult.resolvedNodeCount} unique/total subtree nodes, ${cssResult.dedupedStyleNodeCount} deduped) | Cache: ${cacheHit ? 'HIT' : 'MISS'} | Shims: ${markupResult.shimCount} | JS: ${behaviorResult.statementCount} sliced statements`);
  console.error(`  bundle: ${path.relative(process.cwd(), bundlePath)}`);

  return {
    manifest,
    vaultPath,
    bundlePath,
    navMs,
    reusedActivePage: reused,
    cssMode
  };
}

/**
 * Callable in-process static extraction API (uses shared Playwright browser pool).
 */
export async function runStaticExtract(opts = {}) {
  const t0 = performance.now();
  const result = await extractCluster(opts);
  const extractMs = Math.round(performance.now() - t0);
  return { ...result, extractMs };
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
  runStaticExtract(args)
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closeBrowser();
    });
}
