# Stratum Core Specification (v2.0 — Browser & App Agnostic)

## Scope
- **Current Milestone:** Phases 1–3 (Topology Scanner → Pure Graph/Clustering Core → Interactive Graph Viewer) with strict JSON contracts ready for native desktop/mobile adapters and a future Rust (`napi-rs` / WASM) core.
- **Stack:** Vanilla Node.js (ESM), Playwright (web adapter), Acorn + `acorn-walk`, `graphology`, `graphology-communities-louvain`, and a lightweight Cytoscape.js HTML viewer. No React, Three.js, or sandboxes yet.
- **Purity Rule:** `src/graph/` must NEVER import Playwright, DOM APIs, or read `platformRaw`. It consumes `output/topology.json` and emits `output/clusters.json` using only universal fields.

---

## Strict Rust / Serde Type Rules
Every output JSON file must satisfy these constraints so future Rust deserializers never break:
1. All numeric fields (`bounds.*`, `weight`, `clusterId`, `viewport.*`) must be finite numbers (never `NaN`, `Infinity`, or `undefined`; use `0` for hidden/missing geometry).
2. All arrays (`childrenIds`, `tokens`, `events`, `stateKeys`, `evidence`) must default to `[]`.
3. Nullable fields (`parentId`) must be `string | null` (never `undefined`).
4. Never use `parent` as a node key—always use `parentId` (prevents Cytoscape.js compound-box glitches and maps cleanly to Rust `Option<String>`).

---

## Universal Topology Schema (`output/topology.json`)

### `meta`
- `schemaVersion`: `"2.0"`
- `targetKind`: `"web" | "desktop" | "mobile"`
- `source`: string (file path, URL, or app identifier)
- `viewport`: `{ "w": number, "h": number }` (both `> 0`)
- `extractedAt`: ISO-8601 timestamp string

### `nodes[]`
- `id`: non-empty string (unique)
- `role`: normalized string (`"button" | "link" | "input" | "heading" | "image" | "list" | "listItem" | "dialog" | "nav" | "footer" | "text" | "container"`)
- `label`: short readable display label (e.g., `#checkout-btn`, `a.nav-link`)
- `path`: structural hierarchy path (CSS/DOM path on web; widget tree path on desktop/mobile)
- `text`: trimmed direct text content (string, default `""`)
- `parentId`: `string | null`
- `childrenIds`: `string[]`
- `bounds`: `{ "x": number, "y": number, "w": number, "h": number }`
- `isVisible`: boolean
- `signals`:
  - `tokens`: `string[]` (CSS class names on web; style/control tokens on apps)
  - `events`: `Array<{ "type": string, "confidence": "static" | "behavioral" | "inferred" }>`
  - `stateKeys`: `string[]` (shared state identifiers read/written by this node)
- `platformRaw`: freeform object for platform-specific data (e.g., `tag`, `attributes`, `computedStyle` on web; `uiaControlType`, `automationId` on desktop). Ignored by `src/graph/`.

### `edges[]`
- `id`: non-empty string (unique)
- `source`: valid node `id`
- `target`: valid node `id`
- `type`: `"hierarchy" | "tokenShare" | "eventBinding" | "dataBinding" | "spatialNear"`
- `weight`: finite number in `[0, 1]`
- `confidence`: `"static" | "behavioral" | "inferred"`
- `evidence`: `string[]` (plain-English reasons the edge exists)

---

## Clustered Output Schema (`output/clusters.json`)
Extends `topology.json` with:
- `meta.effectiveWeights`: `{ w1, w2, w3, w4, w5 }` actually applied after renormalization
- `meta.modularity`: finite number from `louvain.detailed`
- `meta.prunedPercent`: finite number
- `nodes[].clusterId`: finite integer (`-1` only for excluded root super-hub if retained)
- `clusters[]`: `Array<{ "id": number, "name": string, "color": string, "nodeCount": number }>`

---

## Edge-Weighting Formula & Renormalization
```text
weight(A, B) = w1 * hierarchyProximity(A, B)
             + w2 * tokenOverlap(A, B)
             + w3 * eventReference(A, B)
             + w4 * dataBinding(A, B)
             + w5 * spatialProximity(A, B)