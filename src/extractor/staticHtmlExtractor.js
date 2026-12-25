import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as cheerio from 'cheerio';
import esbuild from 'esbuild';
import { fetchRawHtml, isHttpUrl, toSafeIdSelector } from '../scanner/staticHtmlScanner.js';

const DEFAULT_CLUSTERS_PATH = 'output/clusters.json';
const DEFAULT_VAULT_DIR = 'vault';
const DEFAULT_BUNDLE_PATH = 'output/source-bundle.json';
const VAR_REF_RE = /var\(\s*(--[A-Za-z0-9_-]+)/g;
const CUSTOM_PROP_DECL_RE = /(--[A-Za-z0-9_-]+)\s*:\s*([^;]+)/g;
const PSEUDO_STATE_RE = /:(hover|focus-visible|focus-within|focus|active)\b/gi;

function slugify(value) {
  return (
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'widget'
  );
}

function parseCssRules(rawCss) {
  if (!rawCss) return [];
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];

  function walkBlock(startIdx, endIdx, mediaText) {
    let i = startIdx;
    while (i < endIdx) {
      while (i < endIdx && /\s/.test(css[i])) i += 1;
      if (i >= endIdx) break;
      const braceOpen = css.indexOf('{', i);
      const semi = css.indexOf(';', i);
      if (semi !== -1 && (braceOpen === -1 || semi < braceOpen) && semi < endIdx) {
        i = semi + 1;
        continue;
      }
      if (braceOpen === -1 || braceOpen >= endIdx) break;
      const prelude = css.slice(i, braceOpen).trim();
      let depth = 1;
      let j = braceOpen + 1;
      let inQuote = null;
      while (j < endIdx && depth > 0) {
        const ch = css[j];
        if (inQuote) {
          if (ch === '\\') { j += 2; continue; }
          if (ch === inQuote) inQuote = null;
        } else if (ch === '"' || ch === "'") {
          inQuote = ch;
        } else if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        j += 1;
      }
      if (depth !== 0) break;
      if (prelude.startsWith('@')) {
        if (/^@media\b/i.test(prelude)) {
          const cond = prelude.replace(/^@media\b/i, '').trim();
          walkBlock(braceOpen + 1, j - 1, mediaText ? `${mediaText} and ${cond}` : cond);
        } else if (/^@supports\b/i.test(prelude) || /^@layer\b/i.test(prelude)) {
          walkBlock(braceOpen + 1, j - 1, mediaText);
        }
      } else if (prelude) {
        const cssText = css.slice(braceOpen + 1, j - 1).trim();
        if (cssText) rules.push({ selector: prelude, cssText, mediaText });
      }
      i = j;
    }
  }

  walkBlock(0, css.length, null);
  return rules;
}

function absolutizeAttr(raw, baseUrl) {
  if (!raw || !baseUrl) return raw;
  const trimmed = raw.trim();
  if (!trimmed || /^(#|data:|blob:|about:|javascript:|mailto:|tel:|https?:)/i.test(trimmed)) return raw;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return raw;
  }
}

function findRootElement($, node) {
  const attrs = node.platformRaw?.attributes || node.attributes || {};
  const id = String(attrs.id || '').trim();
  if (id) {
    const safeSel = toSafeIdSelector(id);
    try {
      const byId = $(safeSel).first();
      if (byId.length) return byId;
    } catch {}
  }
  const p = node.domPath || node.path || '';
  if (p) {
    try {
      const byPath = $(p).first();
      if (byPath.length) return byPath;
    } catch {}
  }
  return null;
}

async function bundleShadowWidget({ vaultPath, tagName, markup, styles }) {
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

/**
 * Zero-browser static HTML + CSS cluster extractor using cheerio + esbuild.
 * Emits the exact same vault/<slug>/ Shadow DOM bundle format as staticExtractor.js.
 */
export async function extractStaticHtmlCluster({
  clusterId,
  slug,
  source,
  clustersPath = DEFAULT_CLUSTERS_PATH,
  bundlePath = DEFAULT_BUNDLE_PATH,
  vaultDir = DEFAULT_VAULT_DIR
} = {}) {
  const t0 = performance.now();
  const numericId = Number(clusterId);
  if (!Number.isFinite(numericId)) {
    throw new Error('extractStaticHtmlCluster requires a numeric clusterId');
  }

  const absClustersPath = path.resolve(process.cwd(), clustersPath);
  const clustersData = JSON.parse(await readFile(absClustersPath, 'utf8'));
  const cluster = (clustersData.clusters || []).find((c) => Number(c.id) === numericId);
  if (!cluster) {
    throw new Error(`Cluster ${numericId} not found in ${clustersPath}`);
  }

  const targetSource = source || clustersData.meta?.sourceUrl || clustersData.meta?.source;
  if (!targetSource) {
    throw new Error('Could not determine source URL or file path');
  }

  const htmlFetch = await fetchRawHtml(targetSource);
  if (!htmlFetch.ok) {
    throw new Error(`Failed to fetch HTML for static extraction: ${htmlFetch.reason}`);
  }

  const $ = cheerio.load(htmlFetch.html);
  const memberIds = new Set(
    Array.isArray(cluster.nodeIds) && cluster.nodeIds.length > 0
      ? cluster.nodeIds
      : (clustersData.nodes || []).filter((n) => Number(n.clusterId) === numericId).map((n) => n.id)
  );
  const clusterNodes = (clustersData.nodes || []).filter((n) => memberIds.has(n.id));
  const rootNodes = clusterNodes.filter((n) => {
    const pid = n.parentId !== undefined ? n.parentId : n.parent;
    return !pid || !memberIds.has(pid);
  });

  const htmlParts = [];
  const rootCheerioEls = [];
  for (const rNode of rootNodes) {
    const el = findRootElement($, rNode);
    if (!el || !el.length) continue;
    rootCheerioEls.push(el);
    const clone = el.clone();
    clone.find('script, style, noscript').remove();
    if (htmlFetch.isRemote) {
      clone.find('[src], [href]').each((_, domEl) => {
        const $d = $(domEl);
        if ($d.attr('src')) $d.attr('src', absolutizeAttr($d.attr('src'), htmlFetch.finalUrl));
        const tag = (domEl.tagName || '').toLowerCase();
        if ($d.attr('href') && (tag === 'a' || tag === 'area' || tag === 'use')) {
          $d.attr('href', absolutizeAttr($d.attr('href'), htmlFetch.finalUrl));
        }
      });
    }
    htmlParts.push($.html(clone));
  }
  const markup = htmlParts.join('\n\n') + '\n';

  // Deduplicate cluster elements by tag + sorted class list + parent tag
  const uniqueEls = [];
  const seenSigs = new Set();
  for (const rootEl of rootCheerioEls) {
    const all = [rootEl.get(0), ...rootEl.find('*').toArray()];
    for (const domEl of all) {
      if (!domEl || domEl.type !== 'tag') continue;
      const tag = (domEl.tagName || '').toLowerCase();
      const cls = String(domEl.attribs?.class || '').trim().split(/\s+/).filter(Boolean).sort().join('.');
      const pTag = (domEl.parent?.tagName || '').toLowerCase();
      const sig = `${tag}|${cls}|${pTag}`;
      if (seenSigs.has(sig)) continue;
      seenSigs.add(sig);
      uniqueEls.push($(domEl));
    }
  }

  // Load stylesheet text from source-bundle.json (fallback to inline <style> tags)
  let rawSheets = [];
  try {
    const bundle = JSON.parse(await readFile(path.resolve(process.cwd(), bundlePath), 'utf8'));
    if (Array.isArray(bundle.styles) && bundle.styles.length > 0) {
      rawSheets = bundle.styles;
    }
  } catch {
    // Fallback to inline styles in fetched HTML
  }
  if (rawSheets.length === 0) {
    $('style').each((idx, el) => {
      rawSheets.push({ label: `inline style #${idx + 1}`, cssText: $(el).html() || '' });
    });
  }

  const customPropDefs = new Map();
  const referencedVars = new Set();
  const matchedRules = [];
  const seenRuleKeys = new Set();

  for (const sheet of rawSheets) {
    const rules = parseCssRules(sheet.cssText || '');
    for (const rule of rules) {
      if (/^\s*:root\s*$/.test(rule.selector)) {
        let m;
        CUSTOM_PROP_DECL_RE.lastIndex = 0;
        while ((m = CUSTOM_PROP_DECL_RE.exec(rule.cssText)) !== null) {
          if (!customPropDefs.has(m[1])) customPropDefs.set(m[1], m[2].trim());
        }
        continue;
      }

      const stripped = rule.selector.replace(PSEUDO_STATE_RE, '').trim();
      PSEUDO_STATE_RE.lastIndex = 0;
      const parts = stripped.split(',').map((s) => s.trim()).filter(Boolean);
      let hits = false;
      for (const part of parts) {
        if (hits) break;
        for (const $el of uniqueEls) {
          try {
            if ($el.is(part)) { hits = true; break; }
          } catch {
            // Skip pseudo/unsupported selector safely
          }
        }
      }
      if (!hits) continue;

      const dedupeKey = `${rule.mediaText || ''}|${rule.selector}|${rule.cssText}`;
      if (seenRuleKeys.has(dedupeKey)) continue;
      seenRuleKeys.add(dedupeKey);

      let vm;
      VAR_REF_RE.lastIndex = 0;
      while ((vm = VAR_REF_RE.exec(rule.cssText)) !== null) {
        referencedVars.add(vm[1]);
      }

      const cleanSel = rule.selector.replace(/(^|[\s,])\s*:root(?=[\s,:{.#[>~+]|$)/g, '$1:host');
      const body = rule.cssText
        .split(';')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => `  ${l};`)
        .join('\n');
      const block = `${cleanSel} {\n${body}\n}`;
      matchedRules.push(rule.mediaText ? `@media ${rule.mediaText} {\n${block.replace(/^/gm, '  ')}\n}` : block);
    }
  }

  const hostLines = ['  display: block;', '  box-sizing: border-box;'];
  for (const v of referencedVars) {
    if (customPropDefs.has(v)) hostLines.push(`  ${v}: ${customPropDefs.get(v)};`);
  }
  const styles = [
    `/* Extracted by Stratum staticHtmlExtractor (${matchedRules.length} rules, zero-browser) */`,
    `:host {\n${hostLines.join('\n')}\n}`,
    `*, *::before, *::after {\n  box-sizing: border-box;\n}`,
    ...matchedRules
  ].join('\n\n') + '\n';

  const behaviorJs = [
    '// Zero-browser static-fast extraction (visual HTML/CSS bundle).',
    'export function init() {}',
    ''
  ].join('\n');

  const finalSlug = slug ? slugify(slug) : slugify(`c${numericId}-${cluster.name || numericId}`);
  const tagName = `stratum-${finalSlug}`;
  const outVaultPath = path.resolve(process.cwd(), vaultDir, finalSlug);
  const sourceDir = path.join(outVaultPath, 'source');
  await mkdir(sourceDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(sourceDir, 'markup.html'), markup, 'utf8'),
    writeFile(path.join(sourceDir, 'styles.css'), styles, 'utf8'),
    writeFile(path.join(sourceDir, 'behavior.js'), behaviorJs, 'utf8')
  ]);

  const outBundlePath = await bundleShadowWidget({
    vaultPath: outVaultPath,
    tagName,
    markup,
    styles
  });

  const manifest = {
    id: tagName,
    slug: finalSlug,
    tagName,
    sourceUrl: htmlFetch.isRemote ? targetSource : path.relative(process.cwd(), path.resolve(process.cwd(), targetSource)) || targetSource,
    clusterId: numericId,
    extractorMode: 'static-fast',
    confidence: 'static-visual-only',
    createdAt: new Date().toISOString(),
    nodeCount: clusterNodes.length,
    selectors: {
      roots: rootNodes.map((n) => {
        const a = n.platformRaw?.attributes || {};
        return a.id ? toSafeIdSelector(a.id) : n.path || n.label;
      }),
      ids: clusterNodes.map((n) => n.platformRaw?.attributes?.id).filter(Boolean),
      classes: [...new Set(clusterNodes.flatMap((n) => n.signals?.tokens || []))]
    },
    stats: {
      cssRules: matchedRules.length,
      customProperties: hostLines.length - 2,
      resolvedCdpNodes: 0,
      uniqueStaticElements: uniqueEls.length,
      dynamicClasses: 0,
      shimWrappers: 0,
      jsStatements: 0
    },
    files: {
      markup: 'source/markup.html',
      styles: 'source/styles.css',
      behavior: 'source/behavior.js',
      bundle: 'dist/widget.bundle.js'
    }
  };
  await writeFile(path.join(outVaultPath, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const extractMs = Math.round(performance.now() - t0);
  console.error(
    `[perf] mode=static-fast fetch/nav=${htmlFetch.fetchMs}ms walk=0ms cluster=0ms extract=${extractMs}ms`
  );

  return {
    manifest,
    vaultPath: outVaultPath,
    bundlePath: outBundlePath,
    fetchMs: htmlFetch.fetchMs,
    extractMs
  };
}
