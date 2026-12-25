import * as api from './api.js';
import { EDGE_COLORS, ROLE_COLORS, WEIGHT_DEFS, createGraphCanvas } from './graphCanvas.js';
import { createSandboxManager } from './sandbox.js';

const SIGNAL_LABELS = {
  w1: 'DOM Proximity',
  w2: 'Class Overlap',
  w3: 'Event Ref',
  w4: 'Data Binding',
  w5: 'Visual Near'
};

let graphData = null;
let currentWeights = {};
let baseWeights = {};
let isScanningPage = false;
let currentScanTarget = null;
let targetMode = 'web'; // 'web' | 'desktop' | 'local'
let resizeFallbackTimer = null;

function createDebouncer(fn, delayMs = 150) {
  let timer = null;
  const debounced = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, delayMs);
  };
  debounced.cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  return debounced;
}

const debouncedSetMinEdgeWeight = createDebouncer((val) => {
  graphEngine.setMinEdgeWeight(val);
}, 90);

const debouncedUpdateSignalWeights = createDebouncer((weights) => {
  graphEngine.updateSignalWeights(weights);
}, 90);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(message, durationMs = 2600) {
  const existing = document.querySelector('.toast');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), durationMs);
}

async function copyText(text, successMsg = 'Copied to clipboard') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(successMsg);
  }
}

function normalizeClientTarget(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('fixtures/')) return trimmed;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

const graphEngine = createGraphCanvas();

/**
 * Critical layout hook: call graphEngine.resize() inside transitionend AND a 250ms
 * fallback timer whenever the left rail, selection drawer, or Sandbox drawer
 * opens or closes so Cytoscape mouse hit-testing stays aligned.
 */
function scheduleGraphResize(targetEl = null) {
  const doResize = () => graphEngine.resize();
  if (targetEl) {
    const onEnd = (evt) => {
      if (evt.target !== targetEl) return;
      targetEl.removeEventListener('transitionend', onEnd);
      doResize();
    };
    targetEl.addEventListener('transitionend', onEnd);
  }
  clearTimeout(resizeFallbackTimer);
  resizeFallbackTimer = setTimeout(doResize, 250);
}

const sandbox = createSandboxManager({
  api,
  graphEngine,
  escapeHtml,
  showToast,
  copyText,
  getContext: () => ({
    graphData,
    activeClusterId: graphEngine.getState().activeClusterId,
    currentScanTarget
  }),
  onExtractStateChange: (busy) => {
    const btn = document.getElementById('btn-extract-cluster');
    if (btn) {
      const isDesktop = graphData?.meta?.targetKind === 'desktop';
      btn.disabled = busy || graphEngine.getState().activeClusterId === null;
      btn.innerHTML = busy
        ? '<span class="spinner"></span> Exporting…'
        : isDesktop
          ? 'Export Desktop Blueprint'
          : 'Extract &amp; Sandbox';
    }
  },
  onDrawerToggle: () => {
    scheduleGraphResize(document.getElementById('workbench-drawer'));
  }
});

function setPlayButtonState(running) {
  const btn = document.getElementById('btn-layout-play');
  const icon = document.getElementById('play-icon');
  const label = document.getElementById('play-label');
  if (btn) btn.classList.toggle('active', running);
  if (icon) icon.textContent = running ? '⏸' : '▶';
  if (label) label.textContent = running ? 'Pause' : 'Play';
}

function setRailTab(tabName) {
  document.querySelectorAll('.rail-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.railTab === tabName);
  });
  document.querySelectorAll('.rail-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.railPanel === tabName);
  });
}

function setLeftRailOpen(open) {
  const shell = document.getElementById('left-rail-shell');
  const toggle = document.getElementById('btn-rail-toggle');
  if (!shell || !toggle) return;
  shell.classList.toggle('collapsed', !open);
  toggle.textContent = open ? '‹' : '›';
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? 'Collapse inspector rail' : 'Expand inspector rail');
  scheduleGraphResize(shell);
}

function openSelectionDrawer(title = 'Details') {
  const drawer = document.getElementById('selection-drawer');
  const heading = document.getElementById('selection-title');
  if (heading) heading.textContent = title;
  if (!drawer) return;
  const wasOpen = drawer.classList.contains('open');
  drawer.classList.add('open');
  if (!wasOpen) scheduleGraphResize(drawer);
}

function closeSelectionDrawer() {
  const drawer = document.getElementById('selection-drawer');
  if (!drawer) return;
  const wasOpen = drawer.classList.contains('open');
  drawer.classList.remove('open');
  if (wasOpen) scheduleGraphResize(drawer);
}

function updateSourcePill() {
  const pill = document.getElementById('source-url-pill');
  if (!pill) return;
  const src = currentScanTarget || graphData?.meta?.source || 'No target loaded';
  pill.textContent = src;
  pill.title = src;
}

function renderKpis(loadInfo = null) {
  const m = graphData?.meta || {};
  const state = graphEngine.getState();
  const keptCount = m.keptNodeCount ?? m.clusteredNodeCount ?? loadInfo?.displayNodeCount ?? state.displayNodeCount ?? '—';
  const rawCount = m.rawNodeCount ?? m.totalRawNodes ?? null;
  const linkCount = m.edgeCount ?? '—';
  const modularity = m.modularity !== undefined ? Number(m.modularity).toFixed(3) : '—';

  const kpiNodes = document.getElementById('kpi-nodes');
  const kpiLinks = document.getElementById('kpi-links');
  const kpiMod = document.getElementById('kpi-modularity');
  if (kpiNodes) {
    if (Number.isFinite(rawCount) && Number.isFinite(keptCount) && rawCount > keptCount) {
      kpiNodes.textContent = `${keptCount} (${rawCount} raw)`;
      kpiNodes.title = `${keptCount} kept nodes after folding/pruning (${rawCount} raw DOM nodes)`;
    } else {
      kpiNodes.textContent = String(keptCount);
      kpiNodes.title = '';
    }
  }
  if (kpiLinks) kpiLinks.textContent = String(linkCount);
  if (kpiMod) kpiMod.textContent = String(modularity);
}

function renderClusterTabs() {
  const tabbar = document.getElementById('cluster-tabs');
  if (!tabbar || !graphData) return;
  tabbar.innerHTML = '';

  const overviewCount = graphData.meta?.clusteredNodeCount ?? graphEngine.getState().displayNodeCount;
  const overviewBtn = document.createElement('button');
  overviewBtn.type = 'button';
  overviewBtn.className = 'tab-btn';
  overviewBtn.dataset.clusterTab = 'all';
  overviewBtn.style.setProperty('--tab-accent', '#38bdf8');
  overviewBtn.innerHTML = `Overview (All) <span style="color:var(--muted)">(${overviewCount})</span>`;
  overviewBtn.addEventListener('click', () => selectClusterTab(null));
  tabbar.appendChild(overviewBtn);

  const orderedClusters = [...(graphData.clusters || [])].sort((a, b) => a.id - b.id);
  for (const cluster of orderedClusters) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab-btn';
    btn.dataset.clusterTab = String(cluster.id);
    const color = graphEngine.getClusterColor(cluster.id);
    const nameText = cluster.name || `Cluster ${cluster.id}`;
    const count = cluster.nodeCount ?? 0;
    btn.style.setProperty('--tab-accent', color);
    btn.innerHTML = `
      <span class="swatch" style="background:${color}"></span>
      <span>C${cluster.id} · ${escapeHtml(nameText)} <span style="color:var(--muted)">(${count})</span></span>
    `;
    btn.addEventListener('click', () => selectClusterTab(cluster.id));
    tabbar.appendChild(btn);
  }

  syncActiveTabButton();
}

function syncActiveTabButton() {
  const { activeClusterId } = graphEngine.getState();
  document.querySelectorAll('#cluster-tabs .tab-btn').forEach((btn) => {
    const target = activeClusterId === null ? 'all' : String(activeClusterId);
    btn.classList.toggle('active', btn.dataset.clusterTab === target);
  });
  const subbarDissect = document.getElementById('btn-subbar-dissect');
  if (subbarDissect) {
    subbarDissect.hidden = activeClusterId === null || activeClusterId < 0;
    if (activeClusterId !== null && activeClusterId >= 0) {
      subbarDissect.textContent = `Dissect C${activeClusterId}`;
    }
  }
  renderExtractPanel();
}

function syncViewSwitcher(nextView, hintText = '') {
  document.querySelectorAll('[data-graph-view]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.graphView === nextView));
  });
  const zoomControls = document.getElementById('zoom-controls');
  if (zoomControls) {
    zoomControls.style.display = nextView === 'zoom' || nextView === 'spatial' ? 'flex' : 'none';
  }
  const hint = document.getElementById('canvas-hint');
  if (hint && hintText) hint.textContent = hintText;
}

function renderRoleLegend() {
  const el = document.getElementById('role-legend');
  if (!el) return;
  const { nodeColorMode } = graphEngine.getState();
  el.hidden = nodeColorMode !== 'role';
  if (el.hidden) return;
  el.innerHTML = Object.entries(ROLE_COLORS)
    .map(
      ([role, color]) =>
        `<span class="role-chip"><span class="swatch" style="background:${color}"></span>${escapeHtml(role)}</span>`
    )
    .join('');
}

function renderEdgeLegend() {
  const edgeLegend = document.getElementById('edge-legend');
  if (!edgeLegend) return;
  const { enabledEdgeTypes } = graphEngine.getState();
  edgeLegend.innerHTML = '';

  const labels = {
    hierarchy: 'DOM',
    tokenShare: 'Class',
    eventBinding: 'Event',
    dataBinding: 'Data',
    spatialNear: 'Visual'
  };

  for (const [edgeType, color] of Object.entries(EDGE_COLORS)) {
    const enabled = enabledEdgeTypes.has(edgeType);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `legend-chip ${enabled ? 'active' : 'dimmed'}`;
    chip.dataset.edgeType = edgeType;
    chip.title = edgeType;
    chip.innerHTML = `
      <span class="line-swatch" style="background:${color}"></span>
      <span>${labels[edgeType] || edgeType}</span>
    `;
    chip.addEventListener('click', () => {
      const nowEnabled = graphEngine.toggleEdgeType(edgeType);
      chip.classList.toggle('active', nowEnabled);
      chip.classList.toggle('dimmed', !nowEnabled);
    });
    edgeLegend.appendChild(chip);
  }
}

function renderSliders() {
  const container = document.getElementById('weight-sliders');
  if (!container) return;
  container.innerHTML = '';

  for (const def of WEIGHT_DEFS) {
    const val = Number(currentWeights[def.key] ?? 0);
    const color = EDGE_COLORS[def.edgeType] || '#38bdf8';
    const row = document.createElement('div');
    row.className = 'slider-row';
    row.innerHTML = `
      <div class="slider-row-top">
        <label for="slider-${def.key}">
          <span class="swatch" style="background:${color}"></span>
          <span>${SIGNAL_LABELS[def.key] || def.label}</span>
        </label>
        <span class="slider-val" id="val-${def.key}">${val.toFixed(2)}</span>
      </div>
      <input id="slider-${def.key}" class="range-input" type="range" min="0" max="1" step="0.05" value="${val}">
    `;
    const input = row.querySelector('input');
    const label = row.querySelector('.slider-val');
    input.addEventListener('input', () => {
      const next = Number(input.value);
      currentWeights[def.key] = next;
      label.textContent = next.toFixed(2);
      debouncedUpdateSignalWeights(currentWeights);
    });
    container.appendChild(row);
  }
}

function renderEdgeCountsTable() {
  const table = document.getElementById('rail-edge-counts');
  if (!table || !graphData) return;
  const counts = graphData.meta?.edgeCountsByType || {};
  table.innerHTML = Object.entries(counts)
    .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${v}</td></tr>`)
    .join('');
}

function renderExtractPanel() {
  const summaryEl = document.getElementById('extract-summary');
  const extractBtn = document.getElementById('btn-extract-cluster');
  const dissectBtn = document.getElementById('btn-dissect-component');
  const helperNote = document.getElementById('extract-helper-note');
  const mode = sandbox.getExtractMode();
  const isDesktop = graphData?.meta?.targetKind === 'desktop';

  if (helperNote) {
    helperNote.innerHTML = isDesktop
      ? '<strong>Extract &amp; Sandbox</strong> exports a Desktop Component Blueprint (<code>simulator.html</code>, <code>uia-manifest.json</code>, <code>uia-patterns.ps1</code>) into <code>vault/</code>. <strong>Open Workbench</strong> opens the 4 UIA layers and interactive simulator.'
      : '<strong>Extract &amp; Sandbox</strong> bundles a portable Shadow DOM custom element into <code>vault/</code>. <strong>Open Workbench</strong> slices all 4 editable vertical layers and tracks shadow-link blast radius.';
  }

  document.querySelectorAll('[data-extract-tab-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.extractTabMode === mode);
  });

  if (!summaryEl) return;
  const { activeClusterId } = graphEngine.getState();
  const activeCluster =
    graphData && activeClusterId !== null
      ? (graphData.clusters || []).find((c) => Number(c.id) === Number(activeClusterId))
      : null;

  if (!activeCluster) {
    summaryEl.innerHTML = `
      <p class="empty-hint">
        Select a cluster pill tab (<code>C0</code>, <code>C1</code>, …) above to ${
          isDesktop ? 'inspect its UIA layers or export a Desktop Component Blueprint' : 'dissect its 4 vertical layers or extract it to the Vault'
        }.
      </p>
    `;
    if (extractBtn) extractBtn.disabled = true;
    if (dissectBtn) dissectBtn.disabled = true;
    return;
  }

  const color = graphEngine.getClusterColor(activeCluster.id);
  summaryEl.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;font-weight:600;color:#f8fafc">
      <span class="swatch" style="background:${color}"></span>
      <span>C${activeCluster.id} · ${escapeHtml(activeCluster.name || 'cluster')}</span>
    </div>
    <dl class="kv-list" style="margin-top:4px">
      <dt>root</dt><dd>${escapeHtml(activeCluster.name || `C${activeCluster.id}`)}</dd>
      <dt>${isDesktop ? 'controls' : 'nodes'}</dt><dd>${escapeHtml(activeCluster.nodeCount ?? 0)}</dd>
      <dt>modularity</dt><dd>${escapeHtml(activeCluster.modularity ?? '—')}</dd>
    </dl>
  `;
  if (extractBtn) {
    extractBtn.disabled = sandbox.isExtracting();
    extractBtn.innerHTML = sandbox.isExtracting()
      ? '<span class="spinner"></span> Extracting…'
      : isDesktop
        ? 'Export Desktop Blueprint'
        : 'Extract &amp; Sandbox';
  }
  if (dissectBtn) dissectBtn.disabled = false;
}

function renderPlatformDetails(platformRaw) {
  if (!platformRaw || typeof platformRaw !== 'object') return '';
  const entries = Object.entries(platformRaw);
  if (entries.length === 0) return '';

  const sections = entries
    .map(([key, value]) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const kv = Object.entries(value);
        if (kv.length === 0) return '';
        return `
          <div>
            <div class="field-label">${escapeHtml(key)}</div>
            <dl class="kv-list">
              ${kv
                .map(
                  ([k, v]) =>
                    `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(typeof v === 'object' ? JSON.stringify(v) : v)}</dd>`
                )
                .join('')}
            </dl>
          </div>
        `;
      }
      return `
        <div>
          <div class="field-label">${escapeHtml(key)}</div>
          <div class="mono-box">${escapeHtml(Array.isArray(value) ? value.join(', ') : value)}</div>
        </div>
      `;
    })
    .filter(Boolean)
    .join('');

  if (!sections) return '';
  return `
    <details class="platform-details">
      <summary>Platform Details</summary>
      <div class="platform-details-body">${sections}</div>
    </details>
  `;
}

function inspectNode(d) {
  const color = graphEngine.getClusterColor(d.clusterId);
  const signals = d.signals || {};
  const events = Array.isArray(signals.events) ? signals.events : [];
  const stateKeys = Array.isArray(signals.stateKeys) ? signals.stateKeys : [];
  const tokens = Array.isArray(signals.tokens) ? signals.tokens : [];
  const childrenIds = Array.isArray(d.childrenIds) ? d.childrenIds : [];
  const connectedEdges = graphEngine.getConnectedEdges(d.id);
  const inspector = document.getElementById('inspector');

  const neighbors = connectedEdges
    .slice(0, 14)
    .map(
      (e) =>
        `<button class="link-chip" type="button" data-focus-id="${escapeHtml(e.otherId)}">${escapeHtml(e.otherLabel)}</button>`
    )
    .join('');

  const parentData = d.parentId ? graphEngine.getNodeData(d.parentId) : null;
  const parentHtml = d.parentId
    ? parentData
      ? `<button class="link-chip" type="button" data-focus-id="${escapeHtml(d.parentId)}">${escapeHtml(parentData.label || d.parentId)}</button>`
      : `<span class="mono-box" style="display:inline-block;padding:2px 7px">${escapeHtml(d.parentId)}</span>`
    : `<span class="field-value" style="color:var(--muted)">null (root)</span>`;

  inspector.innerHTML = `
    <div class="inspector-title">${escapeHtml(d.label)}</div>
    <div class="badge-row">
      <button class="badge" type="button" style="cursor:pointer" data-jump-cluster="${d.clusterId}"><span class="swatch" style="display:inline-block;vertical-align:middle;margin-right:5px;background:${color}"></span>C${d.clusterId}</button>
      <span class="badge">${escapeHtml(d.id)}</span>
      <span class="badge">${escapeHtml(d.role || 'container')}</span>
      <span class="badge ${d.isVisible ? 'static' : 'hidden-node'}">${d.isVisible ? 'visible' : 'hidden'}</span>
    </div>

    <div class="field">
      <div class="field-label">Role</div>
      <div class="mono-box">${escapeHtml(d.role || 'container')}</div>
    </div>

    <div class="field">
      <div class="field-label">Path</div>
      <div class="mono-box">${escapeHtml(d.path || '')}</div>
    </div>

    ${d.text ? `
    <div class="field">
      <div class="field-label">Direct Text</div>
      <div class="field-value">${escapeHtml(d.text)}</div>
    </div>` : ''}

    ${d.bounds ? `
    <div class="field">
      <div class="field-label">Bounds</div>
      <div class="mono-box">x: ${d.bounds.x}, y: ${d.bounds.y}, w: ${d.bounds.w}, h: ${d.bounds.h}</div>
    </div>` : ''}

    <div class="field">
      <div class="field-label">Signals · Events (${events.length})</div>
      ${events.length > 0
        ? `<ul class="evidence-list">${events.map((ev) => `<li><strong>${escapeHtml(typeof ev === 'string' ? ev : ev.type)}</strong>${ev && typeof ev === 'object' && ev.confidence ? ` — <span class="badge ${escapeHtml(ev.confidence)}">${escapeHtml(ev.confidence)}</span>` : ''}</li>`).join('')}</ul>`
        : `<div class="field-value" style="color:var(--muted)">None detected</div>`}
    </div>

    <div class="field">
      <div class="field-label">Signals · State Keys (${stateKeys.length})</div>
      ${stateKeys.length > 0
        ? `<div>${stateKeys.map((k) => `<span class="badge" style="font-family:var(--mono);margin:0 4px 4px 0">${escapeHtml(k)}</span>`).join('')}</div>`
        : `<div class="field-value" style="color:var(--muted)">None</div>`}
    </div>

    ${tokens.length > 0 ? `
    <div class="field">
      <div class="field-label">Signals · Tokens (${tokens.length})</div>
      <div>${tokens.map((t) => `<span class="badge" style="font-family:var(--mono);margin:0 4px 4px 0">${escapeHtml(t)}</span>`).join('')}</div>
    </div>` : ''}

    <div class="field">
      <div class="field-label">Hierarchy</div>
      <div class="field-value">Parent: ${parentHtml}</div>
      <div class="field-value" style="color:var(--muted);margin-top:4px">Children: ${childrenIds.length}</div>
    </div>

    <div class="field">
      <div class="field-label">Connected Nodes (${connectedEdges.length} edges${connectedEdges.length > 14 ? ', first 14' : ''})</div>
      <div>${neighbors || '<span class="field-value" style="color:var(--muted)">None</span>'}</div>
    </div>

    ${d.clusterId >= 0 ? `
    <div class="field">
      <button class="btn btn-primary btn-full" id="btn-node-dissect" type="button">
        Dissect Component (C${d.clusterId})
      </button>
    </div>` : ''}

    ${renderPlatformDetails(d.platformRaw)}
  `;

  inspector.querySelectorAll('[data-focus-id]').forEach((btn) => {
    btn.addEventListener('click', () => graphEngine.focusElementById(btn.dataset.focusId));
  });
  inspector.querySelectorAll('[data-jump-cluster]').forEach((btn) => {
    btn.addEventListener('click', () => selectClusterTab(Number(btn.dataset.jumpCluster)));
  });
  const nodeDissectBtn = inspector.querySelector('#btn-node-dissect');
  if (nodeDissectBtn) {
    nodeDissectBtn.addEventListener('click', () => sandbox.openWorkbench(d.clusterId));
  }

  openSelectionDrawer('Node Details');
}

function inspectEdge(edgePayload) {
  const d = edgePayload.data;
  const src = edgePayload.source;
  const dst = edgePayload.target;
  const signals = d.signals || null;
  const evidence = Array.isArray(d.evidence) ? d.evidence : [];
  const inspector = document.getElementById('inspector');

  const signalRows = signals
    ? WEIGHT_DEFS.map((def) => {
        const raw = Number(signals[def.key] || 0);
        const w = Number(currentWeights[def.key] || 0);
        const contrib = raw * w;
        return `<tr>
          <td>${escapeHtml(def.edgeType)} (${raw.toFixed(2)} × ${w.toFixed(2)})</td>
          <td>${contrib.toFixed(4)}</td>
        </tr>`;
      }).join('')
    : WEIGHT_DEFS.map((def) => {
        const w = Number(currentWeights[def.key] || 0);
        const mark = def.edgeType === d.type ? '<strong>' : '';
        const endMark = def.edgeType === d.type ? '</strong>' : '';
        return `<tr>
          <td>${mark}${escapeHtml(def.edgeType)}${endMark}</td>
          <td>${mark}w=${w.toFixed(4)}${endMark}</td>
        </tr>`;
      }).join('');

  inspector.innerHTML = `
    <div class="inspector-title">
      <button class="link-chip" type="button" data-focus-id="${escapeHtml(src.id)}">${escapeHtml(src.label)}</button>
      <span style="color:var(--muted)">↔</span>
      <button class="link-chip" type="button" data-focus-id="${escapeHtml(dst.id)}">${escapeHtml(dst.label)}</button>
    </div>
    <div class="badge-row">
      <span class="badge" style="border-color:${EDGE_COLORS[d.type] || '#64748b'}">${escapeHtml(d.type)}</span>
      <span class="badge ${escapeHtml(d.confidence)}">${escapeHtml(d.confidence)}</span>
      <span class="badge">weight: ${Number(d.weight).toFixed(4)}</span>
      <span class="badge">${d.crossCluster ? 'cross-cluster' : 'intra-cluster'}</span>
    </div>

    <div class="field">
      <div class="field-label">Endpoints (Paths)</div>
      <div class="mono-box" style="margin-bottom:6px"><strong>${escapeHtml(src.label)}:</strong> ${escapeHtml(src.path || '')}</div>
      <div class="mono-box"><strong>${escapeHtml(dst.label)}:</strong> ${escapeHtml(dst.path || '')}</div>
    </div>

    <div class="field">
      <div class="field-label">Evidence (${evidence.length})</div>
      <ul class="evidence-list">
        ${evidence.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
      </ul>
    </div>

    <div class="field">
      <div class="field-label">${signals ? '5-Signal Breakdown' : 'Effective Signal Weights'}</div>
      <table class="signal-table">
        ${signalRows}
        <tr><td><strong>Total Weight</strong></td><td><strong>${Number(d.weight).toFixed(4)}</strong></td></tr>
      </table>
    </div>
  `;

  inspector.querySelectorAll('[data-focus-id]').forEach((btn) => {
    btn.addEventListener('click', () => graphEngine.focusElementById(btn.dataset.focusId));
  });

  openSelectionDrawer('Edge Details');
}

function selectClusterTab(clusterId) {
  graphEngine.focusCluster(clusterId);
  syncActiveTabButton();
  if (clusterId === null) {
    sandbox.closeWorkbench();
  } else {
    setRailTab('extract');
  }
}

function setLayoutMode(nextMode) {
  document.getElementById('btn-layout-force').classList.toggle('active', nextMode === 'force');
  document.getElementById('btn-layout-tree').classList.toggle('active', nextMode === 'tree');
  graphEngine.setLayout(nextMode);
}

function resetAndLoadClusters(data, explicitTarget = null) {
  sandbox.closeAll();
  closeSelectionDrawer();

  currentScanTarget =
    explicitTarget ||
    data.meta?.sourceUrl ||
    (data.meta?.source && !String(data.meta.source).toLowerCase().endsWith('.json')
      ? data.meta.source
      : null);

  if (currentScanTarget) {
    data.meta = {
      ...(data.meta || {}),
      source: currentScanTarget,
      sourceUrl: currentScanTarget
    };
  }

  graphData = data;
  const loadInfo = graphEngine.load(data);
  baseWeights = { ...loadInfo.baseWeights };
  currentWeights = { ...loadInfo.baseWeights };

  const mwSlider = document.getElementById('slider-min-weight');
  const mwVal = document.getElementById('val-min-weight');
  if (mwSlider) mwSlider.value = String(loadInfo.defaultMinEdgeWeight);
  if (mwVal) mwVal.textContent = loadInfo.defaultMinEdgeWeight.toFixed(2);

  updateSourcePill();
  renderKpis(loadInfo);
  renderClusterTabs();
  renderEdgeLegend();
  renderSliders();
  renderEdgeCountsTable();
  renderRoleLegend();
  setPlayButtonState(false);
  hideTargetOverlay();
}

function openTargetOverlay() {
  const overlay = document.getElementById('target-overlay');
  const errBox = document.getElementById('target-error');
  const statusBox = document.getElementById('target-status');
  if (errBox) {
    errBox.textContent = '';
    errBox.classList.remove('visible');
  }
  if (statusBox) statusBox.classList.remove('visible');
  if (overlay) overlay.classList.remove('hidden');
  const input = document.getElementById('target-input');
  if (input) {
    if (currentScanTarget && !input.value) input.value = currentScanTarget;
    setTimeout(() => input.focus(), 40);
  }
  checkLastScanAvailable();
}

function hideTargetOverlay() {
  const overlay = document.getElementById('target-overlay');
  if (overlay) overlay.classList.add('hidden');
}

async function checkLastScanAvailable() {
  const btn = document.getElementById('btn-load-last-scan');
  if (!btn) return false;
  const ok = await api.checkClustersAvailable();
  btn.style.display = ok ? 'inline-flex' : 'none';
  return ok;
}

function setTargetMode(mode) {
  const next = mode === 'desktop' || mode === 'local' ? mode : 'web';
  targetMode = next;
  document.querySelectorAll('[data-target-mode]').forEach((btn) => {
    const active = btn.dataset.targetMode === next;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  const webPanel = document.getElementById('target-panel-web');
  const deskPanel = document.getElementById('target-panel-desktop');
  const localPanel = document.getElementById('target-panel-local');
  if (webPanel) webPanel.hidden = next !== 'web';
  if (deskPanel) deskPanel.hidden = next !== 'desktop';
  if (localPanel) localPanel.hidden = next !== 'local';

  const errBox = document.getElementById('target-error');
  if (errBox) {
    errBox.textContent = '';
    errBox.classList.remove('visible');
  }
  if (next === 'desktop') {
    const sel = document.getElementById('app-select');
    if (sel && sel.options.length <= 1) refreshDesktopApps();
  }
}

async function refreshDesktopApps() {
  const sel = document.getElementById('app-select');
  const btn = document.getElementById('btn-refresh-apps');
  const hint = document.getElementById('desktop-apps-hint');
  if (!sel || !btn) return;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Refreshing…';
  if (hint) hint.textContent = 'Querying Windows UI Automation for visible top-level windows…';
  try {
    const { apps } = await api.fetchDesktopApps();
    const list = Array.isArray(apps) ? apps : [];
    sel.innerHTML = '';
    if (list.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No visible titled windows found';
      sel.appendChild(opt);
      if (hint) hint.textContent = 'Open an app (e.g. Calculator or Notepad) and click Refresh Open Apps.';
    } else {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = `Select a running app (${list.length} open)…`;
      sel.appendChild(placeholder);
      for (const app of list) {
        const opt = document.createElement('option');
        opt.value = String(app.pid);
        opt.dataset.title = app.title;
        opt.dataset.process = app.processName;
        const shortTitle = app.title.length > 52 ? `${app.title.slice(0, 50)}…` : app.title;
        opt.textContent = `${app.processName} — ${shortTitle} (PID ${app.pid})`;
        sel.appendChild(opt);
      }
      if (hint) hint.textContent = `Found ${list.length} visible window(s). Pick one and click Generate Topology Graph.`;
    }
  } catch (err) {
    if (hint) hint.textContent = `Failed to list apps: ${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh Open Apps';
  }
}

async function runScanFromOverlay() {
  if (isScanningPage) return;
  const errBox = document.getElementById('target-error');
  const statusBox = document.getElementById('target-status');
  const statusText = document.getElementById('target-status-text');
  const webInput = document.getElementById('target-input');
  const localInput = document.getElementById('target-local-input');
  const appSelect = document.getElementById('app-select');
  const submitBtn = document.getElementById('btn-generate-graph');
  const lastBtn = document.getElementById('btn-load-last-scan');
  const presetBtns = document.querySelectorAll('.preset-btn');

  let scanPayload;
  if (targetMode === 'desktop') {
    const pid = Number(appSelect?.value || 0);
    if (!Number.isInteger(pid) || pid <= 0) {
      errBox.textContent = 'Please click Refresh Open Apps and select a running Windows application.';
      errBox.classList.add('visible');
      return;
    }
    const opt = appSelect.options[appSelect.selectedIndex];
    scanPayload = { kind: 'desktop', pid, title: opt?.dataset?.title || '' };
  } else if (targetMode === 'local') {
    const rawLocal = String(localInput?.value || '').trim();
    if (!rawLocal) {
      errBox.textContent = 'Please enter a relative HTML path inside the project (e.g. fixtures/sample.html).';
      errBox.classList.add('visible');
      return;
    }
    scanPayload = { kind: 'local', target: rawLocal };
  } else {
    const target = normalizeClientTarget(webInput?.value || '');
    if (!target) {
      errBox.textContent = 'Please enter a valid http:// or https:// URL.';
      errBox.classList.add('visible');
      return;
    }
    if (webInput) webInput.value = target;
    scanPayload = { kind: 'web', target };
  }

  errBox.textContent = '';
  errBox.classList.remove('visible');
  statusText.textContent =
    targetMode === 'desktop'
      ? 'Walking Windows UI Automation tree...'
      : 'Scanning webpage DOM & scripts...';
  statusBox.classList.add('visible');
  isScanningPage = true;
  submitBtn.disabled = true;
  lastBtn.disabled = true;
  if (webInput) webInput.disabled = true;
  if (localInput) localInput.disabled = true;
  if (appSelect) appSelect.disabled = true;
  presetBtns.forEach((b) => { b.disabled = true; });
  submitBtn.innerHTML = '<span class="spinner"></span> Scanning…';

  const phaseTimer = setTimeout(() => {
    if (isScanningPage && statusText) {
      statusText.textContent = 'Building clusters & topology graph...';
    }
  }, 2400);

  try {
    const payload = await api.scanTarget(scanPayload);
    if (!payload.ok || !payload.clusters) {
      throw new Error(payload.error || 'Scan completed without cluster data.');
    }
    resetAndLoadClusters(payload.clusters, payload.target || scanPayload.target || null);
    showToast(`Scanned ${payload.target || 'target'} (${payload.clusters.meta?.communityCount ?? 0} clusters)`);
  } catch (err) {
    errBox.textContent = err.message || 'Scan failed.';
    errBox.classList.add('visible');
  } finally {
    clearTimeout(phaseTimer);
    isScanningPage = false;
    statusBox.classList.remove('visible');
    submitBtn.disabled = false;
    lastBtn.disabled = false;
    if (webInput) webInput.disabled = false;
    if (localInput) localInput.disabled = false;
    if (appSelect) appSelect.disabled = false;
    presetBtns.forEach((b) => { b.disabled = false; });
    submitBtn.textContent = 'Generate Topology Graph';
  }
}

function wireControls() {
  graphEngine.init(document.getElementById('graph-canvas'), {
    stageEl: document.getElementById('graph-stage'),
    tipEl: document.getElementById('canvas-tip'),
    onSelectNode: inspectNode,
    onSelectEdge: inspectEdge,
    onSelectBackground: () => {
      closeSelectionDrawer();
    },
    onVisibleEdgeCountChange: (shown, total) => {
      const counter = document.getElementById('visible-edge-count');
      if (counter) counter.textContent = `${shown} / ${total}`;
    },
    onClusterTabSync: () => syncActiveTabButton(),
    onDissectCluster: (clusterId) => {
      if (clusterId !== null && clusterId >= 0) {
        closeSelectionDrawer();
        setRailTab('extract');
        sandbox.openWorkbench(clusterId);
      }
    },
    onViewChange: syncViewSwitcher,
    onLayoutStateChange: setPlayButtonState
  });

  // Expose engine handle solely for lightweight diagnostics
  window.__stratumGraphEngine = graphEngine;

  // 3-view switcher toolbar (Zoomable clusters | Coupling ring | Matrix)
  document.querySelectorAll('[data-graph-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      graphEngine.setView(btn.dataset.graphView);
    });
  });

  const subbarDissectBtn = document.getElementById('btn-subbar-dissect');
  if (subbarDissectBtn) {
    subbarDissectBtn.addEventListener('click', () => {
      const { activeClusterId } = graphEngine.getState();
      if (activeClusterId !== null && activeClusterId >= 0) {
        sandbox.openWorkbench(activeClusterId);
      }
    });
  }

  // Left rail collapse toggle
  document.getElementById('btn-rail-toggle').addEventListener('click', () => {
    const shell = document.getElementById('left-rail-shell');
    const isCollapsed = shell.classList.contains('collapsed');
    setLeftRailOpen(isCollapsed);
  });

  // Left rail sub-tabs (General / Signals / Extract)
  document.querySelectorAll('.rail-tab').forEach((btn) => {
    btn.addEventListener('click', () => setRailTab(btn.dataset.railTab));
  });

  // General tab controls
  document.getElementById('select-node-size').addEventListener('change', (evt) => {
    graphEngine.setNodeSizeMetric(evt.target.value);
  });

  document.getElementById('select-node-color').addEventListener('change', (evt) => {
    graphEngine.setNodeColorMode(evt.target.value);
    renderRoleLegend();
  });

  const scaleSlider = document.getElementById('slider-node-scale');
  const scaleVal = document.getElementById('val-node-scale');
  scaleSlider.addEventListener('input', () => {
    const next = Number(scaleSlider.value);
    scaleVal.textContent = `${next.toFixed(1)}×`;
    graphEngine.setNodeScale(next);
  });

  document.getElementById('toggle-all-labels').addEventListener('change', (evt) => {
    graphEngine.setShowAllLabels(evt.target.checked);
  });

  document.getElementById('toggle-cluster-hulls').addEventListener('change', (evt) => {
    graphEngine.setShowClusterHulls(evt.target.checked);
  });

  const minWeightSlider = document.getElementById('slider-min-weight');
  const minWeightVal = document.getElementById('val-min-weight');
  minWeightSlider.addEventListener('input', () => {
    const val = Number(minWeightSlider.value);
    minWeightVal.textContent = val.toFixed(2);
    debouncedSetMinEdgeWeight(val);
  });

  // Zoom controls (shown in Zoomable clusters view)
  document.getElementById('btn-zoom-in').addEventListener('click', () => graphEngine.zoomIn());
  document.getElementById('btn-zoom-out').addEventListener('click', () => graphEngine.zoomOut());
  document.getElementById('btn-zoom-fit').addEventListener('click', () => graphEngine.fit());

  // Signals tab controls
  document.getElementById('btn-reset-weights').addEventListener('click', () => {
    debouncedUpdateSignalWeights.cancel();
    currentWeights = { ...baseWeights };
    renderSliders();
    graphEngine.updateSignalWeights(currentWeights);
  });

  // Extract tab controls
  document.querySelectorAll('[data-extract-tab-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.extractTabMode;
      sandbox.setExtractMode(next);
      document.querySelectorAll('[data-extract-tab-mode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.extractTabMode === next);
      });
    });
  });

  document
    .getElementById('btn-extract-cluster')
    .addEventListener('click', () => sandbox.triggerExtractActiveCluster());
  document.getElementById('btn-dissect-component').addEventListener('click', () => {
    const { activeClusterId } = graphEngine.getState();
    if (activeClusterId !== null) sandbox.openWorkbench(activeClusterId);
  });

  // Top bar & subbar controls
  document.getElementById('btn-new-website').addEventListener('click', openTargetOverlay);
  document.getElementById('btn-layout-play').addEventListener('click', () => {
    const running = graphEngine.toggleLayoutPlayback();
    setPlayButtonState(running);
  });
  document.getElementById('btn-layout-force').addEventListener('click', () => setLayoutMode('force'));
  document.getElementById('btn-layout-tree').addEventListener('click', () => setLayoutMode('tree'));
  document.getElementById('btn-fit').addEventListener('click', () => graphEngine.fit(60));
  document.getElementById('btn-relayout').addEventListener('click', () => graphEngine.relayout());
  document.getElementById('btn-save-png').addEventListener('click', () => graphEngine.exportPng());
  document.getElementById('btn-clear').addEventListener('click', () => {
    debouncedSetMinEdgeWeight.cancel();
    sandbox.closeWorkbench();
    closeSelectionDrawer();
    graphEngine.resetFilters();
    const { defaultMinEdgeWeight } = graphEngine.getState();
    minWeightSlider.value = String(defaultMinEdgeWeight);
    minWeightVal.textContent = defaultMinEdgeWeight.toFixed(2);
    syncActiveTabButton();
    renderEdgeLegend();
  });

  document.getElementById('btn-selection-close').addEventListener('click', () => {
    graphEngine.clearSelection();
    closeSelectionDrawer();
  });

  // Vault dropdown
  document.getElementById('btn-vault').addEventListener('click', (evt) => {
    evt.stopPropagation();
    const dd = document.getElementById('vault-dropdown');
    const willOpen = !dd.classList.contains('open');
    dd.classList.toggle('open', willOpen);
    if (willOpen) sandbox.refreshVault();
  });

  document.addEventListener('click', (evt) => {
    const dd = document.getElementById('vault-dropdown');
    if (dd && !evt.target.closest('.vault-menu-wrap')) {
      dd.classList.remove('open');
    }
  });

  // Universal landing screen mode switcher, presets, desktop app refresh, submit
  document.querySelectorAll('[data-target-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setTargetMode(btn.dataset.targetMode));
  });

  document.getElementById('btn-refresh-apps')?.addEventListener('click', refreshDesktopApps);

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inputEl = document.getElementById('target-input');
      if (inputEl) {
        inputEl.value = btn.dataset.preset;
        inputEl.focus();
      }
    });
  });

  document.querySelectorAll('[data-local-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inputEl = document.getElementById('target-local-input');
      if (inputEl) {
        inputEl.value = btn.dataset.localPreset;
        inputEl.focus();
      }
    });
  });

  document.getElementById('target-form').addEventListener('submit', (evt) => {
    evt.preventDefault();
    runScanFromOverlay();
  });

  document.getElementById('btn-load-last-scan').addEventListener('click', async () => {
    const errBox = document.getElementById('target-error');
    errBox.classList.remove('visible');
    try {
      const data = await api.fetchClusters();
      resetAndLoadClusters(data);
    } catch (err) {
      errBox.textContent = `Could not load last scan: ${err.message}`;
      errBox.classList.add('visible');
    }
  });

  // Escape hierarchy: modal -> workbench -> selection drawer
  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape') {
      if (sandbox.handleEscape()) return;
      if (graphData) {
        graphEngine.clearSelection();
        closeSelectionDrawer();
      }
    }
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => graphEngine.resize(), 120);
  });
}

async function boot() {
  wireControls();
  sandbox.refreshVault();
  await checkLastScanAvailable();
  openTargetOverlay();
}

boot();
