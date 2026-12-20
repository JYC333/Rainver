# Module: Graph View

## Status
**IMPLEMENTED** - shared graph projection contract, backend projection routes,
frontend rendering core, built-in Graph page, and Project graph lens support are
in place.

## Purpose
Graph View is the shared read-only relationship visualization surface for
Rainver. It gives core modules and domain surfaces one durable graph contract and
one renderer-backed interaction layer without making the renderer or a specific
domain model part of the public API.

The graph engine is an implementation detail. Current rendering uses G6 inside
`apps/web/src/components/graph/`, but producers and consumers only exchange
`GraphProjection` from `packages/protocol/src/graphProjection.ts`.

## Contract Ownership

`GraphProjection` is the frontend/backend graph wire contract. It owns the
portable shape:

- `nodes[]`: stable ids, kind, label/subtitle, optional style hints, optional
  coordinates, cluster id, degree, collapsed state, and metadata.
- `edges[]`: stable ids, source/target ids, kind, optional label/weight/style
  hints, hidden flag, and metadata.
- `view`: projection mode, root/depth/limit context, generation timestamp,
  truncation flag, and total visible node count when known.
- `layout`: producer layout preference only; the renderer may downgrade for
  scale.

Producers own all graph semantics before the DTO exists: domain SQL, permission
trimming, aggregation, relation naming, business labels, clustering decisions,
and node/edge metadata. The Graph View core renders the projection and provides
generic interactions; it must not infer domain meaning from ids, kinds, or
metadata.

## Backend Projection Layer

Core graph reads live in `server/src/modules/graph/`.

| Route | Role |
|---|---|
| `GET /api/v1/graph/projection` | Space-scoped projection over visible `space_objects` and active `object_relations`. Modes: `global`, `local`, `cluster`, `search`. Optional `project_id` restricts object visibility to objects whose `primary_project_id` is that Project or that are active object-backed `project_corpus_items` for it. Optional `lens_id` applies a server-known graph lens such as `academic_citation_v1`. |
| `GET /api/v1/graph/view-state?scope_key=` | Per-user, per-space persisted view state lookup. |
| `PUT /api/v1/graph/view-state` | Per-user, per-space persisted view state upsert. |

The projection builder applies the shared object visibility predicate and
returns only nodes and edges the caller can see. A missing or inaccessible
`root_id` is reported as not found, not as a cross-space leak. Edge metadata
carries confidence and `updatedAt` only; `evidence_summary` stays on the
knowledge-relation APIs, which already gate the objects, rather than riding
along on the graph projection. The server's
`global` mode is intentionally aggregated: it returns cluster nodes plus capped
hub/recent objects rather than an unbounded raw graph. Its total comes from the
visible per-kind counts. Local and search degrees count visible edges incident
to the selected nodes.

The Inquiry graph producer (`inquiry/graphService.ts` `getInquiryGraph`) applies
the same `space_object` content predicate to Thread nodes, the visible-node
count, and working edges. Project membership alone is not enough to read a
private Thread's statement as a node label.

When `project_id` is supplied, the route first validates the project in the
current Space, then every visible-object query adds a Project filter: the
object's `primary_project_id` is that Project, or it is an active
`project_corpus_items` object (an Inquiry Thread declares its Project without
being corpus material). Edges are still read from `object_relations`, but only
between nodes that pass the same Project filter. `lens_id=academic_citation_v1` narrows the same projection to the
academic citation/authorship relation set over source/person/organization
objects. This is the generic Project graph lens used by presets such as
`academic_research`; it does not create Profile-specific graph storage.

`debug` graph mode is frontend-only and is rejected by the backend.

## Frontend Core

The shared React API is exported from `apps/web/src/components/graph/`.

Core exports include:

- `GraphView`
- `GraphToolbar`
- `GraphDetailPanel`
- `GraphSearchBox`
- `GraphLegend`
- `normalizeGraphViewState`, `persistentGraphViewState`, and
  `useGraphViewState`
- `GraphViewProps`, `GraphViewState`, and theme/renderer types

`GraphView` accepts a `GraphProjection | null` plus optional controlled
`GraphViewState`, renderer/theme overrides, loading/error state, and generic
node callbacks. It handles search/focus, layout switching, canvas/webgl
selection, node hover/selection highlighting, pinned nodes, semantic zoom label
visibility, viewport overlay controls, keyboard zoom/pan navigation, dynamic
force dragging, connected-component separation, legend filtering, and
details-panel rendering.

## Renderer Boundary

The module registry and Project Inquiry's **Relations** tab load GraphView on
demand. GraphView starts creating the renderer only when its canvas container
exists and the projection has at least one node. The renderer adapter then
dynamically imports `core/graphEngine.ts`. On an initial render with no
projection or a zero-node projection, GraphView renders its controls without
starting the renderer. Loading and error overlays render independently. The
empty overlay requires a zero-node projection with neither loading nor an
error. Returning to a zero-node projection destroys any mounted renderer
instance. The engine module may already have been loaded.
A nonempty graph registers G6's circle and rectangle nodes, line edges, light
base theme, configured behaviors, layouts and required transforms. The WebGL
backend loads when selected. Product modules access these through GraphView.

The production build tree-shakes G6's pure ESM re-export module and the
unused HTML image-export helper from AntV G. When upgrading G6, check the
registered defaults and run the production browser test below. Graph assets
are outside the PWA shell precache. After their first online use they share
the bounded `hashed-static-v1` runtime cache with other hashed feature assets.

No domain module, API client, or server file may import G6 or pass G6-specific
option objects as part of its public contract. Renderer replacement is therefore
scoped to `apps/web/src/components/graph/` internals:

- keep `GraphProjection` unchanged unless product-level graph semantics change;
- keep producers emitting domain-neutral projection DTOs;
- keep domain surfaces accepting `GraphProjection` and generic callbacks;
- replace only the renderer handle, mapper, interaction binding, and layout
  adapter behind `GraphView`.

## No Business Logic In Renderer Config

Business logic must not be embedded in G6 configuration or renderer-specific
style callbacks. The renderer config may describe generic graph states such as
selected, active, focused, faded, and pinned. Domain-specific behavior belongs
elsewhere:

| Concern | Owner |
|---|---|
| Which objects and relations exist | Domain producer or core graph projection builder |
| Visibility and access trimming | Backend producer before `GraphProjection` is returned |
| Domain labels, relation kinds, metadata, clustering | Projection producer |
| Kind and edge styling | `graphTheme.ts` plus optional theme overrides |
| Layout tier and downgrade policy | `graphLayouts.ts` |
| Semantic label visibility | `semanticZoom.ts` |
| Renderer event translation | `graphInteractions.ts` |

The test boundary is strict: no `@antv/g6` or `@antv/g-webgl` imports outside
the graph component internals.

## Built-In Graph Page

The built-in Graph module is registered at `/graph` and implemented in
`apps/web/src/modules/graph/GraphPage.tsx`. It owns the product-facing controls
around the shared view:

- calls `graphApi.projection` for `global`, `local`, `cluster`, and `search`;
- validates user-entered query requirements before requesting a projection;
- expands a double-clicked object node with a one-hop Local projection or a
  double-clicked cluster node with a Cluster projection, then merges the result
  into the current projection within the client node budget;
- persists view state under `scope_key='core:graph'` for the space graph,
  `scope_key='core:graph:<lens_id>'` for lens-scoped space graphs,
  `scope_key='project:graph:<project_id>'` for Project corpus graphs, and
  `scope_key='project:graph:<project_id>:<lens_id>'` for Project lens graphs;
- guards async responses against active-space changes;
- exposes dev-only `?debug=synthetic:n` projection generation.

The Graph page is read-only. A relation write goes through the proposal-gated
object-relation flow. Do not write a relation from the graph surface.

## Domain Consumption

Domain surfaces consume Graph View by requesting a `GraphProjection` from the
core graph API or by linking into the built-in `/graph` page with the relevant
query parameters. Extraction profiles use this path for focused graph lenses such as
`/graph?project_id=...&lens_id=academic_citation_v1`.

Domain modules may choose node/edge kinds and theme hints through the projection
contract. They must not import renderer packages directly and must not create
domain-specific graph renderer forks.

Project Notes lazily mounts the shared GraphView in compact mode from the editor's
**Relations** panel. Compact mode uses a concentric layout with viewport
controls and delegates destination navigation to its caller. The
[Notes guide](knowledge-base.md#block-references) documents the authorization
and navigation contract for the one-hop Note projection. The
[personal workbench](knowledge-base.md#personal-references-and-graph) uses
the same GraphView with a separate session-scoped producer. Its global and
local views never add edges to a Space graph.

## Scale Policy

The renderer layout policy is centralized in
`apps/web/src/components/graph/core/graphLayouts.ts`.

| Threshold | Behavior |
|---|---|
| `<= 1500` nodes | In-thread force layout. |
| `1501..3000` nodes | Worker-backed force layout when the selected layout supports it. |
| `> 3000` nodes | Degraded grid layout with a warning. |
| `> 5000` nodes | Client node budget exceeded; producer-side capping or aggregation is required. |
| `> 15000` edges | Warning that the projection exceeds the client edge budget; producers should cap or aggregate edges. |

The backend core graph route caps normal API projections at `limit <= 2000` and
uses an edge cap of `limit * 3`. The frontend Graph page applies the same
5000-node client budget when merging expansion results. Dev synthetic
projections can exceed normal API caps only in `import.meta.env.DEV`.

Scale policy belongs in code, not in temporary reports. Benchmark reports under
`.agent/reports/` are investigation artifacts only and are not source of truth.

Small in-thread force layouts use G6's `d3-force` layout with layout animation
and `drag-element-force` so dragging a node reheats the simulation and moves
neighboring nodes in real time. Larger worker/degraded tiers keep cheaper
non-interactive layouts to protect responsiveness.

Pinned node moves are applied incrementally through the renderer handle. A
manual drag must not trigger `setData()` plus a full layout rerun. Layout modes
such as circular, radial, concentric, and preset are seed arrangements only; the
graph still runs force as the final layout stage so nodes can continue to move
and respond to drag interactions.

## Testing

Use the smallest layer that proves the change:

- protocol schema changes: protocol tests around `GraphProjectionSchema`;
- mapper, theme, semantic zoom, view-state, and layout policy: pure web unit
  tests;
- `GraphView`: component tests with a mocked G6 renderer in jsdom;
- renderer import boundary: grep-style web test that only graph internals import
  G6 packages;
- bundle boundary: source-level web test that Inquiry uses a dynamic graph
  import;
- production Canvas, layout changes and WebGL: build the web app and run
  `node --test src/__tests__/graph-renderer.browser.mjs` from `apps/web`;
- backend projection and view state: real-DB server tests, because visibility,
  CTE traversal, aggregation, truncation, and upsert behavior depend on SQL;
- domain graph producers: route tests that parse responses with
  `GraphProjectionSchema`.

## Related Files

- `packages/protocol/src/graphProjection.ts`
- `server/src/modules/graph/`
- `apps/web/src/components/graph/`
- `apps/web/src/modules/graph/GraphPage.tsx`
- `apps/web/src/api/client.ts` (`graphApi`)

## Core navigation command

`graph.view_state.save` retains PUT `/graph/view-state` as a keyed human-only
adapter. Its strict DTO accepts only `scope_key` and `state_json`; Space and
person come from the session. `GraphViewStateRepository.upsert` joins the core
transaction with mandatory policy audit and receipt. Replay checks the current
active account and membership and returns the original receipt without
rewriting later navigation state. Scope strings are private navigation metadata
and confer no Project or content read authority. The typed client unwraps the
state; GET remains an owner-private lookup.
