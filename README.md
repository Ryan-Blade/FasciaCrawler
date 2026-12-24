# Stratum

Stratum is a modular visual reverse-engineering and web feature extraction framework. It scans live webpages or local HTML fixtures, maps DOM and JavaScript relationships into a topology graph, clusters functional UI components using Louvain community detection, and extracts interactive widgets into self-contained, Shadow DOM–isolated Web Components (`<stratum-*>`) that run cleanly on unrelated host websites.

```text
Webpage / Fixture
       │
       ▼
[1. DOM & Script Scanner]   Playwright (headless Chromium) + Acorn AST ──► output/topology.json
       │
       ▼
[2. 5-Signal Clustering]    Graphology + Louvain community detection   ──► output/clusters.json
       │
       ▼
[3. Interactive Viewer]     Cytoscape.js tabs, live URL scan, sandbox  ──► http://localhost:3234/src/viewer/
       │
       ▼
[4. Dual-Mode Extraction]   Static (CDP CSS + AST JS) OR Behavioral (MutationObserver probe + replay)
       │
       ▼
[5. Portable Vault Bundle]  esbuild Web Component (<stratum-slug>)     ──► vault/<slug>/dist/widget.bundle.js
```

---

## Implemented Features

### 1. DOM & Script Topology Scanner (`src/scanner/domScanner.js`)
* Scans local HTML files (`fixtures/*.html`) or live `http(s)://` websites in headless Chromium via Playwright.
* Extracts visible and hidden interactive DOM nodes, inline/same-origin scripts, event bindings, and shared state references.
* Uses `CSS.escape()` and defensive selector sanitization to handle real-world DOM quirks such as numeric IDs and utility CSS classes.
* Aborts heavy non-essential resource types during scans to reduce load stalls and writes the raw graph to `output/topology.json`.

### 2. Multi-Signal Graph Clustering (`src/graph/cluster.js`)
* Builds a weighted feature graph across five signals:
  * **DOM Proximity (`domParent`)**
  * **Class Overlap (`classShare`)**
  * **Event Bindings (`eventBinding`)**
  * **Shared Data/State Bindings (`dataBinding`)**
  * **Visual Proximity (`visualNear`)**
* Applies pair pre-filtering and weak-edge capping to keep dense pages fast and readable.
* Runs Louvain community detection via Graphology to group functionally connected UI controls (e.g., grouping trigger buttons with hidden drawers/modals) and saves results to `output/clusters.json`.

### 3. Live Topology Viewer & Local API (`src/server.js`, `src/viewer/index.html`)
* **Target Input Gate:** Enter any `http(s)://
