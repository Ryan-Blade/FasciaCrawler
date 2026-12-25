/**
 * Zero-dependency Desktop UIA Simulator HTML builder.
 * Shared by both the browser Workbench (src/viewer/sandbox.js) and
 * the Node.js Vault exporter (src/extractor/desktopBlueprintExporter.js).
 *
 * Security: intended to run inside <iframe sandbox="allow-scripts"> (never allow-same-origin).
 * Never calls eval() on pseudo-code.
 */

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtmlBasic(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Parses optional user edits from the Workbench "Layout & Properties" tab.
 * Supports either:
 *   1. Valid JSON (object keyed by nodeId/label/automationId, or array of overrides), or
 *   2. The default formatted property block syntax emitted by verticalSplit.js.
 * Never throws or evaluates code.
 */
export function parseDesktopPropertyOverrides(text) {
  const overrides = {};
  const warnings = [];
  const raw = String(text || '').trim();
  if (!raw) return { overrides, warnings };

  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const key = item.nodeId || item.automationId || item.label;
          if (key) overrides[String(key)] = item;
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object') overrides[k] = v;
        }
      }
      return { overrides, warnings };
    } catch (err) {
      warnings.push(`Invalid JSON in Layout & Properties (${err.message})`);
      return { overrides, warnings };
    }
  }

  // Parse formatted property blocks: `label (ControlType) { ... }`
  const blockRe = /^([^\r\n{(]+?)\s*(?:\([^)]*\))?\s*\{([\s\S]*?)\}/gm;
  let match;
  while ((match = blockRe.exec(raw)) !== null) {
    const labelKey = match[1].trim();
    const body = match[2];
    const ov = {};

    const boundsMatch = body.match(
      /bounds\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*[x×,]\s*(-?\d+(?:\.\d+)?)/i
    );
    if (boundsMatch) {
      ov.bounds = {
        x: Number(boundsMatch[1]),
        y: Number(boundsMatch[2]),
        w: Math.max(0, Number(boundsMatch[3])),
        h: Math.max(0, Number(boundsMatch[4]))
      };
    }

    const enabledMatch = body.match(/enabled\s*:\s*(true|false)/i);
    if (enabledMatch) ov.isEnabled = enabledMatch[1].toLowerCase() === 'true';

    const offscreenMatch = body.match(/offscreen\s*:\s*(true|false)/i);
    if (offscreenMatch) ov.isOffscreen = offscreenMatch[1].toLowerCase() === 'true';

    const classMatch = body.match(/className\s*:\s*([^;\r\n]+)/i);
    if (classMatch) {
      const cls = classMatch[1].trim();
      if (cls && cls !== '(none)') ov.className = cls;
    }

    if (Object.keys(ov).length > 0) {
      overrides[labelKey] = ov;
    }
  }

  return { overrides, warnings };
}

/**
 * Parses optional user edits from the Workbench "Value / State Bindings" tab.
 * Expects valid JSON array or object. Never throws or evaluates code.
 */
export function parseDesktopDataBindings(text) {
  const valuesByNodeId = {};
  const valuesByKey = {};
  const warnings = [];
  const raw = String(text || '').trim();
  if (!raw) return { valuesByNodeId, valuesByKey, warnings };

  try {
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed)
      ? parsed
      : parsed && Array.isArray(parsed.items)
        ? parsed.items
        : parsed && typeof parsed === 'object'
          ? Object.entries(parsed).map(([stateKey, value]) => ({ stateKey, value }))
          : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.value !== undefined) {
        if (item.stateKey) valuesByKey[String(item.stateKey)] = item.value;
        if (Array.isArray(item.nodeIds)) {
          for (const nid of item.nodeIds) valuesByNodeId[String(nid)] = item.value;
        }
      }
    }
  } catch (err) {
    warnings.push(`Invalid JSON in Value / State Bindings (${err.message})`);
  }
  return { valuesByNodeId, valuesByKey, warnings };
}

export function buildDesktopSimulatorHtml({
  clusterTag = 'C0',
  clusterName = 'Desktop Cluster',
  source = '',
  nodes = [],
  propertiesText = '',
  dataText = '',
  theme = 'dark'
} = {}) {
  const { overrides, warnings: propWarnings } = parseDesktopPropertyOverrides(propertiesText);
  const { valuesByNodeId, valuesByKey, warnings: dataWarnings } =
    parseDesktopDataBindings(dataText);
  const parseWarnings = [...propWarnings, ...dataWarnings];

  const normalizedNodes = (Array.isArray(nodes) ? nodes : []).map((n, idx) => {
    const raw = n.platformRaw || {};
    const id = String(n.nodeId || n.id || `node-${idx + 1}`);
    const label = String(n.label || raw.automationId || n.controlType || id);
    const automationId = String(n.automationId ?? raw.automationId ?? '');
    const controlType = String(n.controlType || raw.controlType || n.role || 'Control');
    const role = String(n.role || 'container');
    const patterns = Array.isArray(n.patterns)
      ? n.patterns
      : Array.isArray(raw.patterns)
        ? raw.patterns
        : [];
    const baseBounds = n.bounds || { x: 0, y: 0, w: 0, h: 0 };

    const ov =
      overrides[id] ||
      (automationId && overrides[automationId]) ||
      overrides[label] ||
      null;

    const b = ov?.bounds || baseBounds;
    const x = Number.isFinite(Number(b.x)) ? Number(b.x) : 0;
    const y = Number.isFinite(Number(b.y)) ? Number(b.y) : 0;
    const w = Number.isFinite(Number(b.w)) ? Math.max(0, Number(b.w)) : 0;
    const h = Number.isFinite(Number(b.h)) ? Math.max(0, Number(b.h)) : 0;
    const isEnabled =
      typeof ov?.isEnabled === 'boolean'
        ? ov.isEnabled
        : raw.isEnabled !== false && n.isEnabled !== false;
    const isOffscreen =
      typeof ov?.isOffscreen === 'boolean'
        ? ov.isOffscreen
        : Boolean(raw.isOffscreen || n.isOffscreen || n.isVisible === false);

    const initialValue =
      valuesByNodeId[id] !== undefined
        ? valuesByNodeId[id]
        : automationId && valuesByKey[automationId] !== undefined
          ? valuesByKey[automationId]
          : valuesByKey[label] !== undefined
            ? valuesByKey[label]
            : n.text || '';

    return {
      id,
      label,
      automationId,
      controlType,
      role,
      className: String(ov?.className || raw.className || ''),
      frameworkId: String(raw.frameworkId || ''),
      patterns,
      bounds: { x, y, w, h },
      isEnabled,
      isOffscreen,
      initialValue: String(initialValue ?? '')
    };
  });

  const payload = {
    clusterTag,
    clusterName,
    source,
    theme: theme === 'light' ? 'light' : 'dark',
    nodes: normalizedNodes,
    parseWarnings
  };

  const isLight = payload.theme === 'light';
  const bg = isLight ? '#f1f5f9' : '#090e1a';
  const surface = isLight ? '#ffffff' : '#0f172a';
  const text = isLight ? '#0f172a' : '#e2e8f0';
  const muted = isLight ? '#475569' : '#94a3b8';
  const border = isLight ? 'rgba(15,23,42,0.16)' : 'rgba(148,163,184,0.22)';
  const accent = isLight ? '#0284c7' : '#38bdf8';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtmlBasic(clusterTag)} · ${escapeHtmlBasic(clusterName)} — Desktop UIA Simulator</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; width: 100%; overflow: hidden; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: ${bg};
      color: ${text};
      display: flex;
      flex-direction: column;
      font-size: 12px;
    }
    .sim-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      background: ${surface};
      border-bottom: 1px solid ${border};
      flex-shrink: 0;
    }
    .sim-title {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sim-badge {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      border: 1px solid rgba(56,189,248,0.45);
      background: rgba(56,189,248,0.14);
      color: ${accent};
      font-weight: 600;
      flex-shrink: 0;
    }
    .sim-warn {
      font-size: 10px;
      padding: 2px 7px;
      border-radius: 6px;
      border: 1px solid rgba(245,158,11,0.55);
      background: rgba(245,158,11,0.16);
      color: ${isLight ? '#92400e' : '#fcd34d'};
      flex-shrink: 0;
    }
    .sim-stage {
      flex: 1;
      min-height: 0;
      position: relative;
      overflow: hidden;
      background-image: radial-gradient(${isLight ? 'rgba(15,23,42,0.08)' : 'rgba(148,163,184,0.12)'} 1px, transparent 1px);
      background-size: 16px 16px;
    }
    .sim-canvas {
      position: absolute;
      inset: 0;
    }
    .sim-empty {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      text-align: center;
      color: ${muted};
      font-size: 12px;
      line-height: 1.5;
    }
    .uia-ctrl {
      position: absolute;
      border-radius: 4px;
      border: 1px solid rgba(56,189,248,0.45);
      background: rgba(56,189,248,0.10);
      color: ${text};
      font-size: 10px;
      line-height: 1.15;
      overflow: hidden;
      display: flex;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 2px 4px;
      cursor: pointer;
      user-select: none;
      transition: transform 0.08s ease, box-shadow 0.12s ease, border-color 0.12s ease, background 0.12s ease;
    }
    .uia-ctrl:hover {
      border-color: ${accent};
      z-index: 40;
      box-shadow: 0 0 0 1px ${accent};
    }
    .uia-ctrl.role-container, .uia-ctrl.role-dialog {
      background: rgba(148,163,184,0.05);
      border-color: rgba(148,163,184,0.28);
      align-items: flex-start;
      justify-content: flex-start;
    }
    .uia-ctrl.role-button {
      background: rgba(167,139,250,0.18);
      border-color: rgba(167,139,250,0.68);
      font-weight: 600;
    }
    .uia-ctrl.role-input {
      background: ${isLight ? '#fff' : 'rgba(15,23,42,0.88)'};
      border-color: rgba(52,211,153,0.62);
      justify-content: flex-start;
      padding: 1px 4px;
    }
    .uia-ctrl.role-nav, .uia-ctrl.role-footer {
      background: rgba(56,189,248,0.08);
      border-color: rgba(56,189,248,0.36);
      align-items: flex-start;
      justify-content: flex-start;
    }
    .uia-ctrl.role-heading, .uia-ctrl.role-text {
      background: rgba(251,191,36,0.10);
      border-color: rgba(251,191,36,0.42);
    }
    .uia-ctrl.disabled {
      opacity: 0.45;
      border-style: dashed;
    }
    .uia-ctrl.is-invoked {
      transform: scale(0.96);
      box-shadow: 0 0 0 2px #f59e0b;
      border-color: #f59e0b;
    }
    .uia-ctrl.is-toggled, .uia-ctrl.is-selected {
      background: rgba(34,197,94,0.28);
      border-color: #22c55e;
      box-shadow: inset 0 0 0 1px rgba(34,197,94,0.7);
    }
    .uia-ctrl.is-expanded {
      border-color: #fbbf24;
      background: rgba(251,191,36,0.2);
    }
    .uia-ctrl-label {
      pointer-events: none;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 9px;
      opacity: 0.92;
    }
    .uia-inline-input {
      width: 100%;
      height: 100%;
      border: none;
      background: transparent;
      color: ${text};
      font: 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      outline: none;
      padding: 0 2px;
    }
    .nonvisual-strip {
      border-top: 1px solid ${border};
      background: ${surface};
      flex-shrink: 0;
    }
    .nonvisual-toggle {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 4px 10px;
      border: none;
      background: transparent;
      color: ${muted};
      font: 600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      cursor: pointer;
    }
    .nonvisual-toggle:hover { color: ${text}; }
    .nonvisual-list {
      display: none;
      flex-wrap: wrap;
      gap: 4px;
      padding: 0 10px 6px;
      max-height: 76px;
      overflow-y: auto;
    }
    .nonvisual-strip.open .nonvisual-list { display: flex; }
    .nv-chip {
      border: 1px solid ${border};
      background: rgba(148,163,184,0.1);
      color: ${text};
      border-radius: 999px;
      padding: 2px 8px;
      font: 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      cursor: pointer;
    }
    .nv-chip:hover { border-color: ${accent}; color: ${accent}; }
    .nv-chip.is-toggled, .nv-chip.is-selected { border-color: #22c55e; background: rgba(34,197,94,0.22); }
    .nv-chip.is-invoked { border-color: #f59e0b; background: rgba(245,158,11,0.22); }
    .event-log {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 10px;
      border-top: 1px solid ${border};
      background: ${isLight ? '#e2e8f0' : '#060a12'};
      font: 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: ${muted};
      flex-shrink: 0;
      min-height: 24px;
    }
    .event-log-msg {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: ${text};
    }
    .event-pat {
      color: #f59e0b;
      font-weight: 700;
      margin-right: 4px;
    }
    .event-clear {
      border: none;
      background: transparent;
      color: ${muted};
      font: 10px ui-monospace, monospace;
      cursor: pointer;
      flex-shrink: 0;
    }
    .event-clear:hover { color: ${text}; }
  </style>
</head>
<body>
  <div class="sim-header">
    <div class="sim-title">
      <span class="sim-badge">UIA Simulator</span>
      <span>${escapeHtmlBasic(clusterTag)} · ${escapeHtmlBasic(clusterName)}</span>
    </div>
    <div id="sim-stats" style="font:10px ui-monospace,monospace;color:${muted};flex-shrink:0"></div>
  </div>
  <div id="sim-warnings" style="display:none;padding:4px 10px;background:rgba(245,158,11,0.12);border-bottom:1px solid rgba(245,158,11,0.35);font-size:10px;color:${isLight ? '#92400e' : '#fcd34d'};"></div>
  <div class="sim-stage" id="sim-stage">
    <div class="sim-canvas" id="sim-canvas"></div>
  </div>
  <div class="nonvisual-strip" id="nv-strip" style="display:none">
    <button type="button" class="nonvisual-toggle" id="nv-toggle">
      <span id="nv-label">Non-Visual / 0×0 Controls (0)</span>
      <span id="nv-chevron">▸</span>
    </button>
    <div class="nonvisual-list" id="nv-list"></div>
  </div>
  <div class="event-log">
    <div class="event-log-msg" id="event-log-msg">Click any control to simulate its UIA pattern.</div>
    <button type="button" class="event-clear" id="event-clear">Clear</button>
  </div>
  <script>
    (function () {
      const DATA = ${safeJsonForScript(payload)};
      const stage = document.getElementById('sim-stage');
      const canvas = document.getElementById('sim-canvas');
      const statsEl = document.getElementById('sim-stats');
      const warnEl = document.getElementById('sim-warnings');
      const nvStrip = document.getElementById('nv-strip');
      const nvToggle = document.getElementById('nv-toggle');
      const nvLabel = document.getElementById('nv-label');
      const nvChevron = document.getElementById('nv-chevron');
      const nvList = document.getElementById('nv-list');
      const logMsg = document.getElementById('event-log-msg');
      const clearBtn = document.getElementById('event-clear');

      if (DATA.parseWarnings && DATA.parseWarnings.length > 0) {
        warnEl.style.display = 'block';
        warnEl.textContent = 'Notice: ' + DATA.parseWarnings.join(' · ');
      }

      const visualNodes = [];
      const nonVisualNodes = [];
      for (const n of DATA.nodes || []) {
        const hasArea = n.bounds && n.bounds.w > 0 && n.bounds.h > 0 && !n.isOffscreen;
        if (hasArea) visualNodes.push(n);
        else nonVisualNodes.push(n);
      }

      // Draw largest containers first so inner buttons sit cleanly on top
      visualNodes.sort((a, b) => (b.bounds.w * b.bounds.h) - (a.bounds.w * a.bounds.h));
      statsEl.textContent = visualNodes.length + ' visual · ' + nonVisualNodes.length + ' non-visual';

      const stateById = new Map();
      let eventCount = 0;

      function logEvent(pattern, node, detail) {
        eventCount += 1;
        const ts = new Date().toLocaleTimeString([], { hour12: false });
        logMsg.innerHTML = '';
        const badge = document.createElement('span');
        badge.className = 'event-pat';
        badge.textContent = '[' + pattern + ']';
        const rest = document.createTextNode(
          ' ' + node.controlType + ' · ' + node.label + (detail ? ' ' + detail : '') + '  (' + ts + ', #' + eventCount + ')'
        );
        logMsg.appendChild(badge);
        logMsg.appendChild(rest);
      }

      clearBtn.addEventListener('click', () => {
        eventCount = 0;
        logMsg.textContent = 'Event log cleared.';
      });

      function simulateInteraction(node, el) {
        const pats = Array.isArray(node.patterns) ? node.patterns : [];
        let st = stateById.get(node.id);
        if (!st) {
          st = { toggled: false, selected: false, expanded: false };
          stateById.set(node.id, st);
        }

        if (pats.includes('Toggle')) {
          st.toggled = !st.toggled;
          el.classList.toggle('is-toggled', st.toggled);
          logEvent('Toggle', node, '-> ' + (st.toggled ? 'ON' : 'OFF'));
          return;
        }
        if (pats.includes('SelectionItem')) {
          st.selected = !st.selected;
          el.classList.toggle('is-selected', st.selected);
          logEvent('SelectionItem', node, '-> ' + (st.selected ? 'Selected' : 'Unselected'));
          return;
        }
        if (pats.includes('ExpandCollapse')) {
          st.expanded = !st.expanded;
          el.classList.toggle('is-expanded', st.expanded);
          logEvent('ExpandCollapse', node, '-> ' + (st.expanded ? 'Expanded' : 'Collapsed'));
          return;
        }
        if (pats.includes('Invoke')) {
          el.classList.add('is-invoked');
          setTimeout(() => el.classList.remove('is-invoked'), 180);
          logEvent('Invoke', node, node.automationId ? '(#' + node.automationId + ')' : '');
          return;
        }
        if (pats.includes('Value')) {
          logEvent('Value', node, '= "' + (st.value !== undefined ? st.value : node.initialValue) + '"');
          return;
        }
        el.classList.add('is-invoked');
        setTimeout(() => el.classList.remove('is-invoked'), 140);
        logEvent('Focus', node, '(' + node.bounds.w + '×' + node.bounds.h + ')');
      }

      function renderVisualCanvas() {
        canvas.innerHTML = '';
        if (visualNodes.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'sim-empty';
          empty.textContent = 'All controls in this cluster are non-visual / 0×0. Expand the Non-Visual strip below to inspect and simulate them.';
          canvas.appendChild(empty);
          return;
        }

        const rect = stage.getBoundingClientRect();
        const pad = 14;
        const availW = Math.max(10, rect.width - pad * 2);
        const availH = Math.max(10, rect.height - pad * 2);

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const n of visualNodes) {
          minX = Math.min(minX, n.bounds.x);
          minY = Math.min(minY, n.bounds.y);
          maxX = Math.max(maxX, n.bounds.x + n.bounds.w);
          maxY = Math.max(maxY, n.bounds.y + n.bounds.h);
        }
        // Guard against divide-by-zero when degenerate bounds occur
        const spanW = Math.max(1, maxX - minX);
        const spanH = Math.max(1, maxY - minY);
        const scale = Math.min(availW / spanW, availH / spanH);
        const offsetX = pad + (availW - spanW * scale) * 0.5;
        const offsetY = pad + (availH - spanH * scale) * 0.5;

        for (const node of visualNodes) {
          const el = document.createElement('div');
          const safeRole = String(node.role || 'container').replace(/[^a-zA-Z0-9_-]/g, '');
          el.className = 'uia-ctrl role-' + safeRole + (node.isEnabled === false ? ' disabled' : '');
          const left = offsetX + (node.bounds.x - minX) * scale;
          const top = offsetY + (node.bounds.y - minY) * scale;
          const width = Math.max(4, node.bounds.w * scale);
          const height = Math.max(4, node.bounds.h * scale);
          el.style.left = left + 'px';
          el.style.top = top + 'px';
          el.style.width = width + 'px';
          el.style.height = height + 'px';
          el.title = node.controlType + ' · ' + node.label +
            ' (' + node.bounds.w + '×' + node.bounds.h + ' @ ' + node.bounds.x + ',' + node.bounds.y + ')' +
            (node.patterns.length ? ' [' + node.patterns.join(', ') + ']' : '');

          const st = stateById.get(node.id);
          if (st?.toggled) el.classList.add('is-toggled');
          if (st?.selected) el.classList.add('is-selected');
          if (st?.expanded) el.classList.add('is-expanded');

          const isValueInput = node.patterns.includes('Value') && width >= 44 && height >= 16;
          if (isValueInput) {
            const inp = document.createElement('input');
            inp.type = 'text';
            inp.className = 'uia-inline-input';
            inp.value = st?.value !== undefined ? st.value : node.initialValue;
            inp.placeholder = node.label;
            inp.addEventListener('click', (e) => {
              e.stopPropagation();
              logEvent('Value', node, 'focused');
            });
            inp.addEventListener('input', () => {
              const cur = stateById.get(node.id) || { toggled: false, selected: false, expanded: false };
              cur.value = inp.value;
              stateById.set(node.id, cur);
              logEvent('Value', node, '= "' + inp.value + '"');
            });
            el.appendChild(inp);
          } else if (width >= 26 && height >= 12) {
            const span = document.createElement('span');
            span.className = 'uia-ctrl-label';
            span.textContent = node.label;
            el.appendChild(span);
          }

          el.addEventListener('click', (e) => {
            e.stopPropagation();
            simulateInteraction(node, el);
          });
          canvas.appendChild(el);
        }
      }

      if (nonVisualNodes.length > 0) {
        nvStrip.style.display = 'block';
        nvLabel.textContent = 'Non-Visual / 0×0 Controls (' + nonVisualNodes.length + ')';
        if (visualNodes.length === 0) {
          nvStrip.classList.add('open');
          nvChevron.textContent = '▾';
        }
        nvToggle.addEventListener('click', () => {
          const open = nvStrip.classList.toggle('open');
          nvChevron.textContent = open ? '▾' : '▸';
          renderVisualCanvas();
        });
        for (const node of nonVisualNodes) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'nv-chip';
          chip.textContent = node.controlType + ' · ' + node.label + ' (0×0 @ ' + node.bounds.x + ',' + node.bounds.y + ')';
          chip.title = node.patterns.length ? 'Patterns: ' + node.patterns.join(', ') : 'No UIA patterns';
          chip.addEventListener('click', () => simulateInteraction(node, chip));
          nvList.appendChild(chip);
        }
      }

      renderVisualCanvas();
      window.addEventListener('resize', renderVisualCanvas);
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(renderVisualCanvas).observe(stage);
      }
    })();
  <\/script>
</body>
</html>`;
}
