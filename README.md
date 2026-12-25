# Stratum

**Universal Visual Software Decomposition & Interactive Reverse Engineering Engine**

Stratum maps live **webpages**, **local HTML files**, and **Windows desktop applications** into a unified, clustered topology graph. It combines a fast $O(n)$ weighted graph engine, a 4-view HTML5 Canvas workbench, vertical component dissection with target-aware sandboxing, three-way diff reconciliation, and a native **Model Context Protocol (MCP v2)** server for AI assistants.

---

## Key Features

### 1. Universal Multi-Platform Scanning (v2.0 Schema)
- **Web & Local HTML Adapter (`src/scanner/domScanner.js`):** Uses Playwright and Acorn AST parsing to extract DOM hierarchy, computed styles, CSS tokens, event listeners, and state bindings. Escapes element IDs and class names with `CSS.escape()` (paired with a `safeQuerySelector` fallback) so numeric IDs (such as Hacker News rows) and special-character utility classes do not trigger `SyntaxError` failures. Uses `domcontentloaded` navigation, bounded probe timeouts, and `finally` browser cleanup to avoid stalled scans on live pages.
- **Windows Desktop App Adapter (`src/scanner/winAppScanner.js` + `winUiaDump.ps1`):** Uses built-in Windows UI Automation (UIA) with `CacheRequest` batching to scan live Win32, WPF, WinUI, and Electron apps into the same v2.0 `topology.json` contract.
- **Strict Schema Contract (`src/utils/validateSchema.js`):** Zero-dependency validator ensuring scan and cluster outputs adhere to the v2.0 specification (designed for future Rust drop-in compatibility).

### 2. $O(n)$ Weighted Graph & Louvain Clustering
- **5-Signal Weighting Formula:** Scores relationships across `hierarchy`, `tokenShare`, `eventBinding`, `dataBinding`, and `spatialNear` (using a 2D spatial hash grid to avoid $O(n^2)$ bottlenecks).
- **Platform-Aware Renormalization:** Rescales active signal weights to `1.0` when scanning targets that lack certain signals (such as native desktop apps without CSS classes).
- **Louvain Community Detection:** Groups thousands of UI elements into cohesive, modular components.

### 3. 4-View HTML5 Canvas Visual Workbench (`src/viewer/`)
Built on typed arrays and offscreen canvas caching for smooth exploration of large graphs:
1. **Zoomable Clusters:** Semantic level-of-detail (LOD) zoom—view spaced cluster bubbles when zoomed out, and unfold golden-angle spiral node layouts as you zoom in.
2. **Coupling Ring:** Bundled quadratic Bezier chords around a circular cluster ring to trace cross-component dependencies on hover.
3. **Adjacency Matrix:** Offscreen `ImageData` heatmap where dense diagonal blocks show internal cohesion and off-diagonal marks expose cross-cluster coupling.
4. **Spatial Wireframe:** Real-coordinate layout overlay (`bounds` + `meta.viewport`) with smallest-box hit-testing and an **Offscreen / Hidden** tray for modals and drawers.

Includes a **Target Input Gate** (`POST /api/scan`) so you can enter a live URL, Windows app, or local fixture directly from the browser before rendering the graph, with `meta.source` preservation and `Cache-Control: no-store` headers on live endpoints to prevent stale graph caches.

### 4. Vertical Split, Target-Aware Sandbox & Three-Way Reconciliation
- **Vertical Role Extractor (`src/extractor/verticalSplit.js`):** Slices any cluster into 4 editable layers—**Structure**, **Style / Properties**, **Behavior**, and **Data**—tagged with `static` or `inferred` confidence, including UIA JSON reference descriptors for desktop targets.
- **Lazy `<iframe>` Web Sandbox & Runtime Guard:** Mounts only the selected web component in an isolated sandbox on demand and destroys it on close. Includes a **Web Sandbox Runtime Guard** prelude that catches runtime errors (such as missing variables like `control is not defined`) and surfaces an amber guard badge instead of raw error dumps.
- **Desktop UIA Simulator (`src/viewer/desktopSimulator.js`):** Shared target-aware simulator for Windows desktop captures, including mixed and zero-bound (`0x0`) controls.
- **Desktop Component Blueprint Vault (`src/extractor/desktopBlueprintExporter.js`):** Exports structured desktop component blueprints with target-aware Vault and helper copying.
- **Cached Fast Extraction (`POST /api/extract`):** Supports `static-fast` scan + extract with caching (`cached: false` / `cached: true`) and clean `400` request validation when `clusterId` or `clustersData` is absent.
- **Shadow Links (Blast Radius):** Editing a component flags connected cross-cluster nodes in pulsing amber across all views.
- **Three-Way Diff & Export (`src/merge/reconcile.js`):** Runs Myers diffing (`diff`) and SHA-256 conflict checks before patching local files (with automatic backups) or exporting standalone component bundles (`component.html`, `component.css`, `component.js`, `changes.patch`, `provenance.json`).

### 5. Native MCP v2 Server (`src/mcp/server.js`)
Exposes Stratum's shared engine (`src/engine/stratumEngine.js`) over `stdio` so AI coding assistants can inspect apps and webpages using compact, structured JSON instead of raw megabytes of markup.

---

## Recent Fixes

- **Desktop UIA Simulator & Blueprint Export:** Added `src/viewer/desktopSimulator.js`, `src/extractor/desktopBlueprintExporter.js`, UIA JSON reference descriptors in `verticalSplit.js`, target-aware Vault/helper copying, and handling for mixed/zero-bound (`0x0`) controls.
- **Web Sandbox Runtime Guard:** Added a runtime guard prelude and amber guard badge to catch missing-reference errors (e.g., `control is not defined`) inside the web sandbox instead of dumping raw errors.
- **`POST /api/extract` Validation & `clusterData` Fix:** Resolved a `clusterData` `ReferenceError` so direct `source` + `rootSelector` requests without `clusterId` return a clean `400` validation response.
- **Extraction Caching & Performance:** Verified `static-fast` scan/extract caching (`cached: false` on first run, `cached: true` on subsequent lookups) alongside ongoing extraction and browser-reuse performance updates.
- **Selector Escaping, Timeouts & Live Input:** Added `CSS.escape()` / `safeQuerySelector` handling for numeric IDs and special-character classes, bounded `domcontentloaded` / action timeouts with proper browser cleanup, `meta.source` preservation, `POST /api/scan`, and `Cache-Control: no-store` headers.
- **Cross-Platform Windows Setup:** Documented native Windows installation (`npm rebuild esbuild`, Playwright Chromium without Linux `--with-deps`, and PowerShell execution policy handling) and verified cloning directly from `my-feature-branch`.

---

## Quick Start

### Prerequisites
- **Node.js** 18+ (ESM)
- **Windows 10 / 11** *(required for native Desktop App UIA scanning; Web/HTML scanning works cross-platform)*

### Installation

Clone the active `my-feature-branch` (only that branch is needed to run Stratum):

```bash
git clone --branch my-feature-branch --single-branch [https://github.com/Ryan-Blade/FasciaCrawler.git](https://github.com/Ryan-Blade/FasciaCrawler.git)
cd FasciaCrawler
npm install --no-audit --no-fund
npm rebuild esbuild
npx playwright install chromium
```

> **Linux note:** If running on Linux instead of Windows, install Chromium's shared system libraries with `npx playwright install --with-deps chromium`.
>
> **Windows PowerShell note:** If PowerShell blocks `npm` with a `PSSecurityException` (`npm.ps1 cannot be loaded`), run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, or use **Git Bash**, **Command Prompt**, or `npm.cmd` / `npx.cmd`. If you extracted a ZIP archive with a nested folder (e.g., `stratum\stratum\`), run commands from the inner folder that contains `package.json`. On low-RAM Windows PCs, run Stratum natively rather than inside Docker Desktop.

### Launch the Visual Workbench

```bash
npm start
```

Open **`http://localhost:3234/src/viewer/`** in your browser. From the landing screen, choose **Web URL**, **Windows App**, or **Local File** and click **Generate Topology Graph**.

### CLI Pipeline Commands

```bash
# Scan a target, cluster it, and validate the v2.0 schema contract
npm run pipeline

# Validate existing output/topology.json and output/clusters.json
npm run validate

# Run the MCP server directly over stdio
npm run mcp
```

---

## MCP Server Setup (AI Assistants)

Stratum's MCP server (`stratum-engine v2.0.0`) runs locally over `stdio` and provides 4 tools:

| Tool | Description |
| --- | --- |
| `stratum_list_apps` | Lists open Windows desktop applications (`pid`, `processName`, `title`) available for UIA scanning. |
| `stratum_scan_target` | Scans a `web` URL, `desktop` app (by `pid` or title), or `local` file and returns the clustered topology summary. |
| `stratum_inspect_cluster` | Returns the 4 vertical layers (`structure`, `style`, `behavior`, `data`), confidence tags, and `shadowLinks` for a cluster. |
| `stratum_blast_radius` | Returns all cross-cluster dependencies, edge types, and plain-English evidence for a cluster or node ID. |

### Antigravity IDE / Cursor / Claude Desktop

Add the following entry to your client's MCP configuration file (`mcp_config.json`, `.cursor/mcp.json`, or `claude_desktop_config.json`), replacing `<path-to-stratum>` with your local repository path:

```json
{
  "mcpServers": {
    "stratum-engine": {
      "type": "stdio",
      "command": "node",
      "args": ["<path-to-stratum>/src/mcp/server.js"],
      "cwd": "<path-to-stratum>"
    }
  }
}
```

### Claude Code (CLI)

```bash
claude mcp add stratum-engine -- node <path-to-stratum>/src/mcp/server.js
```

### ChatGPT Desktop App

Open **Settings → MCP servers → Add server**, select **STDIO**, set the command to `node`, and pass `<path-to-stratum>/src/mcp/server.js` as the argument.

---

## Project Structure

```text
stratum/
├── docs/                                # Architecture specs and notes
├── fixtures/                            # Sample HTML fixtures for regression testing
├── src/
│   ├── engine/                          # Shared stratumEngine.js orchestration layer
│   ├── extractor/                       # verticalSplit.js, desktopBlueprintExporter.js, static & behavioral extractors
│   ├── graph/                           # O(n) weighted graph builder & Louvain clustering
│   ├── mcp/                             # MCP v2 stdio server (server.js)
│   ├── merge/                           # Three-way diffing, conflict check & bundle export
│   ├── scanner/                         # Web (domScanner.js) & Windows UIA (winAppScanner.js)
│   ├── utils/                           # v2.0 JSON schema contract validator
│   ├── viewer/                          # 4-view HTML5 Canvas workbench, desktopSimulator.js & sandbox UI
│   └── server.js                        # Local HTTP API & static file server
├── package.json
└── README.md
```

---

## Roadmap

- [ ] **Rust Core (`stratum-core`):** Port `src/graph/` clustering and layout math to Rust (`napi-rs` / WASM) using the existing v2.0 JSON contract.
- [ ] **Behavioral Black-Box Probing:** Synthetic event firing and DOM/network mutation recording for heavily minified or obfuscated apps.
- [ ] **macOS & Linux Accessibility Adapters:** Extend desktop scanning beyond Windows UIA.

---

## License

MIT
