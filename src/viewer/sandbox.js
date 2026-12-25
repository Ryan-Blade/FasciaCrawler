import { buildDesktopSimulatorHtml } from './desktopSimulator.js';

function slugifyClient(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function getBundlePath(item) {
  const relBundle = item.files?.bundle || 'dist/widget.bundle.js';
  return `/vault/${item.slug}/${relBundle.replace(/^\/+/, '')}`;
}

function buildEmbedSnippet(item) {
  const tagName = item.tagName || `stratum-${item.slug}`;
  const bundleUrl = `${window.location.origin}${getBundlePath(item)}`;
  return `<script src="${bundleUrl}"><\/script>\n<${tagName}></${tagName}>`;
}

function buildSandboxSrcDoc(item, theme) {
  const tagName = item.tagName || `stratum-${item.slug}`;
  const bundleUrl = `${window.location.origin}${getBundlePath(item)}?t=${Date.now()}`;
  const bg = theme === 'dark' ? '#0f172a' : '#f8fafc';
  const fg = theme === 'dark' ? '#e2e8f0' : '#0f172a';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      min-height: 100vh;
      background-color: ${bg};
      color: ${fg};
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
  </style>
</head>
<body>
  <script src="${bundleUrl}"><\/script>
  <${tagName}></${tagName}>
</body>
</html>`;
}

function summarizeLayerConfidence(layer) {
  const items = Array.isArray(layer?.items) ? layer.items : [];
  const staticCount = items.filter((i) => i.confidence === 'static').length;
  const inferredCount = items.filter((i) => i.confidence === 'inferred').length;
  return { staticCount, inferredCount, total: items.length };
}

function renderUnifiedDiffLines(patchText, escapeHtml) {
  const lines = String(patchText || '').split('\n');
  return lines
    .map((line) => {
      let cls = '';
      if (
        line.startsWith('+++') ||
        line.startsWith('---') ||
        line.startsWith('===') ||
        line.startsWith('Index:')
      ) {
        cls = 'meta';
      } else if (line.startsWith('@@')) {
        cls = 'hunk';
      } else if (line.startsWith('+')) {
        cls = 'add';
      } else if (line.startsWith('-')) {
        cls = 'del';
      }
      return `<span class="diff-line ${cls}">${escapeHtml(line)}</span>`;
    })
    .join('');
}

export function createSandboxManager({
  api,
  graphEngine,
  escapeHtml,
  showToast,
  copyText,
  getContext,
  onExtractStateChange,
  onDrawerToggle
}) {
  let vaultItems = [];
  let isExtracting = false;
  let extractMode = 'auto'; // 'auto' | 'static' | 'behavioral'
  let sandboxModalEl = null;
  let activeSandboxSlug = null;
  let sandboxCanvasTheme = 'light'; // 'light' | 'dark'

  let workbenchClusterId = null;
  let workbenchData = null;
  let workbenchActiveLayer = 'structure';
  let workbenchDraft = { structure: '', style: '', behavior: '', data: '' };
  let workbenchOriginal = { structure: '', style: '', behavior: '', data: '' };
  let workbenchDirty = false;
  let workbenchSandboxMounted = false;
  let workbenchFetchSeq = 0;

  let reconcileModalEl = null;

  function buildDynamicSlug(clusterId) {
    const { graphData } = getContext();
    const meta = graphData?.meta || {};
    const src = meta.sourceUrl || meta.source || '';
    if (!src || src.toLowerCase().endsWith('.json')) {
      return undefined;
    }

    let sitePrefix = '';
    if (/^https?:\/\//i.test(src)) {
      try {
        const host = new URL(src).hostname.replace(/^www\./i, '');
        const parts = host.split('.').filter(Boolean);
        sitePrefix = slugifyClient(parts.length > 2 ? parts.slice(0, -1).join('-') : parts[0]);
      } catch {
        sitePrefix = '';
      }
    } else {
      const fileName = src.split(/[\\/]/).pop() || '';
      sitePrefix = slugifyClient(fileName.replace(/\.[^.]+$/, ''));
    }

    const cluster = (graphData?.clusters || []).find((c) => Number(c.id) === Number(clusterId));
    const rawName = cluster?.name || `cluster-${clusterId}`;
    const shortRoot = rawName.split('.')[0].replace(/^#/, '');
    return slugifyClient([sitePrefix, `c${clusterId}`, shortRoot].filter(Boolean).join('-'));
  }

  function unmountSandboxModal() {
    if (sandboxModalEl) {
      const iframe = sandboxModalEl.querySelector('iframe');
      if (iframe) {
        iframe.srcdoc = '';
        iframe.remove();
      }
      sandboxModalEl.remove();
      sandboxModalEl = null;
    }
    activeSandboxSlug = null;
  }

  async function openDesktopBlueprintModal(item) {
    unmountSandboxModal();
    const slug = item.slug;
    activeSandboxSlug = slug;
    const title = item.displayName || item.tagName || slug;
    const paths = item.paths || {
      simulator: `/vault/${slug}/simulator.html`,
      uiaManifest: `/vault/${slug}/uia-manifest.json`,
      uiaScript: `/vault/${slug}/uia-patterns.ps1`
    };

    const backdrop = document.createElement('div');
    backdrop.className = 'sandbox-backdrop';
    backdrop.innerHTML = `
      <div class="sandbox-modal" role="dialog" aria-modal="true" aria-label="Desktop Blueprint preview for ${escapeHtml(title)}">
        <div class="sandbox-header">
          <div class="sandbox-title-group">
            <span class="sandbox-title">${escapeHtml(title)}</span>
            <span class="badge static">desktop blueprint</span>
            ${item.nodeCount !== null && item.nodeCount !== undefined ? `<span class="badge">${item.nodeCount} controls</span>` : ''}
            ${item.sourceUrl ? `<span class="badge" title="${escapeHtml(item.sourceUrl)}">${escapeHtml(String(item.sourceUrl).slice(0, 42))}</span>` : ''}
          </div>
          <div class="sandbox-actions">
            <button type="button" class="btn" data-action="close-modal">Close &times;</button>
          </div>
        </div>
        <div class="sandbox-tabs">
          <button type="button" class="sandbox-tab active" data-bp-tab="simulator">Interactive Simulator</button>
          <button type="button" class="sandbox-tab" data-bp-tab="manifest">UIA Manifest (JSON)</button>
          <button type="button" class="sandbox-tab" data-bp-tab="script">UIA Pattern Script (.ps1)</button>
          <button type="button" class="sandbox-tab" data-bp-tab="html">Simulator HTML</button>
        </div>
        <div class="sandbox-body" id="sandbox-body"></div>
      </div>
    `;

    document.body.appendChild(backdrop);
    sandboxModalEl = backdrop;
    const bodyEl = backdrop.querySelector('#sandbox-body');
    const cache = {};

    async function loadFile(key, url) {
      if (cache[key] !== undefined) return cache[key];
      const text = await api.fetchTextNoStore(url);
      cache[key] = text;
      return text;
    }

    async function renderTab(tab) {
      backdrop.querySelectorAll('[data-bp-tab]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.bpTab === tab);
      });

      if (tab === 'simulator') {
        bodyEl.innerHTML = `<div class="sandbox-code-wrap"><div class="empty-hint">Loading interactive simulator…</div></div>`;
        try {
          const html = await loadFile('sim', paths.simulator);
          if (!sandboxModalEl) return;
          const iframe = document.createElement('iframe');
          iframe.className = 'sandbox-iframe';
          iframe.setAttribute('sandbox', 'allow-scripts');
          iframe.setAttribute('title', `Desktop UIA simulator for ${title}`);
          iframe.srcdoc = html;
          bodyEl.innerHTML = '';
          bodyEl.appendChild(iframe);
        } catch (err) {
          bodyEl.innerHTML = `<div class="sandbox-code-wrap"><div class="wb-error">${escapeHtml(err.message)}</div></div>`;
        }
        return;
      }

      const map = {
        manifest: { key: 'manifest', url: paths.uiaManifest, label: 'uia-manifest.json' },
        script: { key: 'script', url: paths.uiaScript, label: 'uia-patterns.ps1' },
        html: { key: 'sim', url: paths.simulator, label: 'simulator.html' }
      };
      const entry = map[tab];
      bodyEl.innerHTML = `<div class="sandbox-code-wrap"><div class="empty-hint">Loading ${escapeHtml(entry.label)}…</div></div>`;
      try {
        const text = await loadFile(entry.key, entry.url);
        if (!sandboxModalEl) return;
        bodyEl.innerHTML = `
          <div class="sandbox-code-wrap">
            <div class="section-header">
              <span class="section-title">${escapeHtml(entry.label)}</span>
              <button type="button" class="btn" id="bp-copy-btn">Copy</button>
            </div>
            <pre class="sandbox-code">${escapeHtml(text)}</pre>
          </div>
        `;
        bodyEl.querySelector('#bp-copy-btn').addEventListener('click', () => {
          copyText(text, `${entry.label} copied`);
        });
      } catch (err) {
        bodyEl.innerHTML = `<div class="sandbox-code-wrap"><div class="wb-error">${escapeHtml(err.message)}</div></div>`;
      }
    }

    backdrop.querySelector('[data-action="close-modal"]').addEventListener('click', unmountSandboxModal);
    backdrop.addEventListener('click', (evt) => {
      if (evt.target === backdrop) unmountSandboxModal();
    });
    backdrop.querySelectorAll('[data-bp-tab]').forEach((btn) => {
      btn.addEventListener('click', () => renderTab(btn.dataset.bpTab));
    });
    renderTab('simulator');
  }

  async function openSandboxModal(item) {
    if (item?.targetKind === 'desktop' || item?.extractorMode === 'desktop-blueprint') {
      return openDesktopBlueprintModal(item);
    }
    unmountSandboxModal();
    const slug = item.slug;
    activeSandboxSlug = slug;
    const tagName = item.tagName || `stratum-${slug}`;
    const confidence = item.confidence || 'static';
    const isCached = Boolean(item.cached);
    const cachedBadgeHtml = isCached
      ? `<span class="badge cached-pill" title="Served from Stratum extraction cache">Cached</span>`
      : '';
    const paths = item.paths || {
      markup: `/vault/${slug}/${(item.files?.markup || 'source/markup.html').replace(/^\/+/, '')}`,
      styles: `/vault/${slug}/${(item.files?.styles || 'source/styles.css').replace(/^\/+/, '')}`,
      behavior: `/vault/${slug}/${(item.files?.behavior || 'source/behavior.js').replace(/^\/+/, '')}`,
      bundle: getBundlePath(item),
      ...(item.files?.trace ? { trace: `/vault/${slug}/${item.files.trace.replace(/^\/+/, '')}` } : {})
    };
    const embedSnippet = buildEmbedSnippet(item);
    const verification = item.verification || null;
    const replayBadgeHtml = verification
      ? `<span class="badge replay-score">${verification.passedSteps}/${verification.totalSteps} steps matched (${Math.round((verification.matchRate || 0) * 100)}%)</span>`
      : '';
    const canReextract =
      (item.clusterId !== undefined && item.clusterId !== null) ||
      Boolean(item.sourceUrl && item.rootSelector);

    const backdrop = document.createElement('div');
    backdrop.className = 'sandbox-backdrop';
    backdrop.innerHTML = `
      <div class="sandbox-modal" role="dialog" aria-modal="true" aria-label="Sandbox preview for ${escapeHtml(tagName)}">
        <div class="sandbox-header">
          <div class="sandbox-title-group">
            <span class="sandbox-title">&lt;${escapeHtml(tagName)}&gt;</span>
            <span class="badge ${escapeHtml(confidence)}">${escapeHtml(confidence)}</span>
            ${replayBadgeHtml}
            ${item.nodeCount !== null && item.nodeCount !== undefined ? `<span class="badge">${item.nodeCount} nodes</span>` : ''}
            ${item.sourceUrl ? `<span class="badge" title="${escapeHtml(item.sourceUrl)}">${escapeHtml(String(item.sourceUrl).slice(0, 42))}</span>` : ''}
          </div>
          <div class="sandbox-actions">
            <div class="segmented" role="group" aria-label="Extraction mode">
              <button type="button" data-extract-mode="auto" class="${extractMode === 'auto' ? 'active' : ''}">Auto</button>
              <button type="button" data-extract-mode="static" class="${extractMode === 'static' ? 'active' : ''}">Static</button>
              <button type="button" data-extract-mode="behavioral" class="${extractMode === 'behavioral' ? 'active' : ''}">Behavioral</button>
            </div>
            ${cachedBadgeHtml}
            ${canReextract ? `<button type="button" class="btn btn-primary" data-action="reextract">Re-extract</button>` : ''}
            <div class="segmented" role="group" aria-label="Sandbox canvas theme">
              <button type="button" data-canvas-theme="light" class="${sandboxCanvasTheme === 'light' ? 'active' : ''}">Light</button>
              <button type="button" data-canvas-theme="dark" class="${sandboxCanvasTheme === 'dark' ? 'active' : ''}">Dark</button>
            </div>
            <button type="button" class="btn" data-action="copy-embed">Copy Embed Snippet</button>
            <button type="button" class="btn" data-action="close-modal">Close &times;</button>
          </div>
        </div>
        <div class="sandbox-tabs">
          <button type="button" class="sandbox-tab active" data-sandbox-tab="preview">Live Preview</button>
          <button type="button" class="sandbox-tab" data-sandbox-tab="html">HTML</button>
          <button type="button" class="sandbox-tab" data-sandbox-tab="css">CSS</button>
          <button type="button" class="sandbox-tab" data-sandbox-tab="js">JS</button>
          <button type="button" class="sandbox-tab" data-sandbox-tab="trace">Trace</button>
          <button type="button" class="sandbox-tab" data-sandbox-tab="embed">Embed</button>
        </div>
        <div class="sandbox-body" id="sandbox-body"></div>
      </div>
    `;

    document.body.appendChild(backdrop);
    sandboxModalEl = backdrop;

    const bodyEl = backdrop.querySelector('#sandbox-body');
    const sourceCache = { html: null, css: null, js: null, trace: null };
    let currentTab = 'preview';

    async function loadSource(kind, url) {
      if (sourceCache[kind] !== null) return sourceCache[kind];
      const text = await api.fetchTextNoStore(url);
      sourceCache[kind] = text;
      return text;
    }

    async function renderSandboxTab(tab) {
      currentTab = tab;
      backdrop.querySelectorAll('.sandbox-tab').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.sandboxTab === tab);
      });

      if (tab === 'preview') {
        const iframe = document.createElement('iframe');
        iframe.className = 'sandbox-iframe';
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.setAttribute('title', `Live sandbox preview for ${tagName}`);
        iframe.srcdoc = buildSandboxSrcDoc(item, sandboxCanvasTheme);
        bodyEl.innerHTML = '';
        bodyEl.appendChild(iframe);
        return;
      }

      if (tab === 'embed') {
        bodyEl.innerHTML = `
          <div class="sandbox-code-wrap">
            <div class="section-header">
              <span class="section-title">Drop-In Embed Snippet</span>
              <button type="button" class="btn" id="sandbox-copy-snippet">Copy Snippet</button>
            </div>
            <pre class="sandbox-code">${escapeHtml(embedSnippet)}</pre>
            <div class="field">
              <div class="field-label">Manifest Metadata</div>
              <dl class="kv-list">
                <dt>slug</dt><dd>${escapeHtml(slug)}</dd>
                <dt>clusterId</dt><dd>${escapeHtml(item.clusterId ?? '—')}</dd>
                <dt>extractorMode</dt><dd>${escapeHtml(item.extractorMode || 'static')}</dd>
                <dt>confidence</dt><dd><span class="badge ${escapeHtml(confidence)}">${escapeHtml(confidence)}</span></dd>
                ${verification ? `<dt>replayScore</dt><dd>${verification.passedSteps}/${verification.totalSteps} steps matched (${Math.round((verification.matchRate || 0) * 100)}%)</dd>` : ''}
                <dt>cssRules</dt><dd>${escapeHtml(item.stats?.cssRules ?? '—')}</dd>
                <dt>customProperties</dt><dd>${escapeHtml(item.stats?.customProperties ?? '—')}</dd>
                <dt>jsStatements</dt><dd>${escapeHtml(item.stats?.jsStatements ?? '—')}</dd>
                <dt>createdAt</dt><dd>${escapeHtml(item.createdAt || '—')}</dd>
              </dl>
            </div>
          </div>
        `;
        bodyEl.querySelector('#sandbox-copy-snippet').addEventListener('click', () => {
          copyText(embedSnippet, 'Embed snippet copied');
        });
        return;
      }

      if (tab === 'trace') {
        const emptyTraceHtml = `<div class="sandbox-code-wrap"><p class="empty-hint">No <code>trace.json</code> recorded for this widget (extracted in <strong>${escapeHtml(item.extractorMode || 'static')}</strong> mode). Switch mode to <strong>Behavioral</strong> and click <strong>Re-extract</strong> to record a behavioral trace.</p></div>`;
        if (!paths.trace) {
          bodyEl.innerHTML = emptyTraceHtml;
          return;
        }
        bodyEl.innerHTML = `<div class="sandbox-code-wrap"><div class="empty-hint">Loading trace.json...</div></div>`;
        try {
          const raw = await loadSource('trace', paths.trace);
          if (currentTab !== 'trace' || !sandboxModalEl) return;
          let formatted = raw;
          try {
            formatted = JSON.stringify(JSON.parse(raw), null, 2);
          } catch {
            // keep raw text
          }
          bodyEl.innerHTML = `
            <div class="sandbox-code-wrap">
              <div class="section-header">
                <span class="section-title">trace.json ${verification ? `— ${verification.passedSteps}/${verification.totalSteps} steps matched` : ''}</span>
                <button type="button" class="btn" id="sandbox-copy-source">Copy JSON</button>
              </div>
              <pre class="sandbox-code">${escapeHtml(formatted)}</pre>
            </div>
          `;
          bodyEl.querySelector('#sandbox-copy-source').addEventListener('click', () => {
            copyText(formatted, 'trace.json copied');
          });
        } catch {
          bodyEl.innerHTML = emptyTraceHtml;
        }
        return;
      }

      const urlMap = { html: paths.markup, css: paths.styles, js: paths.behavior };
      const labelMap = {
        html: 'source/markup.html',
        css: 'source/styles.css',
        js: 'source/behavior.js'
      };
      bodyEl.innerHTML = `<div class="sandbox-code-wrap"><div class="empty-hint">Loading ${escapeHtml(labelMap[tab])}...</div></div>`;
      try {
        const text = await loadSource(tab, urlMap[tab]);
        if (currentTab !== tab || !sandboxModalEl) return;
        bodyEl.innerHTML = `
          <div class="sandbox-code-wrap">
            <div class="section-header">
              <span class="section-title">${escapeHtml(labelMap[tab])}</span>
              <button type="button" class="btn" id="sandbox-copy-source">Copy ${tab.toUpperCase()}</button>
            </div>
            <pre class="sandbox-code">${escapeHtml(text)}</pre>
          </div>
        `;
        bodyEl.querySelector('#sandbox-copy-source').addEventListener('click', () => {
          copyText(text, `${tab.toUpperCase()} copied`);
        });
      } catch (err) {
        bodyEl.innerHTML = `<div class="sandbox-error">Failed to load ${escapeHtml(labelMap[tab])}: ${escapeHtml(err.message)}</div>`;
      }
    }

    backdrop.addEventListener('click', (evt) => {
      if (evt.target === backdrop) unmountSandboxModal();
    });
    backdrop.querySelector('[data-action="close-modal"]').addEventListener('click', unmountSandboxModal);
    backdrop.querySelector('[data-action="copy-embed"]').addEventListener('click', () => {
      copyText(embedSnippet, 'Embed snippet copied');
    });
    backdrop.querySelectorAll('.sandbox-tab').forEach((btn) => {
      btn.addEventListener('click', () => renderSandboxTab(btn.dataset.sandboxTab));
    });
    backdrop.querySelectorAll('[data-canvas-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sandboxCanvasTheme = btn.dataset.canvasTheme;
        backdrop.querySelectorAll('[data-canvas-theme]').forEach((b) => {
          b.classList.toggle('active', b.dataset.canvasTheme === sandboxCanvasTheme);
        });
        if (currentTab === 'preview') renderSandboxTab('preview');
      });
    });
    backdrop.querySelectorAll('[data-extract-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        extractMode = btn.dataset.extractMode;
        backdrop.querySelectorAll('[data-extract-mode]').forEach((b) => {
          b.classList.toggle('active', b.dataset.extractMode === extractMode);
        });
        document.querySelectorAll('[data-sidebar-mode], [data-extract-tab-mode]').forEach((b) => {
          const val = b.dataset.sidebarMode || b.dataset.extractTabMode;
          b.classList.toggle('active', val === extractMode);
        });
      });
    });

    const reextractBtn = backdrop.querySelector('[data-action="reextract"]');
    if (reextractBtn) {
      reextractBtn.addEventListener('click', async () => {
        reextractBtn.disabled = true;
        reextractBtn.innerHTML = '<span class="spinner"></span> Extracting…';
        sourceCache.html = null;
        sourceCache.css = null;
        sourceCache.js = null;
        sourceCache.trace = null;
        const oldIframe = bodyEl.querySelector('iframe');
        if (oldIframe) oldIframe.srcdoc = '';
        bodyEl.innerHTML = `<div class="sandbox-code-wrap"><div class="empty-hint"><span class="spinner" style="border-top-color:var(--accent);vertical-align:middle;margin-right:8px"></span>Re-extracting &lt;${escapeHtml(tagName)}&gt; in <strong>${escapeHtml(extractMode)}</strong> mode…</div></div>`;
        try {
          const payload = await api.extractCluster({
            clusterId:
              item.clusterId !== undefined && item.clusterId !== null ? item.clusterId : undefined,
            slug,
            mode: extractMode,
            source: item.sourceUrl || undefined,
            rootSelector: item.rootSelector || undefined,
            force: true
          });
          await refreshVault();
          openSandboxModal({ ...payload.manifest, paths: payload.paths, cached: Boolean(payload.cached) });
          showToast(`Re-extracted (${payload.modeUsed}): ${payload.manifest.confidence}`);
        } catch (err) {
          showToast(`Re-extract failed: ${err.message}`, 4800);
          reextractBtn.disabled = false;
          reextractBtn.textContent = 'Re-extract';
        }
      });
    }

    renderSandboxTab('preview');
  }

  async function refreshVault() {
    const btn = document.getElementById('btn-vault');
    const dropdown = document.getElementById('vault-dropdown');
    let vaultError = null;
    try {
      const data = await api.fetchVault();
      vaultItems = Array.isArray(data.items) ? data.items : [];
    } catch (err) {
      vaultItems = [];
      vaultError = err.message;
    }

    if (btn) btn.textContent = `Vault (${vaultItems.length})`;
    if (!dropdown) return;

    if (vaultError) {
      dropdown.innerHTML = `<div class="vault-empty">${escapeHtml(vaultError)}</div>`;
      return;
    }

    if (vaultItems.length === 0) {
      dropdown.innerHTML = `<div class="vault-empty">No extracted widgets yet. Open a cluster tab and click <strong>Extract &amp; Sandbox</strong>.</div>`;
      return;
    }

    dropdown.innerHTML = '';
    for (const item of vaultItems) {
      const wrapper = document.createElement('div');
      wrapper.className = 'vault-item-row';

      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'vault-item';
      const isDesktop = item.targetKind === 'desktop' || item.extractorMode === 'desktop-blueprint';
      const tagName = item.tagName || `stratum-${item.slug}`;
      const displayLabel = isDesktop
        ? item.displayName || tagName
        : `<${tagName}>`;
      const dateText = item.createdAt ? new Date(item.createdAt).toLocaleString() : '';
      const vText = item.verification
        ? ` · ${item.verification.passedSteps}/${item.verification.totalSteps} matched`
        : '';
      const metaLeft =
        item.clusterId !== null && item.clusterId !== undefined
          ? `C${escapeHtml(item.clusterId)} · ${item.nodeCount ?? 0} ${isDesktop ? 'controls' : 'nodes'}`
          : `${escapeHtml(item.extractorMode || 'behavioral')}${vText}`;
      row.innerHTML = `
        <div class="vault-item-top">
          <span>${escapeHtml(displayLabel)}</span>
          <span class="badge ${escapeHtml(isDesktop ? 'static' : item.confidence || 'static')}">${escapeHtml(isDesktop ? 'desktop' : item.confidence || 'static')}</span>
        </div>
        <div class="vault-item-meta">${metaLeft} · ${escapeHtml(dateText)}</div>
      `;
      row.addEventListener('click', () => {
        dropdown.classList.remove('open');
        openSandboxModal(item);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'vault-item-del';
      delBtn.title = `Delete ${item.slug}`;
      delBtn.setAttribute('aria-label', `Delete ${item.slug}`);
      delBtn.innerHTML = '&times;';
      delBtn.addEventListener('click', async (evt) => {
        evt.stopPropagation();
        delBtn.disabled = true;
        try {
          await api.deleteVaultItem(item.slug);
          if (activeSandboxSlug === item.slug) {
            unmountSandboxModal();
          }
          await refreshVault();
          showToast(`Deleted <${tagName}>`);
        } catch (err) {
          delBtn.disabled = false;
          showToast(`Delete failed: ${err.message}`, 4000);
        }
      });

      wrapper.appendChild(row);
      wrapper.appendChild(delBtn);
      dropdown.appendChild(wrapper);
    }
  }

  async function triggerExtractActiveCluster() {
    const { activeClusterId, currentScanTarget } = getContext();
    if (activeClusterId === null || activeClusterId === undefined || isExtracting) return;
    unmountSandboxModal();
    isExtracting = true;
    onExtractStateChange?.(true);

    try {
      const dynamicSlug = buildDynamicSlug(activeClusterId);
      const source =
        currentScanTarget && !String(currentScanTarget).toLowerCase().endsWith('.json')
          ? currentScanTarget
          : undefined;
      const payload = await api.extractCluster({
        clusterId: activeClusterId,
        slug: dynamicSlug,
        mode: extractMode,
        source
      });
      await refreshVault();
      openSandboxModal({ ...payload.manifest, paths: payload.paths, cached: Boolean(payload.cached) });
      const label =
        payload.manifest.targetKind === 'desktop'
          ? payload.manifest.displayName || payload.manifest.tagName
          : `<${payload.manifest.tagName}>`;
      const cacheNote = payload.cached ? ' · cached' : '';
      showToast(`Extracted ${label} (${payload.modeUsed}${cacheNote})`);
    } catch (err) {
      showToast(`Extract failed: ${err.message}`, 4800);
      console.error('Extraction failed:', err);
    } finally {
      isExtracting = false;
      onExtractStateChange?.(false);
    }
  }

  // --- Phase 4: Slide-Over Component Workbench Drawer ---
  function destroyWorkbenchIframe() {
    const drawer = document.getElementById('workbench-drawer');
    if (drawer) {
      const iframe = drawer.querySelector('iframe');
      if (iframe) {
        iframe.srcdoc = '';
        iframe.remove();
      }
    }
    workbenchSandboxMounted = false;
  }

  function closeReconciliationView() {
    if (reconcileModalEl) {
      reconcileModalEl.remove();
      reconcileModalEl = null;
    }
  }

  function closeWorkbench() {
    workbenchFetchSeq += 1;
    closeReconciliationView();
    destroyWorkbenchIframe();
    graphEngine.clearShadowFlags();
    workbenchClusterId = null;
    workbenchData = null;
    workbenchDirty = false;
    const drawer = document.getElementById('workbench-drawer');
    if (drawer) {
      const wasOpen = drawer.classList.contains('open');
      drawer.classList.remove('open');
      drawer.innerHTML = '';
      if (wasOpen) onDrawerToggle?.(false);
    }
  }

  function buildWorkbenchSrcDoc() {
    const meta = workbenchData?.meta || {};
    if (meta.targetKind === 'desktop') {
      const structItems =
        workbenchData?.layers?.structure?.items || workbenchData?.structure?.items || [];
      return buildDesktopSimulatorHtml({
        clusterTag: meta.clusterTag || `C${workbenchClusterId}`,
        clusterName: meta.clusterName || `Cluster ${workbenchClusterId}`,
        source: meta.source || '',
        nodes: structItems,
        propertiesText: workbenchDraft.style || '',
        dataText: workbenchDraft.data || '',
        theme: 'dark'
      });
    }

    const html = workbenchDraft.structure || '';
    const css = workbenchDraft.style || '';
    const rawJs = (workbenchDraft.behavior || '').replace(/<\/script>/gi, '<\\/script>');
    const encodedJs = JSON.stringify(rawJs)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f8fafc;
      color: #0f172a;
    }
    .stratum-guard-bar {
      position: fixed;
      left: 10px;
      right: 10px;
      bottom: 10px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      z-index: 2147483647;
      pointer-events: none;
    }
    .stratum-guard-badge {
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      padding: 5px 10px;
      border-radius: 7px;
      border: 1px solid rgba(217, 119, 6, 0.55);
      background: rgba(254, 243, 199, 0.96);
      color: #92400e;
      font: 11px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      box-shadow: 0 4px 12px rgba(15, 23, 42, 0.14);
    }
    ${css}
  </style>
</head>
<body>
${html}
<div class="stratum-guard-bar" id="stratum-guard-bar" aria-live="polite"></div>
<script>
(function () {
  const seenNotices = new Set();
  const bar = document.getElementById('stratum-guard-bar');

  function showIsolatedNotice(message, tag) {
    const key = (tag || '') + ':' + message;
    if (seenNotices.has(key) || !bar) return;
    seenNotices.add(key);
    if (seenNotices.size > 4) return;
    const badge = document.createElement('div');
    badge.className = 'stratum-guard-badge';
    badge.textContent = (tag ? tag + ': ' : '') + message;
    bar.appendChild(badge);
  }

  function formatIsolatedError(err) {
    const msg = String((err && err.message) || err || 'Unknown issue');
    const refMatch = msg.match(/^([A-Za-z_$][\\w$]*) is not defined/);
    if (refMatch) {
      return {
        tag: 'Isolated External Reference',
        text: 'External reference stubbed: ' + refMatch[1] + ' (outside cluster)'
      };
    }
    if (/Cannot read propert(y|ies) of (null|undefined)/i.test(msg)) {
      return {
        tag: 'Isolated External Reference',
        text: 'Skipped missing sibling-cluster DOM element (' + msg + ')'
      };
    }
    if (/SecurityError|localStorage|sessionStorage/i.test(msg)) {
      return {
        tag: 'Isolated Storage',
        text: 'Storage access shimmed inside sandbox'
      };
    }
    return {
      tag: 'Isolated External Reference',
      text: msg
    };
  }

  // Safe in-memory storage shim because sandbox="allow-scripts" has an opaque origin
  function makeMemoryStorage() {
    const store = Object.create(null);
    return {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
      clear: () => { for (const k of Object.keys(store)) delete store[k]; },
      key: (i) => Object.keys(store)[i] ?? null,
      get length() { return Object.keys(store).length; }
    };
  }
  try { void window.localStorage; } catch {
    try { Object.defineProperty(window, 'localStorage', { value: makeMemoryStorage() }); } catch {}
  }
  try { void window.sessionStorage; } catch {
    try { Object.defineProperty(window, 'sessionStorage', { value: makeMemoryStorage() }); } catch {}
  }

  // Stub common external analytics / global namespaces in isolated preview
  const noop = function () {};
  if (typeof window.dataLayer === 'undefined') window.dataLayer = [];
  if (typeof window.gtag === 'undefined') window.gtag = noop;
  if (typeof window.ga === 'undefined') window.ga = noop;
  if (typeof window.fbq === 'undefined') window.fbq = noop;
  if (typeof window.analytics === 'undefined') window.analytics = { track: noop, page: noop, identify: noop };
  if (typeof window.mixpanel === 'undefined') window.mixpanel = { track: noop, identify: noop };
  if (typeof window.Sentry === 'undefined') window.Sentry = { captureException: noop, captureMessage: noop };

  window.addEventListener('error', function (evt) {
    evt.preventDefault();
    const info = formatIsolatedError(evt.error || evt.message);
    showIsolatedNotice(info.text, info.tag);
  });
  window.addEventListener('unhandledrejection', function (evt) {
    evt.preventDefault();
    const info = formatIsolatedError(evt.reason);
    showIsolatedNotice(info.text, info.tag);
  });

  const clusterCode = ${encodedJs};
  if (!clusterCode || !clusterCode.trim()) return;

  // Validate syntax cleanly before executing so broken slices never crash the iframe
  let compiledFn;
  try {
    compiledFn = new Function(clusterCode);
  } catch (syntaxErr) {
    showIsolatedNotice(
      'Script slice could not be parsed cleanly (' + (syntaxErr.message || syntaxErr) + ')',
      'Isolated Preview Notice'
    );
    return;
  }

  try {
    compiledFn();
  } catch (err) {
    const info = formatIsolatedError(err);
    showIsolatedNotice(info.text, info.tag);
  }
})();
<\/script>
</body>
</html>`;
  }

  function getWorkbenchTarget() {
    const { currentScanTarget, graphData } = getContext();
    if (currentScanTarget) return currentScanTarget;
    const metaSrc = graphData?.meta?.sourceUrl || graphData?.meta?.source || '';
    return metaSrc && !String(metaSrc).toLowerCase().endsWith('.json') ? metaSrc : '';
  }

  function buildWorkbenchReconcilePayload() {
    return {
      target: getWorkbenchTarget(),
      clusterId: `C${workbenchClusterId}`,
      base: {
        structure: workbenchOriginal.structure,
        style: workbenchOriginal.style,
        behavior: workbenchOriginal.behavior
      },
      edited: {
        structure: workbenchDraft.structure,
        style: workbenchDraft.style,
        behavior: workbenchDraft.behavior
      },
      shadowLinks: Array.isArray(workbenchData?.shadowLinks) ? workbenchData.shadowLinks : [],
      confidenceMap: {
        structure: summarizeLayerConfidence(workbenchData?.layers?.structure || workbenchData?.structure),
        style: summarizeLayerConfidence(workbenchData?.layers?.style || workbenchData?.style),
        behavior: summarizeLayerConfidence(workbenchData?.layers?.behavior || workbenchData?.behavior)
      }
    };
  }

  async function openReconciliationView() {
    if (!workbenchData) return;
    closeReconciliationView();

    const reviewBtn = document.querySelector('#btn-wb-review');
    if (reviewBtn) {
      reviewBtn.disabled = true;
      reviewBtn.innerHTML = '<span class="spinner"></span> Diffing…';
    }

    const payload = buildWorkbenchReconcilePayload();
    let diffRes;
    try {
      diffRes = await api.computeDiff(payload);
    } catch (err) {
      showToast(`Diff failed: ${err.message}`, 4500);
      return;
    } finally {
      if (reviewBtn) {
        reviewBtn.disabled = false;
        reviewBtn.textContent = 'Review Diff & Merge';
      }
    }

    const clusterTag = workbenchData.meta?.clusterTag || `C${workbenchClusterId}`;
    const clusterName = workbenchData.meta?.clusterName || `Cluster ${workbenchClusterId}`;
    let activeConflict = diffRes.conflict || { hasConflict: false, mode: 'export-only' };
    const diff = diffRes.diff || { layers: {}, totalAdded: 0, totalRemoved: 0, combinedPatch: '' };
    const warnings = Array.isArray(diffRes.confidenceWarnings) ? diffRes.confidenceWarnings : [];
    const affectedLinks = Array.isArray(diffRes.affectedShadowLinks) ? diffRes.affectedShadowLinks : [];
    const isRemote = activeConflict.mode === 'export-only';

    const backdrop = document.createElement('div');
    backdrop.className = 'reconcile-backdrop';
    backdrop.id = 'reconcile-backdrop';
    document.body.appendChild(backdrop);
    reconcileModalEl = backdrop;

    let actionResult = null;

    function renderModal() {
      const layerMeta = [
        { key: 'structure', label: 'Structure (HTML)' },
        { key: 'style', label: 'Style (CSS)' },
        { key: 'behavior', label: 'Behavior (JS)' }
      ];

      const blastBannerHtml =
        affectedLinks.length > 0 || warnings.length > 0
          ? `
          <div class="reconcile-banner">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
              <strong>Blast Radius &amp; Confidence</strong>
              ${affectedLinks.length > 0 ? `<span class="badge flagged">${affectedLinks.length} FLAGGED shadow link${affectedLinks.length === 1 ? '' : 's'}</span>` : ''}
              ${warnings.length > 0 ? `<span class="badge inferred">${warnings.length} inferred warning${warnings.length === 1 ? '' : 's'}</span>` : ''}
            </div>
            ${warnings.map((w) => `<div style="color:#fde68a;margin-bottom:3px">⚠ ${escapeHtml(w)}</div>`).join('')}
            ${affectedLinks.length > 0
              ? `<div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px">
                  ${affectedLinks.map((sl) => `<span class="badge flagged" style="animation:none">${escapeHtml(sl.direction)} ${escapeHtml(sl.type)}: ${escapeHtml(sl.localLabel)} ↔ ${escapeHtml(sl.externalLabel)} (C${escapeHtml(sl.externalClusterId)})</span>`).join('')}
                </div>`
              : ''}
          </div>`
          : `<div class="reconcile-banner success"><strong>Clean Blast Radius:</strong> No cross-cluster shadow links flagged and no inferred-layer warnings.</div>`;

      const conflictHtml = activeConflict.hasConflict
        ? `
        <div class="reconcile-conflict" id="reconcile-conflict-panel">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <strong style="color:#fecaca">Conflict Detected on Local Disk</strong>
            <span class="badge diff-del">hasConflict: true</span>
          </div>
          <div style="font-size:0.8rem;color:#fee2e2">${escapeHtml(activeConflict.reason || 'Local file changed externally since extraction.')}</div>
          <div class="conflict-grid">
            <div class="conflict-col">
              <div class="field-label">External Disk Change</div>
              <pre>${escapeHtml(activeConflict.currentDiskSnippet || '(unable to read snippet)')}</pre>
            </div>
            <div class="conflict-col">
              <div class="field-label">Your Sandbox Edit</div>
              <pre>${escapeHtml(payload.edited.structure || payload.edited.style || payload.edited.behavior || '(empty)')}</pre>
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end">
            <button type="button" class="btn" id="btn-conflict-cancel">Cancel</button>
            <button type="button" class="btn" id="btn-conflict-export">Export Bundle Instead</button>
            <button type="button" class="btn btn-danger" id="btn-conflict-force">Force Apply (Keep Backup)</button>
          </div>
        </div>`
        : '';

      const resultHtml = actionResult
        ? actionResult.status === 'exported'
          ? `
          <div class="reconcile-banner success" id="reconcile-result-banner">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <strong>Bundle Exported Successfully</strong>
              <button type="button" class="btn" id="btn-result-copy-patch">Copy .patch</button>
            </div>
            <div class="mono-box" style="margin-top:6px">${escapeHtml(actionResult.exportDir)}</div>
            <div style="font-size:0.74rem;color:#cbd5e1;margin-top:5px">Saved: <code>component.html</code>, <code>component.css</code>, <code>component.js</code>, <code>changes.patch</code>, <code>provenance.json</code></div>
          </div>`
          : `
          <div class="reconcile-banner success" id="reconcile-result-banner">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <strong>Patch Applied to Local File</strong>
              <button type="button" class="btn" id="btn-result-copy-patch">Copy .patch</button>
            </div>
            <div style="font-size:0.78rem;margin-top:6px">Patched: <code>${escapeHtml(actionResult.target)}</code> (${escapeHtml((actionResult.patchedLayers || []).join(', '))})</div>
            <div style="font-size:0.76rem;color:#cbd5e1;margin-top:3px">Backup saved: <code>${escapeHtml(actionResult.backupPath)}</code></div>
          </div>`
        : '';

      const layerCardsHtml = layerMeta
        .map(({ key, label }) => {
          const layer = diff.layers?.[key] || {
            added: 0,
            removed: 0,
            changed: false,
            confidence: 'static',
            patch: ''
          };
          return `
          <div class="diff-layer-card" data-diff-layer="${key}">
            <div class="diff-layer-header">
              <div style="display:flex;align-items:center;gap:8px">
                <span>${label}</span>
                <span class="badge ${escapeHtml(layer.confidence || 'static')}">${escapeHtml(layer.confidence || 'static')}</span>
              </div>
              <div style="display:flex;align-items:center;gap:6px">
                <span class="badge diff-add">+${layer.added || 0}</span>
                <span class="badge diff-del">-${layer.removed || 0}</span>
                ${layer.changed ? '' : '<span class="badge">unchanged</span>'}
              </div>
            </div>
            <pre class="diff-pre">${layer.changed ? renderUnifiedDiffLines(layer.patch, escapeHtml) : '<span class="diff-line meta">No changes in this layer.</span>'}</pre>
          </div>`;
        })
        .join('');

      backdrop.innerHTML = `
        <div class="reconcile-modal" role="dialog" aria-modal="true" aria-label="Reconciliation View for ${escapeHtml(clusterTag)}">
          <div class="reconcile-header">
            <div class="wb-title-row">
              <span class="wb-title">Reconciliation View — ${escapeHtml(clusterTag)} · ${escapeHtml(clusterName)}</span>
              <span class="badge ${isRemote ? 'static' : 'behaviorally-verified'}">${isRemote ? 'export-only (live URL)' : 'local file'}</span>
              <span class="badge diff-add">+${diff.totalAdded || 0}</span>
              <span class="badge diff-del">-${diff.totalRemoved || 0}</span>
            </div>
            <button type="button" class="btn" id="btn-reconcile-close">Close &times;</button>
          </div>
          <div class="reconcile-body">
            ${resultHtml}
            ${conflictHtml}
            ${blastBannerHtml}
            ${layerCardsHtml}
          </div>
          <div class="reconcile-footer">
            <div style="font-size:0.75rem;color:var(--muted);font-family:var(--mono)">
              ${escapeHtml(payload.target || 'no target')}
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn" id="btn-reconcile-copy-patch">Copy .patch</button>
              ${!isRemote ? '<button type="button" class="btn btn-primary" id="btn-reconcile-apply">Apply Patch to Source</button>' : ''}
              <button type="button" class="btn ${isRemote ? 'btn-primary' : ''}" id="btn-reconcile-export">Export Reusable Bundle</button>
            </div>
          </div>
        </div>
      `;

      async function runReconcile({ exportOnly = false, forceOverwrite = false }) {
        const allBtns = backdrop.querySelectorAll('button');
        allBtns.forEach((b) => { b.disabled = true; });
        try {
          const { status, ok, data } = await api.reconcileComponent({
            ...payload,
            exportOnly,
            forceOverwrite
          });
          if (status === 409) {
            activeConflict = data.conflict || {
              hasConflict: true,
              mode: 'patch',
              reason: 'Conflict detected.'
            };
            actionResult = null;
            renderModal();
            return;
          }
          if (!ok) {
            throw new Error(data.error || `HTTP ${status}`);
          }
          actionResult = data;
          if (data.status === 'patched') {
            activeConflict = { hasConflict: false, mode: 'patch' };
          }
          renderModal();
          showToast(
            data.status === 'exported'
              ? `Exported bundle to ${data.exportDir}`
              : `Patched ${data.target} (backup saved)`
          );
        } catch (err) {
          showToast(`Reconcile failed: ${err.message}`, 4800);
          allBtns.forEach((b) => { b.disabled = false; });
        }
      }

      backdrop.querySelector('#btn-reconcile-close').addEventListener('click', closeReconciliationView);
      backdrop.querySelector('#btn-reconcile-copy-patch').addEventListener('click', () => {
        copyText(diff.combinedPatch || '', '.patch copied to clipboard');
      });
      const resCopyBtn = backdrop.querySelector('#btn-result-copy-patch');
      if (resCopyBtn) {
        resCopyBtn.addEventListener('click', () => {
          copyText(actionResult?.patch || diff.combinedPatch || '', '.patch copied to clipboard');
        });
      }
      const exportBtn = backdrop.querySelector('#btn-reconcile-export');
      if (exportBtn) {
        exportBtn.addEventListener('click', () => runReconcile({ exportOnly: true }));
      }
      const applyBtn = backdrop.querySelector('#btn-reconcile-apply');
      if (applyBtn) {
        applyBtn.addEventListener('click', () =>
          runReconcile({ exportOnly: false, forceOverwrite: false })
        );
      }
      const cCancel = backdrop.querySelector('#btn-conflict-cancel');
      if (cCancel) cCancel.addEventListener('click', closeReconciliationView);
      const cExport = backdrop.querySelector('#btn-conflict-export');
      if (cExport) cExport.addEventListener('click', () => runReconcile({ exportOnly: true }));
      const cForce = backdrop.querySelector('#btn-conflict-force');
      if (cForce) {
        cForce.addEventListener('click', () =>
          runReconcile({ exportOnly: false, forceOverwrite: true })
        );
      }
    }

    backdrop.addEventListener('click', (evt) => {
      if (evt.target === backdrop) closeReconciliationView();
    });

    renderModal();
  }

  function renderWorkbench() {
    const drawer = document.getElementById('workbench-drawer');
    if (!drawer || !workbenchData) return;

    const meta = workbenchData.meta || {};
    const clusterTag = meta.clusterTag || `C${workbenchClusterId}`;
    const clusterName = meta.clusterName || `Cluster ${workbenchClusterId}`;
    const links = Array.isArray(workbenchData.shadowLinks) ? workbenchData.shadowLinks : [];
    const labels = meta.layerLabels || {};
    const layerDefs = [
      { key: 'structure', label: labels.structure || 'Structure (HTML)' },
      { key: 'style', label: labels.style || 'Style (CSS)' },
      { key: 'behavior', label: labels.behavior || 'Behavior (JS)' },
      { key: 'data', label: labels.data || 'Data' }
    ];

    const activeLayerObj =
      workbenchData.layers?.[workbenchActiveLayer] || workbenchData[workbenchActiveLayer] || {};
    const conf = summarizeLayerConfidence(activeLayerObj);
    const confidenceBadges = [];
    if (conf.staticCount > 0) {
      confidenceBadges.push(`<span class="badge static">static (${conf.staticCount})</span>`);
    }
    if (conf.inferredCount > 0) {
      confidenceBadges.push(`<span class="badge inferred">inferred (${conf.inferredCount})</span>`);
    }
    if (conf.staticCount === 0 && conf.inferredCount === 0) {
      confidenceBadges.push('<span class="badge">empty (0)</span>');
    }

    drawer.innerHTML = `
      <div class="wb-header">
        <div class="wb-title-row">
          <span class="wb-title">${escapeHtml(clusterTag)} · ${escapeHtml(clusterName)}</span>
          ${workbenchDirty ? '<span class="badge flagged" id="wb-flagged-badge">FLAGGED</span>' : ''}
          <span class="badge">${links.length} shadow link${links.length === 1 ? '' : 's'}</span>
        </div>
        <div class="sandbox-actions">
          ${workbenchDirty ? '<button type="button" class="btn" id="btn-wb-reset">Reset Edits</button>' : ''}
          <button type="button" class="btn" id="btn-wb-close">Close &times;</button>
        </div>
      </div>
      <div class="wb-tabs" role="tablist" aria-label="Component vertical layers">
        ${layerDefs
          .map(
            (def) => `
          <button type="button" role="tab" class="wb-tab ${workbenchActiveLayer === def.key ? 'active' : ''}" data-wb-layer="${def.key}">
            ${def.label}
          </button>`
          )
          .join('')}
      </div>
      <div class="wb-body">
        <div class="wb-meta-bar">
          <div class="wb-badges">${confidenceBadges.join('')}</div>
          <div class="wb-sandbox-actions">
            <button type="button" class="btn btn-primary" id="btn-wb-mount">
              ${workbenchSandboxMounted ? 'Reload Sandbox' : 'Mount Sandbox'}
            </button>
            <button type="button" class="btn" id="btn-wb-review">Review Diff &amp; Merge</button>
            ${workbenchSandboxMounted ? '<button type="button" class="btn" id="btn-wb-unmount">Unmount</button>' : ''}
          </div>
        </div>

        <textarea id="wb-editor" class="wb-editor" spellcheck="false" aria-label="Editable ${escapeHtml(workbenchActiveLayer)} code"></textarea>

        <div id="wb-sandbox-slot"></div>

        <div class="wb-shadow-panel">
          <div class="section-header" style="margin-bottom:4px">
            <span class="section-title">Shadow Links (Blast Radius: ${links.length})</span>
            ${workbenchDirty ? '<span class="badge flagged">FLAGGED</span>' : '<span class="field-value" style="font-size:0.72rem;color:var(--muted)">Edit any layer to flag</span>'}
          </div>
          ${links.length === 0
            ? '<div class="field-value" style="color:var(--muted)">No cross-cluster eventBinding or dataBinding links.</div>'
            : `<ul class="wb-shadow-list">
                ${links
                  .map(
                    (link) => `
                  <li class="wb-shadow-item ${workbenchDirty ? 'flagged' : ''}" data-shadow-node="${escapeHtml(link.externalNodeId)}">
                    <div>
                      <strong>${escapeHtml(link.externalLabel)}</strong>
                      <span style="color:var(--muted)">(C${escapeHtml(link.externalClusterId)})</span>
                      <div style="font-size:0.71rem;color:var(--muted)">
                        ${escapeHtml(link.direction)} · ${escapeHtml(link.type)} · ${escapeHtml(link.localLabel)}
                      </div>
                    </div>
                    <div style="display:flex;align-items:center;gap:4px;flex-shrink:0">
                      ${workbenchDirty ? '<span class="badge flagged">FLAGGED</span>' : ''}
                      <span class="badge ${escapeHtml(link.confidence)}">${escapeHtml(link.confidence)}</span>
                    </div>
                  </li>`
                  )
                  .join('')}
              </ul>`}
        </div>
      </div>
    `;

    const editor = drawer.querySelector('#wb-editor');
    editor.value = workbenchDraft[workbenchActiveLayer] || '';
    editor.addEventListener('input', () => {
      workbenchDraft[workbenchActiveLayer] = editor.value;
      const wasDirty = workbenchDirty;
      workbenchDirty =
        workbenchDraft.structure !== workbenchOriginal.structure ||
        workbenchDraft.style !== workbenchOriginal.style ||
        workbenchDraft.behavior !== workbenchOriginal.behavior ||
        workbenchDraft.data !== workbenchOriginal.data;

      if (workbenchDirty && !wasDirty) {
        graphEngine.applyShadowFlags(links);
        const titleRow = drawer.querySelector('.wb-title-row');
        if (titleRow && !drawer.querySelector('#wb-flagged-badge')) {
          const b = document.createElement('span');
          b.className = 'badge flagged';
          b.id = 'wb-flagged-badge';
          b.textContent = 'FLAGGED';
          titleRow.insertBefore(b, titleRow.children[1] || null);
        }
        const shadowHeader = drawer.querySelector('.wb-shadow-panel .section-header');
        if (shadowHeader?.lastElementChild) {
          shadowHeader.lastElementChild.outerHTML = '<span class="badge flagged">FLAGGED</span>';
        }
        drawer.querySelectorAll('.wb-shadow-item').forEach((li) => {
          li.classList.add('flagged');
          const badgeWrap = li.lastElementChild;
          if (badgeWrap && !badgeWrap.querySelector('.badge.flagged')) {
            const fb = document.createElement('span');
            fb.className = 'badge flagged';
            fb.textContent = 'FLAGGED';
            badgeWrap.insertBefore(fb, badgeWrap.firstChild);
          }
        });
      } else if (!workbenchDirty && wasDirty) {
        graphEngine.clearShadowFlags();
        const b = drawer.querySelector('#wb-flagged-badge');
        if (b) b.remove();
        drawer.querySelectorAll('.wb-shadow-item.flagged').forEach((li) => {
          li.classList.remove('flagged');
          const fb = li.querySelector('.badge.flagged');
          if (fb) fb.remove();
        });
      }
    });

    const slot = drawer.querySelector('#wb-sandbox-slot');
    if (workbenchSandboxMounted && slot) {
      const wrap = document.createElement('div');
      wrap.className = 'wb-sandbox-wrap';
      const iframe = document.createElement('iframe');
      iframe.className = 'wb-iframe';
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', `Isolated sandbox for ${clusterTag}`);
      iframe.srcdoc = buildWorkbenchSrcDoc();
      wrap.appendChild(iframe);
      slot.appendChild(wrap);
    }

    drawer.querySelector('#btn-wb-close').addEventListener('click', closeWorkbench);
    const resetBtn = drawer.querySelector('#btn-wb-reset');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        workbenchDraft = { ...workbenchOriginal };
        workbenchDirty = false;
        graphEngine.clearShadowFlags();
        renderWorkbench();
      });
    }
    drawer.querySelector('#btn-wb-mount').addEventListener('click', () => {
      destroyWorkbenchIframe();
      workbenchSandboxMounted = true;
      renderWorkbench();
    });
    drawer.querySelector('#btn-wb-review').addEventListener('click', openReconciliationView);
    const unmountBtn = drawer.querySelector('#btn-wb-unmount');
    if (unmountBtn) {
      unmountBtn.addEventListener('click', () => {
        destroyWorkbenchIframe();
        renderWorkbench();
      });
    }
    drawer.querySelectorAll('[data-wb-layer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        workbenchActiveLayer = btn.dataset.wbLayer;
        renderWorkbench();
      });
    });
    drawer.querySelectorAll('[data-shadow-node]').forEach((li) => {
      li.addEventListener('click', () => {
        const nid = li.dataset.shadowNode;
        if (nid) graphEngine.centerAndInspectNode(nid);
      });
    });
  }

  async function openWorkbench(clusterId) {
    if (clusterId === null || clusterId === undefined || Number(clusterId) < 0) return;
    const numericId = Number(clusterId);
    const drawer = document.getElementById('workbench-drawer');
    if (!drawer) return;

    destroyWorkbenchIframe();
    closeReconciliationView();
    graphEngine.clearShadowFlags();

    workbenchClusterId = numericId;
    workbenchData = null;
    workbenchDirty = false;
    workbenchActiveLayer = 'structure';
    const seq = ++workbenchFetchSeq;

    drawer.classList.add('open');
    onDrawerToggle?.(true);
    drawer.innerHTML = `
      <div class="wb-header">
        <div class="wb-title-row">
          <span class="wb-title">C${numericId} · Component Workbench</span>
        </div>
        <button type="button" class="btn" id="btn-wb-close">Close &times;</button>
      </div>
      <div class="wb-loading"><span class="spinner" style="border-top-color:var(--accent);vertical-align:middle;margin-right:8px"></span>Extracting 4 vertical layers for C${numericId}…</div>
    `;
    drawer.querySelector('#btn-wb-close').addEventListener('click', closeWorkbench);

    try {
      const payload = await api.fetchVerticalSplit(numericId);
      if (seq !== workbenchFetchSeq) return;
      workbenchData = payload;
      workbenchOriginal = {
        structure: payload.structure?.html || '',
        style: payload.style?.css || '',
        behavior: payload.behavior?.js || '',
        data: JSON.stringify(payload.data?.items || [], null, 2)
      };
      workbenchDraft = { ...workbenchOriginal };
      renderWorkbench();
    } catch (err) {
      if (seq !== workbenchFetchSeq) return;
      drawer.innerHTML = `
        <div class="wb-header">
          <div class="wb-title-row">
            <span class="wb-title">C${numericId} · Component Workbench</span>
          </div>
          <button type="button" class="btn" id="btn-wb-close">Close &times;</button>
        </div>
        <div class="wb-body">
          <div class="wb-error">Failed to extract component C${numericId}: ${escapeHtml(err.message)}</div>
        </div>
      `;
      drawer.querySelector('#btn-wb-close').addEventListener('click', closeWorkbench);
    }
  }

  function handleEscape() {
    if (reconcileModalEl) {
      closeReconciliationView();
      return true;
    }
    if (sandboxModalEl) {
      unmountSandboxModal();
      return true;
    }
    const wbDrawer = document.getElementById('workbench-drawer');
    if (wbDrawer && wbDrawer.classList.contains('open')) {
      closeWorkbench();
      return true;
    }
    return false;
  }

  function closeAll() {
    unmountSandboxModal();
    closeWorkbench();
  }

  return {
    refreshVault,
    openSandboxModal,
    unmountSandboxModal,
    triggerExtractActiveCluster,
    openWorkbench,
    closeWorkbench,
    openReconciliationView,
    closeReconciliationView,
    handleEscape,
    closeAll,
    getExtractMode: () => extractMode,
    setExtractMode: (mode) => {
      extractMode = mode;
    },
    isExtracting: () => isExtracting
  };
}
