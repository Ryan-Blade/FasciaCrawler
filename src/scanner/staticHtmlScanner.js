import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as cheerio from 'cheerio';

const DEFAULT_OUTPUT = 'output/topology.json';
const DEFAULT_MAX_NODES = 4000;
const FOLD_THRESHOLD = 4; // fold when > 4 identical siblings
const FOLD_KEEP_COUNT = 3;
const FETCH_TIMEOUT_MS = 15000;
const MAX_STYLESHEET_BYTES = 512 * 1024;
const MAX_REMOTE_STYLESHEETS = 8;

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'link', 'meta', 'template']);
const CHALLENGE_RE = /(just a moment|checking your browser|cf-browser-verification|enable javascript and cookies|access denied|attention required!\s*\|\s*cloudflare)/i;
const SPA_MOUNT_IDS = new Set(['root', 'app', '__next', '__nuxt', 'svelte', 'vue-app']);
const LEAF_NOISE_TAGS = new Set(['sup', 'sub', 'b', 'i', 'em', 'strong', 'small', 'br', 'wbr', 'cite']);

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

export function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

/**
 * Emits a safe CSS selector for any ID — using [id="..."] whenever an ID contains
 * special characters like `:`, `?`, `.`, spaces, or starts with a digit.
 */
export function toSafeIdSelector(id) {
  const raw = String(id || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(raw)) return `#${raw}`;
  return `[id="${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
}

function toSafeClassSelector(cls) {
  const raw = String(cls || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(raw)) return `.${raw}`;
  return `.${raw.replace(/([^A-Za-z0-9_-])/g, '\\$1')}`;
}

export async function fetchRawHtml(target) {
  const t0 = performance.now();
  const isRemote = isHttpUrl(target);
  if (isRemote) {
    const url = target.trim();
    const res = await fetch(url, {
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'User-Agent': 'Stratum/2.0 (+static-fast)'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}`, status: res.status, fetchMs: Math.round(performance.now() - t0) };
    }
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('html') && !contentType.includes('xml')) {
      return { ok: false, reason: `Non-HTML content-type: ${contentType}`, status: res.status, fetchMs: Math.round(performance.now() - t0) };
    }
    const html = await res.text();
    return {
      ok: true,
      isRemote: true,
      html,
      finalUrl: res.url || url,
      sourceLabel: url,
      fetchMs: Math.round(performance.now() - t0)
    };
  }

  const absPath = path.resolve(process.cwd(), target);
  const html = await readFile(absPath, 'utf8');
  return {
    ok: true,
    isRemote: false,
    html,
    finalUrl: pathToFileURL(absPath).href,
    sourceLabel: path.relative(process.cwd(), absPath) || absPath,
    absPath,
    fetchMs: Math.round(performance.now() - t0)
  };
}

/**
 * Returns { isStatic: boolean, reason: string, meaningfulElements, textLength }.
 * Detects rich static/SSR HTML vs empty SPA mount shells or anti-bot JS challenges.
 */
export function assessStaticSsrHtml(html) {
  if (!html || typeof html !== 'string' || html.length < 40) {
    return { isStatic: false, reason: 'Empty or tiny HTML response', meaningfulElements: 0, textLength: 0 };
  }

  const $ = cheerio.load(html);
  const titleText = ($('title').text() || '').trim();
  const body = $('body');
  if (!body.length) {
    return { isStatic: false, reason: 'Missing <body> element', meaningfulElements: 0, textLength: 0 };
  }

  const bodyClone = body.clone();
  bodyClone.find('script, style, noscript, template').remove();
  const visibleText = bodyClone.text().replace(/\s+/g, ' ').trim();
  const textLength = visibleText.length;

  if (CHALLENGE_RE.test(titleText) || (textLength < 400 && CHALLENGE_RE.test(visibleText))) {
    return { isStatic: false, reason: 'Bot/JS challenge page detected', meaningfulElements: 0, textLength };
  }

  let meaningfulElements = 0;
  bodyClone.find('*').each((_, el) => {
    const tag = (el.tagName || '').toLowerCase();
    if (!SKIP_TAGS.has(tag)) meaningfulElements += 1;
  });

  // Empty SPA shell check (#root, #app, #__next, etc. with < 100 chars of text)
  const topChildren = body.children().filter((_, el) => !SKIP_TAGS.has((el.tagName || '').toLowerCase()));
  let spaShell = false;
  if (topChildren.length <= 2) {
    topChildren.each((_, el) => {
      const id = ($(el).attr('id') || '').toLowerCase();
      if (SPA_MOUNT_IDS.has(id) && textLength < 100) spaShell = true;
    });
  }
  if (spaShell) {
    return { isStatic: false, reason: 'Empty SPA mount shell detected', meaningfulElements, textLength };
  }

  if (meaningfulElements < 15) {
    return { isStatic: false, reason: `Only ${meaningfulElements} meaningful body elements (< 15)`, meaningfulElements, textLength };
  }

  return { isStatic: true, reason: 'Rich static/SSR HTML document', meaningfulElements, textLength };
}

function getDirectText($, el) {
  let out = '';
  for (const child of el.children || []) {
    if (child.type === 'text' && child.data) out += child.data;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function getStructuralSignature($, el) {
  const tag = (el.tagName || '').toLowerCase();
  const rawCls = ($(el).attr('class') || '').trim();
  const sortedCls = rawCls ? rawCls.split(/\s+/).filter(Boolean).sort().join('.') : '';
  const childTags = [];
  for (const c of el.children || []) {
    if (c.type !== 'tag') continue;
    const ct = (c.tagName || '').toLowerCase();
    if (SKIP_TAGS.has(ct)) continue;
    childTags.push(ct);
  }
  return `${tag}|${sortedCls}|${childTags.join(',')}`;
}

function hasPrefixAttr(attrs, prefix) {
  for (const k of Object.keys(attrs)) {
    if (k.toLowerCase().startsWith(prefix)) return true;
  }
  return false;
}

function normalizeRole(tag, attrs, directText, hasChildTags) {
  const ariaRole = String(attrs.role || '').trim().toLowerCase().split(/\s+/)[0];
  if (ariaRole && ARIA_ROLE_MAP[ariaRole]) return ARIA_ROLE_MAP[ariaRole];
  if (String(attrs['aria-modal'] || '').trim().toLowerCase() === 'true') return 'dialog';
  if (tag === 'input') {
    const t = String(attrs.type || '').trim().toLowerCase();
    if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
    return 'input';
  }
  if (TAG_ROLE_MAP[tag]) return TAG_ROLE_MAP[tag];
  if (!hasChildTags && directText !== '') return 'text';
  return 'container';
}

function buildLabel(tag, attrs, tokens, domPath) {
  if (attrs.id && attrs.id.trim() !== '') return `#${attrs.id.trim()}`;
  if (tokens.length > 0) return `${tag}.${tokens[0]}`;
  return domPath || tag;
}

function buildPathSegment(tag, attrs, tokens, sameTagIdx, sameTagCount) {
  if (attrs.id && attrs.id.trim() !== '') {
    return `${tag}${toSafeIdSelector(attrs.id.trim())}`;
  }
  const cls = tokens[0];
  let seg = cls ? `${tag}${toSafeClassSelector(cls)}` : tag;
  if (sameTagCount > 1) seg += `:nth-of-type(${sameTagIdx})`;
  return seg;
}

function estimateLayoutBounds(node, idx, viewport) {
  // Deterministic synthetic box bounds when scanning without a layout engine (zero-browser fast path).
  // Hidden interactive containers stay 0x0; visible containers flow cleanly for spatial wireframe.
  if (!node.isVisible) return { x: 0, y: 0, w: 0, h: 0 };
  const col = idx % 6;
  const row = Math.floor(idx / 6);
  const w = node.role === 'container' || node.role === 'nav' || node.role === 'footer' ? Math.min(viewport.w, 320) : 140;
  const h = node.role === 'container' || node.role === 'list' ? 80 : 32;
  return { x: col * 180, y: row * 56, w, h };
}

async function fetchLinkedStylesheets($, baseUrl, isRemote, absHtmlPath) {
  const styles = [];
  $('style').each((idx, el) => {
    const cssText = $(el).html() || '';
    if (cssText.trim()) {
      styles.push({ origin: 'inline', label: `inline style #${idx + 1}`, cssText, rules: [] });
    }
  });

  const hrefs = [];
  $('link[rel]').each((_, el) => {
    const rel = ($(el).attr('rel') || '').toLowerCase();
    if (!rel.split(/\s+/).includes('stylesheet')) return;
    const href = ($(el).attr('href') || '').trim();
    if (href && !hrefs.includes(href)) hrefs.push(href);
  });

  const limitedHrefs = hrefs.slice(0, MAX_REMOTE_STYLESHEETS);
  const fetched = await Promise.all(
    limitedHrefs.map(async (href) => {
      try {
        if (isRemote) {
          const absUrl = new URL(href, baseUrl).href;
          const res = await fetch(absUrl, { signal: AbortSignal.timeout(6000) });
          if (!res.ok) return null;
          const cssText = await res.text();
          if (Buffer.byteLength(cssText, 'utf8') > MAX_STYLESHEET_BYTES) return null;
          return { origin: 'external', label: absUrl, cssText, rules: [] };
        }
        if (/^https?:\/\//i.test(href)) return null;
        const cssPath = path.resolve(path.dirname(absHtmlPath), href);
        const cssText = await readFile(cssPath, 'utf8');
        if (Buffer.byteLength(cssText, 'utf8') > MAX_STYLESHEET_BYTES) return null;
        return { origin: 'local', label: href, cssText, rules: [] };
      } catch {
        return null;
      }
    })
  );

  for (const item of fetched) {
    if (item) styles.push(item);
  }
  return styles;
}

/**
 * Zero-browser static/SSR HTML scanner using cheerio.
 * Produces the exact v2.0 output/topology.json and output/source-bundle.json schema.
 */
export async function scanStaticHtml(target, opts = {}) {
  const outputPath = path.resolve(process.cwd(), opts.outputPath || DEFAULT_OUTPUT);
  const maxNodes =
    Number.isInteger(Number(opts.maxNodes)) && Number(opts.maxNodes) > 0
      ? Number(opts.maxNodes)
      : DEFAULT_MAX_NODES;
  const rootSelector =
    typeof opts.rootSelector === 'string' && opts.rootSelector.trim()
      ? opts.rootSelector.trim()
      : null;

  const htmlFetch = opts.prefetchedHtml || (await fetchRawHtml(target));
  if (!htmlFetch.ok) {
    throw new Error(`Static HTML fetch failed: ${htmlFetch.reason}`);
  }

  const walkStart = performance.now();
  const $ = cheerio.load(htmlFetch.html);
  const scanRootEl = rootSelector ? $(rootSelector).get(0) : $('body').get(0);
  if (!scanRootEl) {
    throw new Error(`Root selector "${rootSelector || 'body'}" not found in HTML`);
  }

  const isLargeDocument = $(scanRootEl).find('*').length > 2000;
  const nodes = [];
  const nodeById = new Map();
  let nextId = 1;
  let rawNodeCount = 0;
  let skippedFoldedSiblings = 0;
  let foldedGroups = 0;
  let skippedLeafNoise = 0;
  let skippedWrappers = 0;
  const viewport = { w: 1280, h: 900 };

  function walkChildren(el, parentId, parentPath, depth) {
    const kids = (el.children || []).filter((c) => c.type === 'tag' && !SKIP_TAGS.has((c.tagName || '').toLowerCase()));
    if (kids.length === 0) return;

    const tagCounts = new Map();
    for (const c of kids) {
      const ct = (c.tagName || '').toLowerCase();
      tagCounts.set(ct, (tagCounts.get(ct) || 0) + 1);
    }

    // Sibling template folding (> 4 identical siblings): keep first 3, attach repeatCount
    let sigTotals = null;
    if (kids.length > FOLD_THRESHOLD) {
      sigTotals = new Map();
      for (const c of kids) {
        const sig = getStructuralSignature($, c);
        sigTotals.set(sig, (sigTotals.get(sig) || 0) + 1);
      }
      let any = false;
      for (const cnt of sigTotals.values()) {
        if (cnt > FOLD_THRESHOLD) {
          any = true;
          foldedGroups += 1;
        }
      }
      if (!any) sigTotals = null;
    }

    const sigSeen = sigTotals ? new Map() : null;
    const tagSeen = new Map();

    for (const child of kids) {
      const ct = (child.tagName || '').toLowerCase();
      const idx = (tagSeen.get(ct) || 0) + 1;
      tagSeen.set(ct, idx);

      let repeatCount = 0;
      if (sigTotals) {
        const sig = getStructuralSignature($, child);
        const total = sigTotals.get(sig) || 0;
        if (total > FOLD_THRESHOLD) {
          const seen = (sigSeen.get(sig) || 0) + 1;
          sigSeen.set(sig, seen);
          if (seen > FOLD_KEEP_COUNT) {
            skippedFoldedSiblings += 1;
            continue;
          }
          if (seen === 1) repeatCount = total;
        }
      }

      walkNode(child, parentId, parentPath, depth + 1, idx, tagCounts.get(ct), repeatCount);
    }
  }

  function walkNode(el, parentId, parentPath, depth, sameTagIdx, sameTagCount, repeatCount = 0) {
    const tag = (el.tagName || '').toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    rawNodeCount += 1;

    if (nodes.length >= maxNodes) return;

    const attrs = el.attribs ? { ...el.attribs } : {};
    const rawCls = String(attrs.class || '').trim();
    const tokens = rawCls ? [...new Set(rawCls.split(/\s+/).filter(Boolean))] : [];
    const directText = getDirectText($, el);
    const hasChildTags = (el.children || []).some((c) => c.type === 'tag' && !SKIP_TAGS.has((c.tagName || '').toLowerCase()));

    if (isLargeDocument && !attrs.id && !hasPrefixAttr(attrs, 'on')) {
      if (LEAF_NOISE_TAGS.has(tag) || (tag === 'span' && tokens.length === 0 && !hasPrefixAttr(attrs, 'data-'))) {
        skippedLeafNoise += 1;
        if (tag !== 'svg' && tag !== 'sup' && tag !== 'cite') {
          walkChildren(el, parentId, parentPath, depth);
        }
        return;
      }
    }

    const seg = buildPathSegment(tag, attrs, tokens, sameTagIdx, sameTagCount);
    const domPath = parentPath ? `${parentPath} > ${seg}` : seg;

    // Skip completely empty decorative div/span wrappers with no id/class/aria/data/on*
    const isDecorativeWrapper =
      (tag === 'div' || tag === 'span') &&
      !attrs.id &&
      tokens.length === 0 &&
      !hasPrefixAttr(attrs, 'aria-') &&
      !hasPrefixAttr(attrs, 'data-') &&
      !hasPrefixAttr(attrs, 'on') &&
      directText === '';

    if (isDecorativeWrapper && hasChildTags) {
      skippedWrappers += 1;
      walkChildren(el, parentId, domPath, depth);
      return;
    }

    const styleAttr = String(attrs.style || '');
    const isHidden =
      attrs.hidden !== undefined ||
      /display\s*:\s*none|visibility\s*:\s*hidden/i.test(styleAttr);
    const keepHidden =
      Boolean(attrs.id) ||
      hasPrefixAttr(attrs, 'aria-') ||
      hasPrefixAttr(attrs, 'data-') ||
      hasPrefixAttr(attrs, 'on') ||
      Boolean(attrs.role);
    const isVisible = !isHidden;

    let currentId = parentId;
    if (isVisible || keepHidden || parentId === null) {
      const id = `node-${nextId++}`;
      const role = normalizeRole(tag, attrs, directText, hasChildTags);
      const label = buildLabel(tag, attrs, tokens, domPath);
      const events = [];
      for (const k of Object.keys(attrs)) {
        if (k.toLowerCase().startsWith('on') && k.length > 2) {
          events.push({ type: k.slice(2).toLowerCase(), confidence: 'static' });
        }
      }

      const record = {
        id,
        role,
        label,
        path: domPath,
        text: directText,
        parentId,
        childrenIds: [],
        bounds: { x: 0, y: 0, w: 0, h: 0 },
        isVisible,
        signals: {
          tokens,
          events,
          stateKeys: []
        },
        platformRaw: {
          tag,
          attributes: attrs,
          computedStyle: {}
        }
      };
      if (repeatCount > 1) record.repeatCount = repeatCount;
      record.bounds = estimateLayoutBounds(record, nodes.length, viewport);

      nodes.push(record);
      nodeById.set(id, record);
      if (parentId !== null) {
        const p = nodeById.get(parentId);
        if (p) p.childrenIds.push(id);
      }
      currentId = id;
    }

    // Atomic <svg> leaf
    if (tag === 'svg') return;
    walkChildren(el, currentId, domPath, depth);
  }

  walkNode(scanRootEl, null, '', 0, 1, 1, 0);

  // Collect inline + external script references (zero network download during scan)
  const scripts = [];
  $('script').each((idx, el) => {
    const src = ($(el).attr('src') || '').trim();
    if (src) {
      scripts.push({ origin: 'external-ref', label: src, code: '' });
      return;
    }
    const type = ($(el).attr('type') || '').trim().toLowerCase();
    if (type === '' || type === 'text/javascript' || type === 'application/javascript' || type === 'module') {
      scripts.push({ origin: 'inline', label: `inline script #${idx + 1}`, code: $(el).html() || '' });
    }
  });

  const styles = await fetchLinkedStylesheets(
    $,
    htmlFetch.finalUrl,
    htmlFetch.isRemote,
    htmlFetch.absPath || ''
  );

  const edges = [];
  let edgeIdx = 1;
  for (const n of nodes) {
    if (n.parentId === null) continue;
    const p = nodeById.get(n.parentId);
    edges.push({
      id: `edge-${edgeIdx++}`,
      source: n.parentId,
      target: n.id,
      type: 'hierarchy',
      weight: 0.3,
      confidence: 'static',
      evidence: [`${p?.label || n.parentId} directly contains ${n.label} in the DOM tree`]
    });
  }

  const walkMs = Math.round(performance.now() - walkStart);
  const fetchMs = htmlFetch.fetchMs || 0;
  const hiddenCount = nodes.filter((n) => !n.isVisible).length;
  const totalRawCount = rawNodeCount + skippedFoldedSiblings;

  const output = {
    meta: {
      schemaVersion: '2.0',
      targetKind: 'web',
      scanMode: 'static-fast',
      source: htmlFetch.sourceLabel,
      viewport,
      extractedAt: new Date().toISOString(),
      fileUrl: htmlFetch.finalUrl,
      isRemoteUrl: htmlFetch.isRemote,
      rootSelector: rootSelector || 'body',
      rawNodeCount: totalRawCount,
      keptNodeCount: nodes.length,
      totalRawNodes: totalRawCount,
      sampledNodes: nodes.length,
      maxNodes,
      skippedFoldedSiblings,
      foldedGroups,
      skippedLeafNoise,
      skippedWrappers,
      nodeCount: nodes.length,
      visibleNodeCount: nodes.length - hiddenCount,
      hiddenNodeCount: hiddenCount,
      edgeCount: edges.length,
      edgeCountsByType: {
        hierarchy: edges.length,
        eventBinding: 0,
        dataBinding: 0
      },
      timings: { fetchMs, walkMs }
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
      scanMode: 'static-fast',
      source: htmlFetch.sourceLabel,
      fileUrl: htmlFetch.finalUrl,
      isRemoteUrl: htmlFetch.isRemote,
      extractedAt: output.meta.extractedAt
    },
    styles,
    scripts
  };
  await writeFile(
    bundlePath,
    isLargeOutput ? JSON.stringify(sourceBundle) : JSON.stringify(sourceBundle, null, 2),
    'utf8'
  );

  const scanMs = fetchMs + walkMs;
  console.error(
    `[staticHtmlScanner] ${htmlFetch.sourceLabel} -> ${path.relative(process.cwd(), outputPath)} (${nodes.length}/${totalRawCount} kept/raw, ${skippedFoldedSiblings} folded in ${foldedGroups} group(s), ${styles.length} stylesheets, ${scripts.length} scripts, fetch=${fetchMs}ms walk=${walkMs}ms)`
  );

  return {
    topology: output,
    outputPath,
    bundlePath,
    scanMode: 'static-fast',
    fetchMs,
    walkMs,
    scanMs
  };
}
