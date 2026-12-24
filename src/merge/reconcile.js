import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTwoFilesPatch, structuredPatch } from 'diff';

const LAYERS = [
  { key: 'structure', fileName: 'structure.html', exportName: 'component.html' },
  { key: 'style', fileName: 'style.css', exportName: 'component.css' },
  { key: 'behavior', fileName: 'behavior.js', exportName: 'component.js' }
];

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

function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function normalizeEol(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function safeTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function normalizeClusterTag(clusterId) {
  if (clusterId === undefined || clusterId === null || clusterId === '') return 'component';
  const raw = String(clusterId).trim().replace(/[^a-zA-Z0-9_-]+/g, '-');
  return raw || 'component';
}

function hasInferredConfidence(entry) {
  if (!entry) return false;
  if (typeof entry === 'string') {
    return entry.toLowerCase() === 'inferred';
  }
  if (Array.isArray(entry)) {
    return entry.some((item) => hasInferredConfidence(item));
  }
  if (typeof entry === 'object') {
    if (entry.confidence === 'inferred') return true;
    if (Number(entry.inferredCount) > 0) return true;
    if (Array.isArray(entry.items)) {
      return entry.items.some((item) => item && item.confidence === 'inferred');
    }
  }
  return false;
}

function countPatchLines(patchObj) {
  let added = 0;
  let removed = 0;
  for (const hunk of patchObj?.hunks || []) {
    for (const line of hunk.lines || []) {
      if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
      else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
    }
  }
  return { added, removed };
}

/**
 * Generates unified diffs and +added / -removed line counts separately for
 * structure, style, and behavior, flags edits touching inferred layers,
 * and lists affected shadowLinks.
 */
export function computeDiff({ base = {}, edited = {}, shadowLinks = [], confidenceMap = {} } = {}) {
  const layers = {};
  const confidenceWarnings = [];
  const patchSections = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const def of LAYERS) {
    const oldText = normalizeEol(base?.[def.key] ?? '');
    const newText = normalizeEol(edited?.[def.key] ?? '');

    const patchObj = structuredPatch(
      `a/${def.fileName}`,
      `b/${def.fileName}`,
      oldText,
      newText,
      'original',
      'edited'
    );
    const unified = createTwoFilesPatch(
      `a/${def.fileName}`,
      `b/${def.fileName}`,
      oldText,
      newText,
      'original',
      'edited'
    );
    const { added, removed } = countPatchLines(patchObj);
    const changed = oldText !== newText;
    const touchesInferred = hasInferredConfidence(confidenceMap?.[def.key]);

    layers[def.key] = {
      fileName: def.fileName,
      changed,
      added,
      removed,
      baseHash: sha256(oldText),
      editedHash: sha256(newText),
      confidence: touchesInferred ? 'inferred' : 'static',
      patch: unified,
      hunks: patchObj.hunks
    };

    totalAdded += added;
    totalRemoved += removed;
    if (changed) {
      patchSections.push(unified);
      if (touchesInferred) {
        confidenceWarnings.push(
          `Layer "${def.key}" includes inferred items — review edits carefully before applying.`
        );
      }
    }
  }

  const hasChanges = totalAdded > 0 || totalRemoved > 0 || LAYERS.some((d) => layers[d.key].changed);
  const safeShadowLinks = Array.isArray(shadowLinks) ? shadowLinks : [];
  const affectedShadowLinks = hasChanges ? safeShadowLinks : [];

  return {
    hasChanges,
    totalAdded,
    totalRemoved,
    layers,
    combinedPatch: patchSections.join('\n'),
    confidenceWarnings,
    affectedShadowLinks
  };
}

/**
 * Finds the exact start/end span of `needle` inside `haystack`:
 *   1. Exact substring match (normalized EOL)
 *   2. Balanced HTML element anchor match by opening tag id/class
 */
function findExactRange(haystack, needle) {
  if (!needle || !needle.trim()) return null;
  const idx = haystack.indexOf(needle);
  if (idx !== -1) {
    return { start: idx, end: idx + needle.length, method: 'exact' };
  }
  const trimmed = needle.trim();
  if (trimmed !== needle) {
    const tIdx = haystack.indexOf(trimmed);
    if (tIdx !== -1) {
      return { start: tIdx, end: tIdx + trimmed.length, method: 'exact-trimmed' };
    }
  }
  return null;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractBalancedElement(haystack, openTagMatchIndex, tagName) {
  const lowerTag = tagName.toLowerCase();
  if (VOID_TAGS.has(lowerTag)) {
    const gt = haystack.indexOf('>', openTagMatchIndex);
    if (gt === -1) return null;
    return { start: openTagMatchIndex, end: gt + 1 };
  }

  const tagRe = new RegExp(`<(\\/?)${escapeRegex(lowerTag)}(?=[\\s>/])[^>]*>`, 'gi');
  tagRe.lastIndex = openTagMatchIndex;
  let depth = 0;
  let match;
  while ((match = tagRe.exec(haystack)) !== null) {
    const isClosing = match[1] === '/';
    const isSelfClosing = match[0].endsWith('/>');
    if (isClosing) {
      depth -= 1;
      if (depth === 0) {
        return { start: openTagMatchIndex, end: match.index + match[0].length };
      }
    } else if (!isSelfClosing) {
      depth += 1;
    } else if (depth === 0) {
      return { start: openTagMatchIndex, end: match.index + match[0].length };
    }
  }
  return null;
}

function findHtmlAnchorRange(haystack, baseHtml) {
  const trimmed = String(baseHtml || '').trim();
  const openMatch = trimmed.match(/^<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/);
  if (!openMatch) return null;

  const tagName = openMatch[1];
  const attrsText = openMatch[2] || '';
  const idMatch = attrsText.match(/\bid\s*=\s*["']([^"']+)["']/i);
  const classMatch = attrsText.match(/\bclass\s*=\s*["']([^"']+)["']/i);

  let anchorRe = null;
  if (idMatch) {
    anchorRe = new RegExp(
      `<${escapeRegex(tagName)}\\b[^>]*\\bid\\s*=\\s*["']${escapeRegex(idMatch[1])}["'][^>]*>`,
      'i'
    );
  } else if (classMatch) {
    const firstClass = classMatch[1].trim().split(/\s+/).filter(Boolean)[0];
    if (firstClass) {
      anchorRe = new RegExp(
        `<${escapeRegex(tagName)}\\b[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${escapeRegex(firstClass)}\\b[^"']*["'][^>]*>`,
        'i'
      );
    }
  }

  if (!anchorRe) return null;
  const hit = anchorRe.exec(haystack);
  if (!hit) return null;

  const span = extractBalancedElement(haystack, hit.index, tagName);
  if (!span) return null;
  return { ...span, method: idMatch ? 'anchor-id' : 'anchor-class' };
}

function findLayerRange(diskText, baseText, layerKey) {
  const exact = findExactRange(diskText, baseText);
  if (exact) return exact;
  if (layerKey === 'structure') {
    return findHtmlAnchorRange(diskText, baseText);
  }
  return null;
}

function compactHash(text) {
  return sha256(String(text ?? '').replace(/\s+/g, ' ').trim());
}

function truncateSnippet(text, maxLen = 800) {
  if (typeof text !== 'string') return null;
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}\n… (truncated)`;
}

function resolveLocalTarget(target, rootDir = process.cwd()) {
  const normalized = String(target || '').trim().replace(/\\/g, '/');
  return path.resolve(rootDir, normalized);
}

/**
 * Checks whether a local target file changed externally since `base` was captured.
 * Remote http:// / https:// targets always return { hasConflict: false, mode: 'export-only' }.
 */
export async function checkConflicts({ target, base = {}, rootDir = process.cwd() } = {}) {
  if (!target || isHttpUrl(target)) {
    return {
      hasConflict: false,
      mode: 'export-only',
      reason: isHttpUrl(target)
        ? 'Remote URL target is export-only.'
        : 'No local target file specified; using export-only mode.',
      currentDiskSnippet: null,
      fileHash: null
    };
  }

  const absPath = resolveLocalTarget(target, rootDir);
  let rawDisk;
  try {
    rawDisk = await readFile(absPath, 'utf8');
  } catch (err) {
    return {
      hasConflict: true,
      mode: 'patch',
      reason: `Local target file could not be read: ${err.message}`,
      currentDiskSnippet: null,
      fileHash: null
    };
  }

  const diskText = normalizeEol(rawDisk);
  const fileHash = sha256(diskText);

  // If caller supplied an exact full-file base hash and it matches, no conflict
  if (base?.fileHash && base.fileHash === fileHash) {
    return {
      hasConflict: false,
      mode: 'patch',
      reason: null,
      currentDiskSnippet: null,
      fileHash,
      expectedHash: base.fileHash
    };
  }

  // Otherwise check the component's structure slice against current disk contents
  const baseStructure = normalizeEol(base?.structure ?? '');
  if (baseStructure.trim().length > 0) {
    const range = findLayerRange(diskText, baseStructure, 'structure');
    if (!range) {
      return {
        hasConflict: true,
        mode: 'patch',
        reason: 'Base structure block could not be located in the current file on disk (file may have been refactored externally).',
        currentDiskSnippet: truncateSnippet(diskText),
        fileHash,
        expectedHash: sha256(baseStructure),
        currentHash: null
      };
    }

    const diskSnippet = diskText.slice(range.start, range.end);
    const matchesExact = diskSnippet === baseStructure || diskSnippet.trim() === baseStructure.trim();
    const matchesCompact = compactHash(diskSnippet) === compactHash(baseStructure);

    if (!matchesExact && !matchesCompact) {
      return {
        hasConflict: true,
        mode: 'patch',
        reason: 'Component block on disk differs from the base snapshot.',
        currentDiskSnippet: truncateSnippet(diskSnippet),
        fileHash,
        expectedHash: sha256(baseStructure),
        currentHash: sha256(diskSnippet),
        matchMethod: range.method
      };
    }

    return {
      hasConflict: false,
      mode: 'patch',
      reason: null,
      currentDiskSnippet: truncateSnippet(diskSnippet),
      fileHash,
      expectedHash: sha256(baseStructure),
      currentHash: sha256(diskSnippet),
      matchMethod: range.method
    };
  }

  // If caller provided base.fileHash and it did NOT match above
  if (base?.fileHash && base.fileHash !== fileHash) {
    return {
      hasConflict: true,
      mode: 'patch',
      reason: 'Target file hash changed on disk since the base snapshot was captured.',
      currentDiskSnippet: truncateSnippet(diskText),
      fileHash,
      expectedHash: base.fileHash,
      currentHash: fileHash
    };
  }

  return {
    hasConflict: false,
    mode: 'patch',
    reason: null,
    currentDiskSnippet: null,
    fileHash
  };
}

function buildProvenance({ target, clusterId, base, edited, diff, conflict, mode, timestamp }) {
  return {
    schemaVersion: '2.0',
    mode,
    target: target || null,
    clusterId: clusterId ?? null,
    exportedAt: timestamp,
    hashes: {
      base: {
        structure: sha256(normalizeEol(base?.structure ?? '')),
        style: sha256(normalizeEol(base?.style ?? '')),
        behavior: sha256(normalizeEol(base?.behavior ?? ''))
      },
      edited: {
        structure: sha256(normalizeEol(edited?.structure ?? '')),
        style: sha256(normalizeEol(edited?.style ?? '')),
        behavior: sha256(normalizeEol(edited?.behavior ?? ''))
      },
      diskFile: conflict?.fileHash || null
    },
    diffSummary: {
      hasChanges: diff.hasChanges,
      totalAdded: diff.totalAdded,
      totalRemoved: diff.totalRemoved,
      layers: {
        structure: { changed: diff.layers.structure.changed, added: diff.layers.structure.added, removed: diff.layers.structure.removed },
        style: { changed: diff.layers.style.changed, added: diff.layers.style.added, removed: diff.layers.style.removed },
        behavior: { changed: diff.layers.behavior.changed, added: diff.layers.behavior.added, removed: diff.layers.behavior.removed }
      }
    },
    confidenceWarnings: diff.confidenceWarnings,
    affectedShadowLinks: diff.affectedShadowLinks
  };
}

export async function exportBundle({
  target = null,
  clusterId = 'component',
  base = {},
  edited = {},
  diff = null,
  conflict = null,
  rootDir = process.cwd()
} = {}) {
  const computedDiff = diff || computeDiff({ base, edited });
  const stamp = safeTimestamp();
  const tag = normalizeClusterTag(clusterId);
  const exportDirAbs = path.join(rootDir, 'output', 'exports', `${tag}-${stamp}`);
  await mkdir(exportDirAbs, { recursive: true });

  const files = {
    html: path.join(exportDirAbs, 'component.html'),
    css: path.join(exportDirAbs, 'component.css'),
    js: path.join(exportDirAbs, 'component.js'),
    patch: path.join(exportDirAbs, 'changes.patch'),
    provenance: path.join(exportDirAbs, 'provenance.json')
  };

  const provenance = buildProvenance({
    target,
    clusterId,
    base,
    edited,
    diff: computedDiff,
    conflict,
    mode: 'export',
    timestamp: new Date().toISOString()
  });

  await Promise.all([
    writeFile(files.html, String(edited?.structure ?? ''), 'utf8'),
    writeFile(files.css, String(edited?.style ?? ''), 'utf8'),
    writeFile(files.js, String(edited?.behavior ?? ''), 'utf8'),
    writeFile(files.patch, computedDiff.combinedPatch || '', 'utf8'),
    writeFile(files.provenance, JSON.stringify(provenance, null, 2), 'utf8')
  ]);

  const relDir = path.relative(rootDir, exportDirAbs);
  return {
    status: 'exported',
    exportDir: relDir,
    exportDirAbs,
    files: {
      html: path.relative(rootDir, files.html),
      css: path.relative(rootDir, files.css),
      js: path.relative(rootDir, files.js),
      patch: path.relative(rootDir, files.patch),
      provenance: path.relative(rootDir, files.provenance)
    },
    patch: computedDiff.combinedPatch,
    diff: computedDiff,
    provenance
  };
}

/**
 * Applies edited component layers to a local file (after writing a timestamped backup
 * in output/backups/), returns conflict details if externally modified and not forced,
 * or writes a portable export bundle to output/exports/<clusterId>-<timestamp>/.
 */
export async function applyOrExport({
  target,
  clusterId = 'component',
  base = {},
  edited = {},
  forceOverwrite = false,
  exportOnly = false,
  shadowLinks = [],
  confidenceMap = {},
  rootDir = process.cwd()
} = {}) {
  const diff = computeDiff({ base, edited, shadowLinks, confidenceMap });

  if (exportOnly || !target || isHttpUrl(target)) {
    const conflict = await checkConflicts({ target, base, rootDir });
    return exportBundle({ target, clusterId, base, edited, diff, conflict, rootDir });
  }

  const conflict = await checkConflicts({ target, base, rootDir });
  if (conflict.hasConflict && !forceOverwrite) {
    return {
      status: 'conflict',
      conflict,
      diff,
      patch: diff.combinedPatch,
      confidenceWarnings: diff.confidenceWarnings,
      affectedShadowLinks: diff.affectedShadowLinks
    };
  }

  const absPath = resolveLocalTarget(target, rootDir);
  let rawDisk;
  try {
    rawDisk = await readFile(absPath, 'utf8');
  } catch (err) {
    return {
      status: 'conflict',
      conflict: {
        hasConflict: true,
        mode: 'patch',
        reason: `Unable to read local target file: ${err.message}`,
        currentDiskSnippet: null
      },
      diff,
      patch: diff.combinedPatch
    };
  }

  const usesCrlf = rawDisk.includes('\r\n');
  let diskText = normalizeEol(rawDisk);
  const patchedLayers = [];
  const unmatchedLayers = [];

  for (const def of LAYERS) {
    if (!diff.layers[def.key].changed) continue;
    const baseText = normalizeEol(base?.[def.key] ?? '');
    const newText = normalizeEol(edited?.[def.key] ?? '');
    const range = findLayerRange(diskText, baseText, def.key);
    if (!range) {
      unmatchedLayers.push(def.key);
      continue;
    }
    diskText = diskText.slice(0, range.start) + newText + diskText.slice(range.end);
    patchedLayers.push(def.key);
  }

  if (patchedLayers.length === 0 && diff.hasChanges) {
    return {
      status: 'conflict',
      conflict: {
        hasConflict: true,
        mode: 'patch',
        reason: `Could not locate matching block(s) for changed layer(s): ${unmatchedLayers.join(', ')}. Use Export Bundle instead.`,
        currentDiskSnippet: truncateSnippet(diskText)
      },
      diff,
      patch: diff.combinedPatch,
      unmatchedLayers
    };
  }

  // Save timestamped backup before writing modified file
  const backupsDir = path.join(rootDir, 'output', 'backups');
  await mkdir(backupsDir, { recursive: true });
  const ext = path.extname(absPath);
  const baseName = path.basename(absPath, ext).replace(/[^a-zA-Z0-9_-]+/g, '-');
  const backupAbs = path.join(backupsDir, `${baseName}-${safeTimestamp()}${ext}`);
  await writeFile(backupAbs, rawDisk, 'utf8');

  const finalText = usesCrlf ? diskText.replace(/\n/g, '\r\n') : diskText;
  await writeFile(absPath, finalText, 'utf8');

  return {
    status: 'patched',
    target: path.relative(rootDir, absPath),
    backupPath: path.relative(rootDir, backupAbs),
    patchedLayers,
    unmatchedLayers,
    patch: diff.combinedPatch,
    diff,
    confidenceWarnings: diff.confidenceWarnings,
    affectedShadowLinks: diff.affectedShadowLinks
  };
}
