import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import {
  extractCssViaCdp,
  sanitizeCssSelector,
  stripNumericIdsFromSelector
} from './staticExtractor.js';

const VIEWPORT = { width: 1280, height: 900 };
const DEFAULT_VAULT_DIR = 'vault';
const REMOTE_GOTO_TIMEOUT_MS = 25000;
const REMOTE_SETTLE_WAIT_MS = 800;
const PROBE_IDLE_MS = 150;
const PROBE_MAX_WAIT_MS = 800;
const ACTION_TIMEOUT_MS = 2000;
const MAX_INTERACTIVE_CONTROLS = 12;
const CHROMIUM_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
const BLOCKED_RESOURCE_TYPES = new Set(['media', 'websocket']);
const VIDEO_URL_RE = /\.(mp4|webm|m3u8|mov|avi|ogg|mkv)(\?|$)/i;
const SKIP_ANALYTICS_RE = /(google-analytics|googletagmanager|gtag|analytics|doubleclick|facebook\.net|connect\.facebook|hotjar|segment\.io|clarity\.ms|sentry|mixpanel|amplitude|intercom|adsbygoogle|telemetry|beacon)/i;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
const MAX_MOCK_BODY_BYTES = 32 * 1024;

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function slugify(value) {
  const cleaned = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'probed-widget';
}

function diffTextMaps(beforeMap, afterMap) {
  const changes = [];
  const keys = new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)]);
  for (const key of keys) {
    const before = beforeMap[key] ?? null;
    const after = afterMap[key] ?? null;
    if (before !== after) {
      changes.push({ selector: key, before, after });
    }
  }
  return changes;
}

function diffClassMaps(beforeMap, afterMap) {
  const changes = [];
  const keys = new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)]);
  for (const key of keys) {
    const bSet = new Set((beforeMap[key] || '').split(/\s+/).filter(Boolean));
    const aSet = new Set((afterMap[key] || '').split(/\s+/).filter(Boolean));
    const added = [...aSet].filter((c) => !bSet.has(c));
    const removed = [...bSet].filter((c) => !aSet.has(c));
    if (added.length > 0 || removed.length > 0) {
      changes.push({ selector: key, added, removed });
    }
  }
  return changes;
}

/**
 * Probes an interactive component behaviorally in headless Chromium:
 * - Intercepts network calls (blocks POST/PUT/DELETE/PATCH, records GET responses as safe mocks)
 * - Injects a MutationObserver via page.addInitScript() scoped to rootSelector
 * - Extracts initial clean HTML snapshot and full CDP CSS rules (via staticExtractor.extractCssViaCdp)
 * - Discovers interactive controls and runs a deterministic click/toggle/stepper probe sequence
 * - Saves vault/<slug>/trace.json and prints a transition summary
 */
export async function probeFeature({
  source,
  rootSelector,
  slug,
  vaultDir = DEFAULT_VAULT_DIR
} = {}) {
  if (!source || typeof source !== 'string') {
    throw new Error('probeFeature requires a source URL or local file path');
  }
  if (!rootSelector || typeof rootSelector !== 'string') {
    throw new Error('probeFeature requires a rootSelector CSS selector');
  }

  const isRemote = isHttpUrl(source);
  let targetUrl;
  let sourceLabel;
  if (isRemote) {
    targetUrl = source.trim();
    sourceLabel = targetUrl;
  } else {
    const absPath = path.resolve(process.cwd(), source.trim());
    await readFile(absPath, 'utf8');
    targetUrl = pathToFileURL(absPath).href;
    sourceLabel = path.relative(process.cwd(), absPath) || absPath;
  }

  const finalSlug = slug ? slugify(slug) : slugify(rootSelector);
  const blockedMutations = [];
  const mockedGets = [];
  const seenGetUrls = new Set();

  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
    const context = await browser.newContext({ viewport: VIEWPORT, ignoreHTTPSErrors: true });
    const page = await context.newPage();
    page.setDefaultTimeout(4000);

    // Network safety guard: block mutating requests & heavy non-essential resources; log GETs as mocks
    await page.route('**/*', (route) => {
      const req = route.request();
      const method = req.method().toUpperCase();
      const reqUrl = req.url();
      const rType = req.resourceType();
      if (MUTATING_METHODS.has(method)) {
        blockedMutations.push({
          method,
          url: reqUrl,
          resourceType: rType,
          reason: 'Blocked mutating request during behavioral probe'
        });
        return route.abort('blockedbyclient');
      }
      if (
        BLOCKED_RESOURCE_TYPES.has(rType) ||
        VIDEO_URL_RE.test(reqUrl) ||
        SKIP_ANALYTICS_RE.test(reqUrl)
      ) {
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });

    page.on('response', async (response) => {
      const req = response.request();
      if (req.method().toUpperCase() !== 'GET') return;
      const url = response.url();
      if (!/^https?:/i.test(url) || seenGetUrls.has(url)) return;
      seenGetUrls.add(url);

      const contentType = (response.headers()['content-type'] || '').toLowerCase();
      const mockEntry = {
        url,
        method: 'GET',
        status: response.status(),
        contentType
      };
      if (contentType.includes('application/json')) {
        try {
          const text = await response.text();
          if (Buffer.byteLength(text, 'utf8') <= MAX_MOCK_BODY_BYTES) {
            mockEntry.jsonPreview = JSON.parse(text);
          }
        } catch {
          // ignore unreadable body
        }
      }
      mockedGets.push(mockEntry);
    });

    // Inject MutationObserver helper before any page scripts run
    await page.addInitScript(() => {
      const state = {
        observer: null,
        root: null,
        records: [],
        lastMutationAt: 0
      };

      function labelNode(node) {
        if (!node) return 'unknown';
        if (node.nodeType === Node.TEXT_NODE) {
          const parent = node.parentElement;
          return parent ? `${labelNode(parent)}::text` : '#text';
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return node.nodeName.toLowerCase();
        const tag = node.tagName.toLowerCase();
        if (node.id) return `#${node.id}`;
        const dataPlan = node.getAttribute('data-plan');
        if (dataPlan) return `${tag}[data-plan="${dataPlan}"]`;
        const cls = (node.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean)[0];
        return cls ? `${tag}.${cls}` : tag;
      }

      const knownPseudoRe = /^:(?:not|is|where|has|nth-child|nth-last-child|nth-of-type|nth-last-of-type|first-child|last-child|only-child|first-of-type|last-of-type|only-of-type|hover|focus|focus-visible|focus-within|active|visited|link|checked|disabled|enabled|empty|root|target|placeholder-shown|required|optional|valid|invalid|read-only|read-write|before|after)\b/i;

      function sanitizeSel(sel) {
        return String(sel || '')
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
      }

      function stripNumIds(sel) {
        const s = String(sel || '')
          .replace(/\[id=["']?\d[^"'\]]*["']?\]/gi, '')
          .replace(/#\d[^\s>+~.:[\],]*/g, '')
          .replace(/\s*>\s*>\s*/g, ' > ')
          .replace(/^\s*>\s*|\s*>\s*$/g, '')
          .replace(/\s{2,}/g, ' ')
          .trim();
        return s === String(sel || '').trim() ? '' : s;
      }

      function safeQuerySelector(root, selector) {
        if (!root || !selector) return null;
        let el = null;
        try {
          el = root.querySelector(selector);
        } catch {
          el = null;
        }
        if (el) return el;

        const sanitized = sanitizeSel(selector);
        if (sanitized && sanitized !== selector) {
          try {
            el = root.querySelector(sanitized);
          } catch {
            el = null;
          }
          if (el) return el;
        }

        const stripped = stripNumIds(sanitized || selector);
        if (stripped) {
          try {
            el = root.querySelector(stripped);
          } catch {
            el = null;
          }
        }
        return el;
      }

      function escapeIdSelector(id) {
        const raw = String(id || '').trim();
        if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(raw)) {
          return `#${raw}`;
        }
        return `[id="${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
      }

      window.__stratumSafeQuerySelector = safeQuerySelector;
      window.__stratumEscapeIdSelector = escapeIdSelector;

      window.__stratumInstallObserver = function (selector) {
        if (state.observer) {
          state.observer.disconnect();
          state.observer = null;
        }
        const root = safeQuerySelector(document, selector);
        if (!root) return false;
        state.root = root;
        state.records = [];

        state.observer = new MutationObserver((mutations) => {
          state.lastMutationAt = performance.now();
          for (const m of mutations) {
            if (m.type === 'attributes') {
              const newVal =
                m.target.nodeType === Node.ELEMENT_NODE
                  ? m.target.getAttribute(m.attributeName)
                  : null;
              state.records.push({
                type: 'attributes',
                target: labelNode(m.target),
                attributeName: m.attributeName,
                oldValue: m.oldValue,
                newValue: newVal
              });
            } else if (m.type === 'characterData') {
              state.records.push({
                type: 'characterData',
                target: labelNode(m.target),
                oldValue: m.oldValue,
                newValue: m.target.nodeValue
              });
            } else if (m.type === 'childList') {
              state.records.push({
                type: 'childList',
                target: labelNode(m.target),
                addedNodes: Array.from(m.addedNodes).map(labelNode),
                removedNodes: Array.from(m.removedNodes).map(labelNode)
              });
            }
          }
        });

        state.observer.observe(root, {
          attributes: true,
          attributeOldValue: true,
          characterData: true,
          characterDataOldValue: true,
          childList: true,
          subtree: true
        });
        return true;
      };

      window.__stratumDrainMutations = function () {
        const drained = state.records.slice();
        state.records = [];
        return drained;
      };

      // Resolves once `idleMs` (150ms) elapses after the last mutation, capped at `maxMs` (800ms).
      window.__stratumWaitForIdle = function (idleMs = 150, maxMs = 800) {
        return new Promise((resolve) => {
          const startedAt = performance.now();
          const check = () => {
            const now = performance.now();
            const elapsed = now - startedAt;
            const lastEventAt = state.lastMutationAt >= startedAt ? state.lastMutationAt : startedAt;
            const quietFor = now - lastEventAt;
            if (quietFor >= idleMs || elapsed >= maxMs) {
              resolve({ elapsed: Math.round(elapsed), quietFor: Math.round(quietFor) });
              return;
            }
            const nextDelay = Math.min(40, Math.max(10, idleMs - quietFor), Math.max(10, maxMs - elapsed));
            setTimeout(check, nextDelay);
          };
          setTimeout(check, Math.min(40, idleMs));
        });
      };

      // Record selector for auto-attach if provided later
      window.__stratumPendingSelector = null;
      document.addEventListener('DOMContentLoaded', () => {
        if (window.__stratumPendingSelector) {
          window.__stratumInstallObserver(window.__stratumPendingSelector);
        }
      });
    });

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: REMOTE_GOTO_TIMEOUT_MS });
    await page.waitForTimeout(REMOTE_SETTLE_WAIT_MS);

    const observerAttached = await page.evaluate((sel) => {
      window.__stratumPendingSelector = sel;
      return window.__stratumInstallObserver(sel);
    }, rootSelector);

    if (!observerAttached) {
      throw new Error(`rootSelector "${rootSelector}" did not match any element on ${sourceLabel}`);
    }

    // Helper: capture clean snapshot of root element
    const captureSnapshot = async () =>
      page.evaluate((sel) => {
        const root = window.__stratumSafeQuerySelector(document, sel);
        if (!root) return { markup: '', textMap: {}, classMap: {}, attrMap: {} };

        function keyFor(el) {
          if (el.id) return window.__stratumEscapeIdSelector(el.id);

          const parts = [];
          let cursor = el;
          while (cursor && cursor !== root && cursor.nodeType === Node.ELEMENT_NODE) {
            if (cursor.id) {
              parts.unshift(window.__stratumEscapeIdSelector(cursor.id));
              break;
            }
            const tag = cursor.tagName.toLowerCase();
            const dataPlan = cursor.getAttribute('data-plan');
            const dataTab = cursor.getAttribute('data-tab');
            if (dataPlan) {
              parts.unshift(`${tag}[data-plan="${dataPlan}"]`);
              break;
            }
            if (dataTab) {
              parts.unshift(`${tag}[data-tab="${dataTab}"]`);
              break;
            }
            const cls = (cursor.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean)[0];
            let seg = cls ? `${tag}.${CSS.escape(cls)}` : tag;
            const parent = cursor.parentElement;
            if (parent) {
              const sameSibs = Array.from(parent.children).filter((s) => s.tagName === cursor.tagName);
              if (sameSibs.length > 1) {
                seg += `:nth-of-type(${sameSibs.indexOf(cursor) + 1})`;
              }
            }
            parts.unshift(seg);
            cursor = parent;
          }
          return parts.join(' > ') || el.tagName.toLowerCase();
        }

        const textMap = {};
        const classMap = {};
        const attrMap = {};
        const allEls = [root, ...root.querySelectorAll('*')];

        for (const el of allEls) {
          if (['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(el.tagName)) continue;
          const k = keyFor(el);
          const directText = Array.from(el.childNodes)
            .filter((n) => n.nodeType === Node.TEXT_NODE)
            .map((n) => n.textContent)
            .join('')
            .replace(/\s+/g, ' ')
            .trim();
          if (directText || el.id) {
            textMap[k] = directText;
          }
          classMap[k] = (el.getAttribute('class') || '').trim();
          const tracked = {};
          for (const attr of el.attributes) {
            if (attr.name.startsWith('aria-') || attr.name === 'value' || attr.name === 'checked') {
              tracked[attr.name] = attr.value;
            }
          }
          if (Object.keys(tracked).length > 0) {
            attrMap[k] = tracked;
          }
        }

        const clone = root.cloneNode(true);
        clone.querySelectorAll('script, style, noscript').forEach((n) => n.remove());

        return {
          markup: clone.outerHTML,
          textMap,
          classMap,
          attrMap
        };
      }, rootSelector);

    const initialSnapshot = await captureSnapshot();

    // Discover interactive controls inside rootSelector
    const interactiveControls = await page.evaluate((sel) => {
      const root = window.__stratumSafeQuerySelector(document, sel);
      if (!root) return [];

      const nodes = Array.from(
        root.querySelectorAll('button, input, select, [role="tab"], [role="switch"]')
      ).filter((el) => !el.disabled && !el.hasAttribute('disabled'));

      const controls = [];
      nodes.forEach((el, idx) => {
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        const role = (el.getAttribute('role') || '').toLowerCase();
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const ariaLabel = el.getAttribute('aria-label') || '';
        const label = ariaLabel || text || el.getAttribute('name') || el.id || `${tag}-${idx + 1}`;

        let selector;
        if (el.id) {
          selector = window.__stratumEscapeIdSelector(el.id);
        } else if (el.hasAttribute('data-plan')) {
          selector = `${tag}[data-plan="${el.getAttribute('data-plan')}"]`;
        } else if (el.hasAttribute('data-tab')) {
          selector = `${tag}[data-tab="${el.getAttribute('data-tab')}"]`;
        } else {
          // Build deterministic path relative to root
          const parts = [];
          let cursor = el;
          while (cursor && cursor !== root && cursor.nodeType === Node.ELEMENT_NODE) {
            const cTag = cursor.tagName.toLowerCase();
            if (cursor.id) {
              parts.unshift(window.__stratumEscapeIdSelector(cursor.id));
              break;
            }
            const parent = cursor.parentElement;
            const sibs = parent
              ? Array.from(parent.children).filter((s) => s.tagName === cursor.tagName)
              : [];
            const idxPart = sibs.length > 1 ? `:nth-of-type(${sibs.indexOf(cursor) + 1})` : '';
            parts.unshift(`${cTag}${idxPart}`);
            cursor = parent;
          }
          selector = `${sel} > ${parts.join(' > ')}`;
        }

        const stepperRe = /^[-−+]$|decrease|increase|decrement|increment|minus|plus/i;
        let kind = 'button';
        if (role === 'switch' || (tag === 'input' && type === 'checkbox')) {
          kind = 'switch';
        } else if (stepperRe.test(text) || stepperRe.test(ariaLabel) || /dec|inc/.test(el.id || '')) {
          kind = 'stepper';
        } else if (role === 'tab' || el.hasAttribute('data-plan') || el.hasAttribute('data-tab') || el.hasAttribute('aria-pressed')) {
          kind = 'tab';
        } else if (tag === 'select') {
          kind = 'select';
        } else if (tag === 'input') {
          kind = 'input';
        }

        const options =
          tag === 'select'
            ? Array.from(el.options).slice(0, 3).map((o) => o.value)
            : [];

        controls.push({
          index: idx,
          selector,
          tag,
          type: type || null,
          role: role || null,
          kind,
          label: label.slice(0, 60),
          ariaChecked: el.getAttribute('aria-checked'),
          ariaPressed: el.getAttribute('aria-pressed'),
          options
        });
      });

      return controls;
    }, rootSelector);

    // Build deterministic probing action plan (capped at MAX_INTERACTIVE_CONTROLS)
    const probedControls = interactiveControls.slice(0, MAX_INTERACTIVE_CONTROLS);
    const plan = [];
    for (const ctrl of probedControls) {
      if (ctrl.kind === 'switch') {
        plan.push({ control: ctrl, actionType: 'click', note: 'toggle on' });
        plan.push({ control: ctrl, actionType: 'click', note: 'toggle off' });
      } else if (ctrl.kind === 'stepper') {
        plan.push({ control: ctrl, actionType: 'click', note: 'step 1' });
        plan.push({ control: ctrl, actionType: 'click', note: 'step 2' });
      } else if (ctrl.kind === 'select' && ctrl.options.length > 1) {
        for (const val of ctrl.options) {
          plan.push({ control: ctrl, actionType: 'select', value: val, note: `select "${val}"` });
        }
      } else if (ctrl.kind === 'input' && ['text', 'search', 'number', 'email'].includes(ctrl.type || 'text')) {
        const sampleVal = ctrl.type === 'number' ? '5' : 'test';
        plan.push({ control: ctrl, actionType: 'fill', value: sampleVal, note: `fill "${sampleVal}"` });
      } else {
        plan.push({ control: ctrl, actionType: 'click', note: 'activate' });
      }
    }

    const steps = [];
    const observedDynamicClasses = new Set();

    // Execute probing sequence and record diffs
    for (let i = 0; i < plan.length; i += 1) {
      const item = plan[i];
      const ctrl = item.control;

      await page.evaluate(() => window.__stratumDrainMutations());
      const beforeSnapshot = await captureSnapshot();

      const safeCtrlSel = sanitizeCssSelector(ctrl.selector) || ctrl.selector;
      let locator = page.locator(safeCtrlSel).first();
      if ((await locator.count().catch(() => 0)) === 0) {
        const strippedSel = stripNumericIdsFromSelector(safeCtrlSel);
        if (strippedSel) {
          locator = page.locator(strippedSel).first();
        }
      }

      // Skip hidden or zero-area controls inside collapsed menus instead of waiting for timeouts
      const visible = await locator.isVisible().catch(() => false);
      const box = visible ? await locator.boundingBox().catch(() => null) : null;
      if (!visible || !box || box.width <= 0 || box.height <= 0) {
        steps.push({
          stepIndex: i,
          skipped: true,
          skipReason: 'Control is hidden or has zero-area bounding box',
          action: {
            type: item.actionType,
            controlSelector: ctrl.selector,
            controlKind: ctrl.kind,
            label: ctrl.label,
            note: item.note,
            ...(item.value !== undefined ? { value: item.value } : {})
          },
          beforeSnapshot,
          afterSnapshot: beforeSnapshot,
          domDiffs: [],
          textChanges: [],
          classChanges: []
        });
        continue;
      }

      let actionError = null;
      try {
        if (item.actionType === 'click') {
          await locator.click({ timeout: ACTION_TIMEOUT_MS, force: false });
        } else if (item.actionType === 'select') {
          await locator.selectOption(item.value, { timeout: ACTION_TIMEOUT_MS });
        } else if (item.actionType === 'fill') {
          await locator.fill(item.value, { timeout: ACTION_TIMEOUT_MS, force: false });
        }
      } catch (err) {
        actionError = err.message;
      }

      await page.evaluate(
        ({ idleMs, maxMs }) => window.__stratumWaitForIdle(idleMs, maxMs),
        { idleMs: PROBE_IDLE_MS, maxMs: PROBE_MAX_WAIT_MS }
      );
      const domDiffs = await page.evaluate(() => window.__stratumDrainMutations());
      const afterSnapshot = await captureSnapshot();

      const textChanges = diffTextMaps(beforeSnapshot.textMap, afterSnapshot.textMap);
      const classChanges = diffClassMaps(beforeSnapshot.classMap, afterSnapshot.classMap);
      for (const ch of classChanges) {
        for (const cls of [...ch.added, ...ch.removed]) {
          observedDynamicClasses.add(cls);
        }
      }

      steps.push({
        stepIndex: i,
        action: {
          type: item.actionType,
          controlSelector: ctrl.selector,
          controlKind: ctrl.kind,
          label: ctrl.label,
          note: item.note,
          ...(item.value !== undefined ? { value: item.value } : {}),
          ...(actionError ? { error: actionError } : {})
        },
        beforeSnapshot,
        afterSnapshot,
        domDiffs,
        textChanges,
        classChanges
      });
    }

    // Re-extract CSS via CDP helper from staticExtractor.js using all dynamically observed classes
    // (reload-free: initial styles are identical in stylesheet rules plus state/transition rules!)
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');

    const rootMeta = await page.evaluate((sel) => {
      const el = window.__stratumSafeQuerySelector(document, sel);
      if (!el) return null;
      return {
        id: el.id || null,
        type: el.tagName.toLowerCase(),
        attributes: el.id ? { id: el.id } : {},
        domPath: sel,
        eventListeners: []
      };
    }, rootSelector);

    const cssResult = await extractCssViaCdp(
      page,
      cdp,
      [],
      rootMeta ? [rootMeta] : [],
      [...observedDynamicClasses]
    );

    const stepsWithChanges = steps.filter(
      (s) => s.textChanges.length > 0 || s.classChanges.length > 0 || s.domDiffs.length > 0
    );
    const skippedSteps = steps.filter((s) => s.skipped).length;
    const status = stepsWithChanges.length > 0 ? 'behavioral' : 'static-noop';

    const trace = {
      source: sourceLabel,
      rootSelector,
      slug: finalSlug,
      status,
      confidence: status,
      createdAt: new Date().toISOString(),
      initialMarkup: initialSnapshot.markup,
      initialStyles: cssResult.css,
      cssStats: {
        ruleCount: cssResult.ruleCount,
        customPropertyCount: cssResult.customPropertyCount,
        resolvedNodeCount: cssResult.resolvedNodeCount,
        observedDynamicClasses: [...observedDynamicClasses]
      },
      interactiveControls,
      networkLog: {
        blockedMutations,
        mockedGets
      },
      steps
    };

    const vaultPath = path.resolve(process.cwd(), vaultDir, finalSlug);
    await mkdir(vaultPath, { recursive: true });
    const tracePath = path.join(vaultPath, 'trace.json');
    await writeFile(tracePath, JSON.stringify(trace, null, 2), 'utf8');

    // Clear summary log
    console.log(`Probed ${sourceLabel} (${rootSelector}) -> ${path.relative(process.cwd(), tracePath)}`);
    console.log(
      `  Status: ${status} | Controls: ${interactiveControls.length} | Steps: ${steps.length} (${stepsWithChanges.length} transitioned, ${skippedSteps} hidden skipped)`
    );
    console.log(
      `  CSS: ${cssResult.ruleCount} rules, ${cssResult.customPropertyCount} :host vars | Observed classes: ${[...observedDynamicClasses].join(', ') || 'none'}`
    );
    console.log(
      `  Network: ${blockedMutations.length} mutations blocked, ${mockedGets.length} GET responses mocked`
    );
    for (const s of steps) {
      const tSummary = s.textChanges.length;
      const cSummary = s.classChanges.length;
      const dSummary = s.domDiffs.length;
      console.log(
        `  [${s.stepIndex}] ${s.action.type} ${s.action.controlSelector} (${s.action.note}) -> ${dSummary} mutations, ${tSummary} text changes, ${cSummary} class changes`
      );
    }

    return { trace, tracePath, vaultPath };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const [source, rootSelector, slug] = process.argv.slice(2);
  if (!source || !rootSelector) {
    console.error('Usage: node src/extractor/behavioralProbe.js <sourceUrlOrFile> <rootSelector> [slug]');
    process.exit(1);
  }
  probeFeature({ source, rootSelector, slug }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
