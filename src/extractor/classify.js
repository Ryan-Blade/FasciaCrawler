import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const HEX_ID_RE = /^_0x[0-9a-f]+$/i;
const HEX_INDEX_RE = /^0x[0-9a-f]+$/i;
const MANGLED_RATIO_THRESHOLD = 0.35;
const HIGH_ENTROPY_THRESHOLD = 5.25;
const MIN_AVG_ID_LEN_MINIFIED = 3;

function parseAst(code) {
  try {
    return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', ranges: true });
  } catch {
    return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', ranges: true });
  }
}

function shannonEntropy(text) {
  if (!text || text.length === 0) return 0;
  const freq = new Map();
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let h = 0;
  const len = text.length;
  for (const count of freq.values()) {
    const p = count / len;
    h -= p * Math.log2(p);
  }
  return Math.round(h * 1000) / 1000;
}

function isMangledIdentifier(name) {
  return HEX_ID_RE.test(name) || name.length <= 2;
}

/**
 * Classifies one or more script sources as 'static' (readable enough for AST slicing)
 * or 'behavioral' (obfuscated/minified/dynamic-eval — requires behavioral probing).
 *
 * @param {Array<string|{code:string,label?:string}>} scriptSources
 * @returns {{ mode: 'static'|'behavioral', reasons: string[], metrics: object }}
 */
export function classifyScripts(scriptSources = []) {
  const list = Array.isArray(scriptSources) ? scriptSources : [];
  const reasons = [];
  const reasonSet = new Set();
  const addReason = (msg) => {
    if (!reasonSet.has(msg)) {
      reasonSet.add(msg);
      reasons.push(msg);
    }
  };

  let parsedCount = 0;
  let failedCount = 0;
  let totalIdentifiers = 0;
  let mangledIdentifiers = 0;
  let identifierLengthSum = 0;
  const uniqueIds = new Set();
  const uniqueMangledIds = new Set();

  let hasEval = false;
  let hasNewFunction = false;
  let hasAtob = false;
  let hasHexIndexLookup = false;
  let maxEntropy = 0;
  let maxLineLength = 0;
  let isMinifiedLowIdLen = false;
  let isHighEntropy = false;

  for (let idx = 0; idx < list.length; idx += 1) {
    const entry = list[idx];
    const code = typeof entry === 'string' ? entry : (entry?.code || '');
    const label = typeof entry === 'string' ? `script #${idx + 1}` : (entry?.label || `script #${idx + 1}`);
    const trimmed = code.trim();
    if (!trimmed) continue;

    const lines = trimmed.split(/\r?\n/);
    const lineMax = lines.reduce((m, l) => Math.max(m, l.length), 0);
    maxLineLength = Math.max(maxLineLength, lineMax);

    const entropy = shannonEntropy(trimmed);
    maxEntropy = Math.max(maxEntropy, entropy);
    if (trimmed.length >= 200 && entropy >= HIGH_ENTROPY_THRESHOLD) {
      isHighEntropy = true;
      addReason(`High Shannon entropy (${entropy} bits/char >= ${HIGH_ENTROPY_THRESHOLD}) in ${label}`);
    }

    let ast;
    try {
      ast = parseAst(trimmed);
      parsedCount += 1;
    } catch (err) {
      failedCount += 1;
      addReason(`Failed to parse ${label} statically (${err.message})`);
      continue;
    }

    let scriptIdCount = 0;
    let scriptIdLenSum = 0;

    walk.ancestor(ast, {
      Identifier(node, ancestors) {
        const parent = ancestors[ancestors.length - 2];
        // Ignore non-computed member property names and object literal keys
        if (parent && parent.type === 'MemberExpression' && !parent.computed && parent.property === node) {
          return;
        }
        if (parent && parent.type === 'Property' && !parent.computed && parent.key === node) {
          return;
        }

        const name = node.name;
        totalIdentifiers += 1;
        identifierLengthSum += name.length;
        scriptIdCount += 1;
        scriptIdLenSum += name.length;
        uniqueIds.add(name);

        if (isMangledIdentifier(name)) {
          mangledIdentifiers += 1;
          uniqueMangledIds.add(name);
        }

        // Direct or indirect eval reference: eval(...) or (0, eval)(...)
        if (name === 'eval') {
          hasEval = true;
        }
      },
      CallExpression(node) {
        // eval(...)
        if (node.callee.type === 'Identifier' && node.callee.name === 'eval') {
          hasEval = true;
        }
        // (0, eval)(...)
        if (node.callee.type === 'SequenceExpression') {
          const last = node.callee.expressions[node.callee.expressions.length - 1];
          if (last && last.type === 'Identifier' && last.name === 'eval') {
            hasEval = true;
          }
        }
        // atob(...)
        if (node.callee.type === 'Identifier' && node.callee.name === 'atob') {
          hasAtob = true;
        }
        if (
          node.callee.type === 'MemberExpression' &&
          !node.callee.computed &&
          node.callee.property.name === 'atob'
        ) {
          hasAtob = true;
        }
        // Function(...)
        if (node.callee.type === 'Identifier' && node.callee.name === 'Function') {
          hasNewFunction = true;
        }
      },
      NewExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'Function') {
          hasNewFunction = true;
        }
      },
      MemberExpression(node) {
        if (!node.computed) return;
        const prop = node.property;
        if (prop.type === 'Literal' && typeof prop.raw === 'string' && HEX_INDEX_RE.test(prop.raw)) {
          hasHexIndexLookup = true;
        }
      }
    });

    const scriptAvgIdLen = scriptIdCount > 0 ? scriptIdLenSum / scriptIdCount : 0;
    const isSingleLineMinified = lines.length <= 3 && trimmed.length >= 250;
    if (isSingleLineMinified && scriptIdCount > 0 && scriptAvgIdLen < MIN_AVG_ID_LEN_MINIFIED) {
      isMinifiedLowIdLen = true;
      addReason(
        `Minified single-line code in ${label} (${lines.length} line(s), avg identifier length ${scriptAvgIdLen.toFixed(2)} < ${MIN_AVG_ID_LEN_MINIFIED})`
      );
    }
  }

  const mangledRatio =
    totalIdentifiers > 0 ? Math.round((mangledIdentifiers / totalIdentifiers) * 10000) / 10000 : 0;
  const uniqueMangledRatio =
    uniqueIds.size > 0 ? Math.round((uniqueMangledIds.size / uniqueIds.size) * 10000) / 10000 : 0;
  const avgIdentifierLength =
    totalIdentifiers > 0 ? Math.round((identifierLengthSum / totalIdentifiers) * 100) / 100 : 0;

  if (mangledRatio > MANGLED_RATIO_THRESHOLD || uniqueMangledRatio > MANGLED_RATIO_THRESHOLD) {
    addReason(
      `High proportion of hex/mangled identifiers (${(Math.max(mangledRatio, uniqueMangledRatio) * 100).toFixed(1)}% > 35%)`
    );
  }
  if (hasEval) addReason('Uses eval / indirect eval');
  if (hasNewFunction) addReason('Uses new Function / Function constructor');
  if (hasAtob) addReason('Uses atob() base64 decoding');
  if (hasHexIndexLookup) addReason('Uses hex index lookup (arr[0x...])');

  return {
    mode: reasons.length > 0 ? 'behavioral' : 'static',
    reasons,
    metrics: {
      scriptCount: list.length,
      parsedCount,
      failedCount,
      totalIdentifiers,
      uniqueIdentifiers: uniqueIds.size,
      mangledRatio,
      uniqueMangledRatio,
      avgIdentifierLength,
      maxEntropy,
      maxLineLength,
      flags: {
        hasEval,
        hasNewFunction,
        hasAtob,
        hasHexIndexLookup,
        isMinifiedLowIdLen,
        isHighEntropy
      }
    }
  };
}

// Optional CLI helper: node src/extractor/classify.js <file.html|file.js>
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node src/extractor/classify.js <file.html|file.js>');
    process.exit(1);
  }
  const abs = path.resolve(process.cwd(), target);
  const content = await readFile(abs, 'utf8');
  let scripts;
  if (abs.toLowerCase().endsWith('.html') || abs.toLowerCase().endsWith('.htm')) {
    scripts = [...content.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
      (m, idx) => ({ code: m[1], label: `inline script #${idx + 1}` })
    );
  } else {
    scripts = [{ code: content, label: path.basename(abs) }];
  }
  console.log(JSON.stringify(classifyScripts(scripts), null, 2));
}
