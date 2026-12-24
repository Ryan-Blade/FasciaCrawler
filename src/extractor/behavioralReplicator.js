import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import esbuild from 'esbuild';
import { chromium } from 'playwright';

const DEFAULT_VAULT_DIR = 'vault';
const VIEWPORT = { width: 1280, height: 900 };
const REPLAY_SETTLE_MS = 100;

function slugify(value) {
  const cleaned = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'widget';
}

function parseNumericToken(str) {
  if (typeof str !== 'string') return null;
  const m = str.trim().match(/^([^0-9-]*)(-?\d+(?:\.\d+)?)(.*)$/);
  if (!m) return null;
  return { prefix: m[1], value: Number(m[2]), suffix: m[3], raw: str };
}

function isPureIntegerString(str) {
  return typeof str === 'string' && /^-?\d+$/.test(str.trim());
}

/**
 * Optional LLM-assisted synthesizer stub (e.g., local Ollama via OLLAMA_URL).
 * Never required — the deterministic state-machine synthesizer runs out of the box
 * with zero external API keys.
 */
export async function synthesizeWithLLM(trace, options = {}) {
  const ollamaUrl = options.ollamaUrl || process.env.OLLAMA_URL;
  if (!ollamaUrl) {
    return null;
  }

  const model = options.model || process.env.OLLAMA_MODEL || 'codellama';
  const endpoint = `${ollamaUrl.replace(/\/+$/, '')}/api/generate`;
  const prompt = [
    'Generate a clean vanilla ES module exporting function init(shadowRoot) that reproduces these recorded UI transitions.',
    'Do not reference document; query only shadowRoot.',
    JSON.stringify({
      rootSelector: trace.rootSelector,
      interactiveControls: trace.interactiveControls,
      steps: trace.steps.map((s) => ({
        action: s.action,
        textChanges: s.textChanges,
        classChanges: s.classChanges
      }))
    })
  ].join('\n\n');

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, stream: false })
  });
  if (!res.ok) {
    throw new Error(`Ollama request failed: HTTP ${res.status}`);
  }
  const payload = await res.json();
  return typeof payload.response === 'string' ? payload.response : null;
}

/**
 * Infers boolean toggles, mutually exclusive tab/card groups, numeric steppers,
 * and derived text/price outputs strictly from recorded behavioral trace diffs.
 * Never reads the original page's source JavaScript.
 */
function inferStateMachine(trace) {
  const steps = trace.steps || [];
  const controls = trace.interactiveControls || [];
  const initialSnapshot = steps[0]?.beforeSnapshot || { textMap: {}, classMap: {}, attrMap: {} };

  // Group steps by controlSelector
  const stepsByControl = new Map();
  for (const s of steps) {
    const sel = s.action.controlSelector;
    if (!stepsByControl.has(sel)) stepsByControl.set(sel, []);
    stepsByControl.get(sel).push(s);
  }

  // 1. Detect boolean toggles (repeated clicks invert class/attr/text changes)
  const toggles = [];
  const toggleSelectors = new Set();
  for (const ctrl of controls) {
    const cSteps = stepsByControl.get(ctrl.selector) || [];
    if (cSteps.length < 2) continue;

    const first = cSteps[0];
    const second = cSteps[1];
    const firstClassMap = new Map(first.classChanges.map((c) => [c.selector, c]));
    const secondClassMap = new Map(second.classChanges.map((c) => [c.selector, c]));

    const invertsClasses =
      first.classChanges.length > 0 &&
      first.classChanges.length === second.classChanges.length &&
      first.classChanges.every((ch) => {
        const inv = secondClassMap.get(ch.selector);
        if (!inv) return false;
        const a1 = [...ch.added].sort().join(',');
        const r1 = [...ch.removed].sort().join(',');
        const a2 = [...inv.added].sort().join(',');
        const r2 = [...inv.removed].sort().join(',');
        return a1 === r2 && r1 === a2;
      });

    const firstTextMap = new Map(first.textChanges.map((t) => [t.selector, t]));
    const secondTextMap = new Map(second.textChanges.map((t) => [t.selector, t]));
    const invertsText =
      first.textChanges.length > 0 &&
      first.textChanges.every((t) => {
        const inv = secondTextMap.get(t.selector);
        return inv && inv.before === t.after && inv.after === t.before;
      });

    if (invertsClasses || (ctrl.kind === 'switch' && invertsText)) {
      const classFlips = [];
      for (const ch of first.classChanges) {
        for (const cls of ch.added) classFlips.push({ selector: ch.selector, className: cls, whenOn: true });
        for (const cls of ch.removed) classFlips.push({ selector: ch.selector, className: cls, whenOn: false });
      }

      // Detect aria attribute flips (e.g., aria-checked false <-> true)
      const attrFlips = [];
      for (const sel of Object.keys(first.afterSnapshot?.attrMap || {})) {
        const bAttrs = first.beforeSnapshot?.attrMap?.[sel] || {};
        const aAttrs = first.afterSnapshot?.attrMap?.[sel] || {};
        for (const [attr, afterVal] of Object.entries(aAttrs)) {
          const beforeVal = bAttrs[attr];
          if (beforeVal !== undefined && beforeVal !== afterVal) {
            attrFlips.push({ selector: sel, attr, offValue: beforeVal, onValue: afterVal });
          }
        }
      }

      // Pure 2-state text flips (exclude ones that are later modeled as derived formulas)
      const textFlips = [];
      for (const t of first.textChanges) {
        const inv = secondTextMap.get(t.selector);
        if (inv && inv.before === t.after && inv.after === t.before) {
          textFlips.push({ selector: t.selector, offValue: t.before, onValue: t.after });
        }
      }

      toggles.push({
        selector: ctrl.selector,
        initial: false,
        classFlips,
        attrFlips,
        textFlips
      });
      toggleSelectors.add(ctrl.selector);
      void firstClassMap;
      void firstTextMap;
    }
  }

  // 2. Detect mutually exclusive selection groups (tab/card clicks swap a shared active class)
  const tabGroups = [];
  const tabSelectors = new Set();
  const tabCandidates = controls.filter((c) => !toggleSelectors.has(c.selector));
  const groupBuckets = new Map(); // activeClass -> array of { control, step, ariaAttr }

  for (const ctrl of tabCandidates) {
    const cSteps = stepsByControl.get(ctrl.selector) || [];
    if (cSteps.length === 0) continue;
    const step = cSteps[0];
    const addedOnSelf = step.classChanges.find(
      (c) => c.selector === ctrl.selector && c.added.length === 1
    );
    const removedFromOther = step.classChanges.find(
      (c) =>
        c.selector !== ctrl.selector &&
        addedOnSelf &&
        c.removed.includes(addedOnSelf.added[0])
    );

    if (addedOnSelf && (removedFromOther || ctrl.kind === 'tab')) {
      const cls = addedOnSelf.added[0];
      if (!groupBuckets.has(cls)) groupBuckets.set(cls, []);

      // Detect aria attribute flip (e.g., aria-pressed)
      let ariaAttr = null;
      const bAttrs = step.beforeSnapshot?.attrMap?.[ctrl.selector] || {};
      const aAttrs = step.afterSnapshot?.attrMap?.[ctrl.selector] || {};
      for (const attr of ['aria-pressed', 'aria-selected', 'aria-checked']) {
        if (aAttrs[attr] === 'true' && bAttrs[attr] !== 'true') {
          ariaAttr = attr;
          break;
        }
      }

      groupBuckets.get(cls).push({
        selector: ctrl.selector,
        step,
        removedFrom: removedFromOther?.selector || null,
        ariaAttr
      });
    }
  }

  for (const [activeClass, entries] of groupBuckets.entries()) {
    const seen = new Set(entries.map((e) => e.selector));
    // Include any sibling that had the active class initially even if not clicked
    for (const e of entries) {
      if (e.removedFrom && !seen.has(e.removedFrom)) {
        seen.add(e.removedFrom);
        entries.push({
          selector: e.removedFrom,
          step: null,
          removedFrom: null,
          ariaAttr: entries[0].ariaAttr
        });
      }
    }

    if (entries.length < 2) continue;

    // Determine initial active selector from initialSnapshot
    let initialActive = entries[0].selector;
    for (const e of entries) {
      const initClasses = (initialSnapshot.classMap?.[e.selector] || '').split(/\s+/);
      if (initClasses.includes(activeClass)) {
        initialActive = e.selector;
        break;
      }
    }

    const ariaAttr = entries.find((e) => e.ariaAttr)?.ariaAttr || null;
    const optionSelectors = entries.map((e) => e.selector);
    optionSelectors.forEach((sel) => tabSelectors.add(sel));

    tabGroups.push({
      activeClass,
      ariaAttr,
      initialActive,
      options: optionSelectors
    });
  }

  // 3. Detect numeric counters / steppers
  const counterBuckets = new Map(); // targetSelector -> { selector, initial, actions: [] }
  const stepperSelectors = new Set();

  for (const ctrl of controls) {
    if (toggleSelectors.has(ctrl.selector) || tabSelectors.has(ctrl.selector)) continue;
    const cSteps = stepsByControl.get(ctrl.selector) || [];
    if (cSteps.length === 0) continue;

    for (const s of cSteps) {
      for (const tc of s.textChanges) {
        if (!isPureIntegerString(tc.before) || !isPureIntegerString(tc.after)) continue;
        const delta = Number(tc.after) - Number(tc.before);
        if (delta === 0) continue;

        if (!counterBuckets.has(tc.selector)) {
          const initVal = Number(initialSnapshot.textMap?.[tc.selector] ?? tc.before);
          counterBuckets.set(tc.selector, {
            selector: tc.selector,
            initial: initVal,
            min: null,
            max: null,
            actions: new Map()
          });
        }
        const bucket = counterBuckets.get(tc.selector);
        if (!bucket.actions.has(ctrl.selector)) {
          bucket.actions.set(ctrl.selector, { selector: ctrl.selector, delta });
        }
        stepperSelectors.add(ctrl.selector);
      }
    }
  }

  const counters = [...counterBuckets.values()].map((b) => {
    const actions = [...b.actions.values()];
    const hasDecrement = actions.some((a) => a.delta < 0);
    // Infer natural non-zero minimum if decremented down to 1 (common seat/qty stepper floor)
    let observedMin = b.initial;
    for (const s of steps) {
      const val = s.afterSnapshot?.textMap?.[b.selector];
      if (isPureIntegerString(val)) {
        observedMin = Math.min(observedMin, Number(val));
      }
    }
    const inferredMin = hasDecrement && observedMin >= 1 ? 1 : null;
    return {
      selector: b.selector,
      initial: b.initial,
      min: inferredMin,
      max: b.max,
      actions
    };
  });

  // 4. Simulate abstract state at every step to infer derived total & summary formulas
  const primaryToggle = toggles[0] || null;
  const primaryTab = tabGroups[0] || null;
  const primaryCounter = counters[0] || null;

  const stateTimeline = [];
  let simToggle = primaryToggle ? primaryToggle.initial : false;
  let simTab = primaryTab ? primaryTab.initialActive : null;
  let simCount = primaryCounter ? primaryCounter.initial : 1;

  for (const s of steps) {
    const sel = s.action.controlSelector;
    if (primaryToggle && sel === primaryToggle.selector) {
      simToggle = !simToggle;
    } else if (primaryTab && primaryTab.options.includes(sel)) {
      simTab = sel;
    } else if (primaryCounter) {
      const act = primaryCounter.actions.find((a) => a.selector === sel);
      if (act) {
        let next = simCount + act.delta;
        if (primaryCounter.min !== null) next = Math.max(primaryCounter.min, next);
        if (primaryCounter.max !== null) next = Math.min(primaryCounter.max, next);
        simCount = next;
      }
    }
    stateTimeline.push({ step: s, toggle: simToggle, tab: simTab, count: simCount });
  }

  // 4a. Detect multiplicative numeric total output: value == unitPrice(tab, toggle) * count
  let derivedTotal = null;
  if (primaryTab) {
    const candidateSelectors = new Set();
    for (const s of steps) {
      for (const tc of s.textChanges) {
        if (primaryCounter && tc.selector === primaryCounter.selector) continue;
        if (parseNumericToken(tc.after)) {
          candidateSelectors.add(tc.selector);
        }
      }
    }

    for (const sel of candidateSelectors) {
      const initRaw = initialSnapshot.textMap?.[sel];
      const parsedInit = parseNumericToken(initRaw);
      if (!parsedInit) continue;

      // Require that every step changing tab/toggle/count yields consistent unit prices
      const unitPrices = new Map(); // `${tab}|${toggle}` -> unitPrice
      let prefix = parsedInit.prefix;
      let suffix = parsedInit.suffix;
      let valid = true;
      let observations = 0;

      const checkObs = (tabVal, toggleVal, countVal, rawText) => {
        const p = parseNumericToken(rawText);
        if (!p || p.prefix !== prefix || p.suffix !== suffix || countVal === 0) {
          valid = false;
          return;
        }
        const unit = p.value / countVal;
        if (!Number.isFinite(unit) || Math.abs(unit - Math.round(unit * 100) / 100) > 1e-6) {
          valid = false;
          return;
        }
        const key = `${tabVal}|${toggleVal}`;
        if (unitPrices.has(key) && Math.abs(unitPrices.get(key) - unit) > 1e-6) {
          valid = false;
          return;
        }
        unitPrices.set(key, unit);
        observations += 1;
      };

      checkObs(primaryTab.initialActive, primaryToggle ? primaryToggle.initial : false, primaryCounter ? primaryCounter.initial : 1, initRaw);
      for (const entry of stateTimeline) {
        const raw = entry.step.afterSnapshot?.textMap?.[sel];
        if (raw !== undefined) {
          checkObs(entry.tab, entry.toggle, entry.count, raw);
        }
      }

      if (valid && observations >= 2 && unitPrices.size >= 2) {
        // Fill any unobserved (tab, toggle) pair via learned toggle ratio (e.g., 24/30 = 0.8)
        let toggleRatio = 1;
        if (primaryToggle) {
          for (const opt of primaryTab.options) {
            const offP = unitPrices.get(`${opt}|false`);
            const onP = unitPrices.get(`${opt}|true`);
            if (offP && onP) {
              toggleRatio = Math.round((onP / offP) * 10000) / 10000;
              break;
            }
          }
        }

        const priceTable = {};
        for (const opt of primaryTab.options) {
          const offP = unitPrices.get(`${opt}|false`);
          const onP = unitPrices.get(`${opt}|true`);
          priceTable[opt] = {
            off: offP ?? (onP !== undefined ? Math.round(onP / toggleRatio) : 0),
            on: onP ?? (offP !== undefined ? Math.round(offP * toggleRatio) : 0)
          };
        }

        derivedTotal = {
          selector: sel,
          prefix,
          suffix,
          priceTable
        };
        break;
      }
    }
  }

  // 4b. Detect delimited summary output (e.g., "Pro · 3 seats · Monthly")
  let derivedSummary = null;
  const candidateDelims = [' · ', ' | ', ' — ', ' - ', ' / '];
  for (const sel of Object.keys(initialSnapshot.textMap || {})) {
    if (derivedTotal && sel === derivedTotal.selector) continue;
    if (primaryCounter && sel === primaryCounter.selector) continue;
    const initStr = initialSnapshot.textMap[sel];
    if (!initStr) continue;

    const delim = candidateDelims.find((d) => initStr.includes(d));
    if (!delim) continue;

    const initParts = initStr.split(delim);
    if (initParts.length < 2) continue;

    // Collect every step's split parts
    const rows = [
      { tab: primaryTab?.initialActive || null, toggle: primaryToggle ? primaryToggle.initial : false, count: primaryCounter ? primaryCounter.initial : 1, parts: initParts }
    ];
    let consistentParts = true;
    for (const entry of stateTimeline) {
      const raw = entry.step.afterSnapshot?.textMap?.[sel];
      if (!raw) continue;
      const parts = raw.split(delim);
      if (parts.length !== initParts.length) {
        consistentParts = false;
        break;
      }
      rows.push({ tab: entry.tab, toggle: entry.toggle, count: entry.count, parts });
    }
    if (!consistentParts || rows.length < 2) continue;

    const segmentSpecs = [];
    let matchedCount = 0;

    for (let pIdx = 0; pIdx < initParts.length; pIdx += 1) {
      const colValues = rows.map((r) => r.parts[pIdx]);
      const uniqueVals = new Set(colValues);

      // Constant literal segment
      if (uniqueVals.size === 1) {
        segmentSpecs.push({ kind: 'literal', value: colValues[0] });
        continue;
      }

      // Check if segment tracks active tab option label
      if (primaryTab) {
        const byTab = new Map();
        let ok = true;
        for (const r of rows) {
          if (byTab.has(r.tab) && byTab.get(r.tab) !== r.parts[pIdx]) {
            ok = false;
            break;
          }
          byTab.set(r.tab, r.parts[pIdx]);
        }
        if (ok && byTab.size > 1) {
          segmentSpecs.push({ kind: 'tabLabel', map: Object.fromEntries(byTab.entries()) });
          matchedCount += 1;
          continue;
        }
      }

      // Check if segment tracks counter value with singular/plural noun (e.g., "1 seat" / "3 seats")
      if (primaryCounter) {
        let singular = null;
        let plural = null;
        let ok = true;
        for (const r of rows) {
          const m = r.parts[pIdx].trim().match(/^(-?\d+)(\s+.*)?$/);
          if (!m || Number(m[1]) !== r.count) {
            ok = false;
            break;
          }
          const unit = m[2] || '';
          if (Math.abs(r.count) === 1) singular = unit;
          else plural = unit;
        }
        if (ok) {
          segmentSpecs.push({
            kind: 'counter',
            singular: singular ?? plural ?? '',
            plural: plural ?? singular ?? ''
          });
          matchedCount += 1;
          continue;
        }
      }

      // Check if segment tracks toggle state (including optional embedded annual/total formula!)
      if (primaryToggle) {
        let offTemplate = null;
        let onTemplate = null;
        let ok = true;
        for (const r of rows) {
          const rawSeg = r.parts[pIdx];
          let tpl = { mode: 'literal', text: rawSeg };

          if (derivedTotal) {
            const unit = derivedTotal.priceTable[r.tab]?.[r.toggle ? 'on' : 'off'] ?? 0;
            const total = unit * r.count;
            // Detect embedded multiplier like "(billed $864/yr)" where 864 = total * 12
            const numMatch = rawSeg.match(/\d+(?:\.\d+)?/);
            if (numMatch && total > 0) {
              const numVal = Number(numMatch[0]);
              const mult = numVal / total;
              if (Number.isInteger(mult) && mult >= 1 && mult <= 100) {
                const start = numMatch.index;
                const end = start + numMatch[0].length;
                tpl = {
                  mode: 'scaledTotal',
                  before: rawSeg.slice(0, start),
                  after: rawSeg.slice(end),
                  multiplier: mult
                };
              }
            }
          }

          if (r.toggle) {
            if (onTemplate && JSON.stringify(onTemplate) !== JSON.stringify(tpl)) {
              ok = false;
              break;
            }
            onTemplate = tpl;
          } else {
            if (offTemplate && JSON.stringify(offTemplate) !== JSON.stringify(tpl)) {
              ok = false;
              break;
            }
            offTemplate = tpl;
          }
        }
        if (ok && (offTemplate || onTemplate)) {
          segmentSpecs.push({
            kind: 'toggleText',
            off: offTemplate || onTemplate,
            on: onTemplate || offTemplate
          });
          matchedCount += 1;
          continue;
        }
      }

      // Fallback unmodeled dynamic segment
      segmentSpecs.push({ kind: 'literal', value: initParts[pIdx] });
    }

    if (matchedCount >= 1) {
      derivedSummary = { selector: sel, delim, segments: segmentSpecs };
      break;
    }
  }

  // Remove derived total/summary selectors from toggle textFlips so they are driven by state formula
  for (const t of toggles) {
    t.textFlips = t.textFlips.filter(
      (f) =>
        (!derivedTotal || f.selector !== derivedTotal.selector) &&
        (!derivedSummary || f.selector !== derivedSummary.selector)
    );
  }

  // 5. Fallback direct transition actions for any unhandled controls
  const fallbackActions = [];
  for (const ctrl of controls) {
    if (
      toggleSelectors.has(ctrl.selector) ||
      tabSelectors.has(ctrl.selector) ||
      stepperSelectors.has(ctrl.selector)
    ) {
      continue;
    }
    const cSteps = stepsByControl.get(ctrl.selector) || [];
    if (cSteps.length === 0) continue;
    const s = cSteps[0];
    if (s.textChanges.length === 0 && s.classChanges.length === 0) continue;
    fallbackActions.push({
      selector: ctrl.selector,
      actionType: s.action.type || 'click',
      textUpdates: s.textChanges.map((tc) => ({ selector: tc.selector, value: tc.after })),
      classUpdates: s.classChanges.map((cc) => ({ selector: cc.selector, added: cc.added, removed: cc.removed }))
    });
  }

  return { toggles, tabGroups, counters, derivedTotal, derivedSummary, fallbackActions };
}

function generateBehaviorJs(model) {
  const { toggles, tabGroups, counters, derivedTotal, derivedSummary, fallbackActions } = model;
  const primaryToggle = toggles[0] || null;
  const primaryTab = tabGroups[0] || null;
  const primaryCounter = counters[0] || null;

  const lines = [];
  lines.push('// Clean-room behavioral synthesis generated from trace.json (never read original JS).');
  lines.push('// All DOM queries are scoped strictly to shadowRoot.');
  lines.push('export function init(shadowRoot) {');
  lines.push('  const state = {');
  if (primaryToggle) lines.push(`    toggleOn: ${primaryToggle.initial},`);
  if (primaryTab) lines.push(`    activeOption: ${JSON.stringify(primaryTab.initialActive)},`);
  if (primaryCounter) lines.push(`    count: ${primaryCounter.initial},`);
  lines.push('  };');
  lines.push('');

  if (derivedTotal) {
    lines.push(`  const PRICE_TABLE = ${JSON.stringify(derivedTotal.priceTable, null, 2).replace(/\n/g, '\n  ')};`);
    lines.push('');
  }

  if (derivedSummary) {
    lines.push(`  const SUMMARY_CONFIG = ${JSON.stringify(derivedSummary, null, 2).replace(/\n/g, '\n  ')};`);
    lines.push('');
  }

  if (primaryToggle) {
    lines.push(`  const TOGGLE_CONFIG = ${JSON.stringify(primaryToggle, null, 2).replace(/\n/g, '\n  ')};`);
    lines.push('');
  }

  if (primaryTab) {
    lines.push(`  const TAB_CONFIG = ${JSON.stringify(primaryTab, null, 2).replace(/\n/g, '\n  ')};`);
    lines.push('');
  }

  if (primaryCounter) {
    lines.push(`  const COUNTER_CONFIG = ${JSON.stringify(primaryCounter, null, 2).replace(/\n/g, '\n  ')};`);
    lines.push('');
  }

  // Helper to resolve element inside shadowRoot
  lines.push('  function qs(selector) {');
  lines.push('    return shadowRoot.querySelector(selector);');
  lines.push('  }');
  lines.push('');

  lines.push('  function render() {');
  if (primaryToggle) {
    lines.push('    for (const flip of TOGGLE_CONFIG.classFlips) {');
    lines.push('      const el = qs(flip.selector);');
    lines.push('      if (el) el.classList.toggle(flip.className, flip.whenOn ? state.toggleOn : !state.toggleOn);');
    lines.push('    }');
    lines.push('    for (const attrFlip of TOGGLE_CONFIG.attrFlips) {');
    lines.push('      const el = qs(attrFlip.selector);');
    lines.push('      if (el) el.setAttribute(attrFlip.attr, state.toggleOn ? attrFlip.onValue : attrFlip.offValue);');
    lines.push('    }');
    lines.push('    for (const textFlip of TOGGLE_CONFIG.textFlips) {');
    lines.push('      const el = qs(textFlip.selector);');
    lines.push('      if (el) el.textContent = state.toggleOn ? textFlip.onValue : textFlip.offValue;');
    lines.push('    }');
    lines.push('');
  }

  if (primaryTab) {
    lines.push('    for (const optSelector of TAB_CONFIG.options) {');
    lines.push('      const el = qs(optSelector);');
    lines.push('      const isActive = optSelector === state.activeOption;');
    lines.push('      if (!el) continue;');
    lines.push('      el.classList.toggle(TAB_CONFIG.activeClass, isActive);');
    lines.push('      if (TAB_CONFIG.ariaAttr) el.setAttribute(TAB_CONFIG.ariaAttr, isActive ? "true" : "false");');
    lines.push('    }');
    lines.push('');
  }

  if (primaryCounter) {
    lines.push('    const counterEl = qs(COUNTER_CONFIG.selector);');
    lines.push('    if (counterEl) counterEl.textContent = String(state.count);');
    lines.push('');
  }

  if (derivedTotal) {
    lines.push(`    const unitPrice = (PRICE_TABLE[state.activeOption] || { off: 0, on: 0 })[state.toggleOn ? "on" : "off"];`);
    lines.push(`    const total = unitPrice * ${primaryCounter ? 'state.count' : '1'};`);
    lines.push(`    const totalEl = qs(${JSON.stringify(derivedTotal.selector)});`);
    lines.push(`    if (totalEl) totalEl.textContent = ${JSON.stringify(derivedTotal.prefix)} + total + ${JSON.stringify(derivedTotal.suffix)};`);
    lines.push('');
  } else {
    lines.push('    const total = 0;');
  }

  if (derivedSummary) {
    lines.push('    const summaryEl = qs(SUMMARY_CONFIG.selector);');
    lines.push('    if (summaryEl) {');
    lines.push('      const parts = SUMMARY_CONFIG.segments.map((seg) => {');
    lines.push('        if (seg.kind === "literal") return seg.value;');
    lines.push('        if (seg.kind === "tabLabel") return seg.map[state.activeOption] || "";');
    lines.push('        if (seg.kind === "counter") return state.count + (Math.abs(state.count) === 1 ? seg.singular : seg.plural);');
    lines.push('        if (seg.kind === "toggleText") {');
    lines.push('          const tpl = state.toggleOn ? seg.on : seg.off;');
    lines.push('          if (tpl.mode === "scaledTotal") return tpl.before + (total * tpl.multiplier) + tpl.after;');
    lines.push('          return tpl.text;');
    lines.push('        }');
    lines.push('        return "";');
    lines.push('      });');
    lines.push('      summaryEl.textContent = parts.join(SUMMARY_CONFIG.delim);');
    lines.push('    }');
    lines.push('');
  }

  lines.push('  }');
  lines.push('');

  if (primaryToggle) {
    lines.push('  const toggleEl = qs(TOGGLE_CONFIG.selector);');
    lines.push('  if (toggleEl) {');
    lines.push('    toggleEl.addEventListener("click", () => {');
    lines.push('      state.toggleOn = !state.toggleOn;');
    lines.push('      render();');
    lines.push('    });');
    lines.push('  }');
    lines.push('');
  }

  if (primaryTab) {
    lines.push('  for (const optSelector of TAB_CONFIG.options) {');
    lines.push('    const el = qs(optSelector);');
    lines.push('    if (!el) continue;');
    lines.push('    el.addEventListener("click", () => {');
    lines.push('      state.activeOption = optSelector;');
    lines.push('      render();');
    lines.push('    });');
    lines.push('  }');
    lines.push('');
  }

  if (primaryCounter) {
    lines.push('  for (const act of COUNTER_CONFIG.actions) {');
    lines.push('    const el = qs(act.selector);');
    lines.push('    if (!el) continue;');
    lines.push('    el.addEventListener("click", () => {');
    lines.push('      let next = state.count + act.delta;');
    lines.push('      if (COUNTER_CONFIG.min !== null) next = Math.max(COUNTER_CONFIG.min, next);');
    lines.push('      if (COUNTER_CONFIG.max !== null) next = Math.min(COUNTER_CONFIG.max, next);');
    lines.push('      state.count = next;');
    lines.push('      render();');
    lines.push('    });');
    lines.push('  }');
    lines.push('');
  }

  if (fallbackActions.length > 0) {
    lines.push(`  const FALLBACK_ACTIONS = ${JSON.stringify(fallbackActions, null, 2).replace(/\n/g, '\n  ')};`);
    lines.push('  for (const action of FALLBACK_ACTIONS) {');
    lines.push('    const el = qs(action.selector);');
    lines.push('    if (!el) continue;');
    lines.push('    el.addEventListener(action.actionType || "click", () => {');
    lines.push('      for (const u of action.textUpdates) {');
    lines.push('        const target = qs(u.selector);');
    lines.push('        if (target) target.textContent = u.value;');
    lines.push('      }');
    lines.push('      for (const c of action.classUpdates) {');
    lines.push('        const target = qs(c.selector);');
    lines.push('        if (!target) continue;');
    lines.push('        for (const cls of c.added) target.classList.add(cls);');
    lines.push('        for (const cls of c.removed) target.classList.remove(cls);');
    lines.push('      }');
    lines.push('    });');
    lines.push('  }');
    lines.push('');
  }

  lines.push('  render();');
  lines.push('}');
  lines.push('');

  const code = lines.join('\n');
  acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  return code;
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

class StratumReplicatedWidget extends HTMLElement {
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
  customElements.define(TAG_NAME, StratumReplicatedWidget);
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

function normalizeTextChangeKey(changes) {
  return [...changes]
    .map((c) => `${c.selector}::${c.before}→${c.after}`)
    .sort();
}

function normalizeClassChangeKey(changes) {
  return [...changes]
    .map((c) => `${c.selector}::+${[...c.added].sort().join(',')}:-${[...c.removed].sort().join(',')}`)
    .sort();
}

/**
 * Replays every recorded trace step against the freshly bundled <stratum-<slug>>
 * inside a blank HTML page in headless Chromium and computes an honest matchRate.
 */
async function verifyByDifferentialReplay({ vaultPath, tagName, bundlePath, trace }) {
  const replayPagePath = path.join(vaultPath, '_replay_verify.html');
  const relBundle = path.relative(vaultPath, bundlePath).replace(/\\/g, '/');
  await writeFile(
    replayPagePath,
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"></head><body><script src="${relBundle}"></script><${tagName}></${tagName}></body></html>`,
    'utf8'
  );

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(pathToFileURL(replayPagePath).href, { waitUntil: 'load' });
    await page.waitForTimeout(100);

    const captureShadowSnapshot = async () =>
      page.evaluate(
        ({ tag, rootSel }) => {
          const host = document.querySelector(tag);
          const shadow = host?.shadowRoot;
          if (!shadow) return { textMap: {}, classMap: {} };
          const root = shadow.querySelector(rootSel) || shadow.firstElementChild;
          if (!root) return { textMap: {}, classMap: {} };

          function keyFor(el) {
            if (el.id) return `#${el.id}`;
            const parts = [];
            let cursor = el;
            while (cursor && cursor !== root && cursor.nodeType === Node.ELEMENT_NODE) {
              if (cursor.id) {
                parts.unshift(`#${cursor.id}`);
                break;
              }
              const tagName = cursor.tagName.toLowerCase();
              const dataPlan = cursor.getAttribute('data-plan');
              const dataTab = cursor.getAttribute('data-tab');
              if (dataPlan) {
                parts.unshift(`${tagName}[data-plan="${dataPlan}"]`);
                break;
              }
              if (dataTab) {
                parts.unshift(`${tagName}[data-tab="${dataTab}"]`);
                break;
              }
              const cls = (cursor.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean)[0];
              let seg = cls ? `${tagName}.${cls}` : tagName;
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
          for (const el of [root, ...root.querySelectorAll('*')]) {
            if (['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(el.tagName)) continue;
            const k = keyFor(el);
            const directText = Array.from(el.childNodes)
              .filter((n) => n.nodeType === Node.TEXT_NODE)
              .map((n) => n.textContent)
              .join('')
              .replace(/\s+/g, ' ')
              .trim();
            if (directText || el.id) textMap[k] = directText;
            classMap[k] = (el.getAttribute('class') || '').trim();
          }
          return { textMap, classMap };
        },
        { tag: tagName, rootSel: trace.rootSelector }
      );

    const diffTexts = (b, a) => {
      const out = [];
      for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
        if ((b[k] ?? null) !== (a[k] ?? null)) {
          out.push({ selector: k, before: b[k] ?? null, after: a[k] ?? null });
        }
      }
      return out;
    };

    const diffClasses = (b, a) => {
      const out = [];
      for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
        const bs = new Set((b[k] || '').split(/\s+/).filter(Boolean));
        const as = new Set((a[k] || '').split(/\s+/).filter(Boolean));
        const added = [...as].filter((x) => !bs.has(x));
        const removed = [...bs].filter((x) => !as.has(x));
        if (added.length > 0 || removed.length > 0) out.push({ selector: k, added, removed });
      }
      return out;
    };

    const diffs = [];
    const results = [];
    let passedSteps = 0;

    for (const step of trace.steps || []) {
      const before = await captureShadowSnapshot();
      const actionResult = await page.evaluate(
        ({ tag, act }) => {
          const shadow = document.querySelector(tag)?.shadowRoot;
          if (!shadow) return { ok: false, error: 'Missing shadowRoot' };
          const target = shadow.querySelector(act.controlSelector);
          if (!target) return { ok: false, error: `Control not found: ${act.controlSelector}` };
          if (act.type === 'click') {
            target.click();
          } else if (act.type === 'select') {
            target.value = act.value;
            target.dispatchEvent(new Event('change', { bubbles: true }));
          } else if (act.type === 'fill') {
            target.value = act.value;
            target.dispatchEvent(new Event('input', { bubbles: true }));
          }
          return { ok: true };
        },
        { tag: tagName, act: step.action }
      );

      await page.waitForTimeout(REPLAY_SETTLE_MS);
      const after = await captureShadowSnapshot();

      const actualText = diffTexts(before.textMap, after.textMap);
      const actualClass = diffClasses(before.classMap, after.classMap);
      const expectedText = step.textChanges || [];
      const expectedClass = step.classChanges || [];

      const textMatch =
        JSON.stringify(normalizeTextChangeKey(actualText)) ===
        JSON.stringify(normalizeTextChangeKey(expectedText));
      const classMatch =
        JSON.stringify(normalizeClassChangeKey(actualClass)) ===
        JSON.stringify(normalizeClassChangeKey(expectedClass));

      const passed = actionResult.ok && textMatch && classMatch;
      if (passed) {
        passedSteps += 1;
      } else {
        diffs.push({
          stepIndex: step.stepIndex,
          controlSelector: step.action.controlSelector,
          note: step.action.note,
          error: actionResult.error || null,
          expectedText,
          actualText,
          expectedClass,
          actualClass
        });
      }

      results.push({
        stepIndex: step.stepIndex,
        control: `${step.action.controlSelector} (${step.action.note})`,
        passed,
        expectedTextCount: expectedText.length,
        actualTextCount: actualText.length,
        expectedClassCount: expectedClass.length,
        actualClassCount: actualClass.length
      });
    }

    const totalSteps = (trace.steps || []).length;
    const matchRate = totalSteps > 0 ? Math.round((passedSteps / totalSteps) * 10000) / 10000 : 1;

    return {
      totalSteps,
      passedSteps,
      matchRate,
      diffs,
      results,
      pageErrors
    };
  } finally {
    await browser.close();
    await unlink(replayPagePath).catch(() => {});
  }
}

export async function replicateFromTrace(slug, options = {}) {
  if (!slug || typeof slug !== 'string') {
    throw new Error('replicateFromTrace requires a vault slug');
  }

  const finalSlug = slugify(slug);
  const vaultDir = options.vaultDir || DEFAULT_VAULT_DIR;
  const vaultPath = path.resolve(process.cwd(), vaultDir, finalSlug);
  const tracePath = path.join(vaultPath, 'trace.json');
  const trace = JSON.parse(await readFile(tracePath, 'utf8'));

  const tagName = `stratum-${finalSlug}`;
  const markup = trace.initialMarkup || '';
  const styles = trace.initialStyles || '';

  let behaviorJs = null;
  if (options.useLLM || process.env.OLLAMA_URL) {
    try {
      const llmCode = await synthesizeWithLLM(trace, options);
      if (llmCode) {
        acorn.parse(llmCode, { ecmaVersion: 'latest', sourceType: 'module' });
        behaviorJs = llmCode;
      }
    } catch (err) {
      console.warn(`Warning: LLM synthesis skipped (${err.message}); falling back to deterministic synthesizer.`);
    }
  }

  const model = inferStateMachine(trace);
  if (!behaviorJs) {
    behaviorJs = generateBehaviorJs(model);
  }

  const sourceDir = path.join(vaultPath, 'source');
  await mkdir(sourceDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(sourceDir, 'markup.html'), markup, 'utf8'),
    writeFile(path.join(sourceDir, 'styles.css'), styles, 'utf8'),
    writeFile(path.join(sourceDir, 'behavior.js'), behaviorJs, 'utf8')
  ]);

  const bundlePath = await bundleCustomElement({
    vaultPath,
    tagName,
    markup,
    styles
  });

  const verification = await verifyByDifferentialReplay({
    vaultPath,
    tagName,
    bundlePath,
    trace
  });

  const confidence = verification.matchRate === 1 ? 'behaviorally-verified' : 'inferred';
  const manifest = {
    id: tagName,
    slug: finalSlug,
    tagName,
    sourceUrl: trace.source,
    rootSelector: trace.rootSelector,
    extractorMode: 'behavioral',
    confidence,
    createdAt: new Date().toISOString(),
    nodeCount: null,
    selectors: {
      roots: [trace.rootSelector],
      controls: (trace.interactiveControls || []).map((c) => c.selector)
    },
    synthesis: {
      toggles: model.toggles.length,
      tabGroups: model.tabGroups.length,
      counters: model.counters.length,
      hasDerivedTotal: Boolean(model.derivedTotal),
      hasDerivedSummary: Boolean(model.derivedSummary),
      fallbackActions: model.fallbackActions.length
    },
    verification: {
      totalSteps: verification.totalSteps,
      passedSteps: verification.passedSteps,
      matchRate: verification.matchRate,
      diffs: verification.diffs
    },
    files: {
      trace: 'trace.json',
      markup: 'source/markup.html',
      styles: 'source/styles.css',
      behavior: 'source/behavior.js',
      bundle: 'dist/widget.bundle.js'
    }
  };

  await writeFile(path.join(vaultPath, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  // Print pass/fail table
  console.log(`Replicated ${finalSlug} -> ${path.relative(process.cwd(), vaultPath)}/`);
  console.log(
    `  Synthesized: ${model.toggles.length} toggle(s), ${model.tabGroups.length} tab group(s), ${model.counters.length} counter(s), derivedTotal=${Boolean(model.derivedTotal)}, derivedSummary=${Boolean(model.derivedSummary)}`
  );
  console.log(`  Bundle: ${path.relative(process.cwd(), bundlePath)} (<${tagName}>)`);
  console.log('');
  console.log('Step | Status | Control                                    | Text (exp/act) | Class (exp/act)');
  console.log('-----+--------+--------------------------------------------+----------------+----------------');
  for (const r of verification.results) {
    const status = r.passed ? 'PASS  ' : 'FAIL  ';
    const ctrl = r.control.length > 42 ? `${r.control.slice(0, 39)}...` : r.control.padEnd(42);
    const tCol = `${r.expectedTextCount}/${r.actualTextCount}`.padEnd(14);
    const cCol = `${r.expectedClassCount}/${r.actualClassCount}`;
    console.log(`${String(r.stepIndex).padEnd(4)} | ${status} | ${ctrl} | ${tCol} | ${cCol}`);
  }
  console.log('');
  console.log(
    `Verification: ${verification.passedSteps}/${verification.totalSteps} passed (matchRate: ${(verification.matchRate * 100).toFixed(1)}%) | confidence: ${confidence}`
  );
  if (verification.pageErrors.length > 0) {
    console.warn(`Replay page errors: ${verification.pageErrors.join('; ')}`);
  }

  return { manifest, vaultPath, bundlePath, verification };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const slug = process.argv[2];
  if (!slug) {
    console.error('Usage: node src/extractor/behavioralReplicator.js <slug>');
    process.exit(1);
  }
  replicateFromTrace(slug).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
