# Context & Retrieval Layer

Status: implemented. This is a current-state architecture doc.

Rainver's knowledge retrieval is a deterministic recall **substrate** plus a
**context layer** layered on top: hybrid recall,
multi-hop graph recall, intent-aware ranking, a synthesized + cited Context Brief
with gap analysis, read-only maintenance scans, explicit artifact-backed context
attachments, egress governance, Context Ops read models, and a governed agent tool
surface. These are rainver-native mechanics, and the Rainver DB stays
authoritative.

Per-module current-state lives in `.agent/modules/knowledge-base.md` and
`.agent/modules/memory.md`; the code is the source of truth.

## Capability status

| Capability | State |
|---|---|
| Projection tables + engine ⊀ domain-adapter boundary | solid |
| Recall: exact/alias/lexical/graph/relational/vector, max-pool, RRF, evidence, create-safety | solid |
| Access revalidation / memory gating / project-summary gating | strongest area |
| Eval harness (recall@k + MRR/nDCG/NamedThing/relational/staleness/per-mode/leak-fuzz) | solid eval/report substrate; aggregate-only eval reports can persist as owner-private `retrieval_eval_report` artifacts; manual brief diagnostics can generate aggregate eval reports from saved owner-private Context Brief gap metadata; Artifacts UI can trigger/render diagnostics and record evidence-backed `retrieval_calibration_decision` artifacts for per-mechanic adopt/defer/reject decisions; the `retrieval.space.settings` scoped setting's `ranking_config` can ship gated mechanics only when the referenced `space_shared` calibration artifact passes the configured aggregate eval/evidence gate |
| Vector + ANN (halfvec HNSW at default dim) + intent ranking | solid; access-neutral ranking calibrated with floor-ratio gating + deterministic post-RRF cosine blend + runtime-gated visible-edge backlink / candidate-owned salience / richer dedup / autocut mechanics + aggregate boost-attribution/score-bucket/drop telemetry. There is no true BM25 and no non-default-dimension ANN |
| Reranker + query rewriter (gated, skippable, audited) | solid; rerank payload bounded by a token (char-proxy) budget |
| Context Brief: synthesis + citations + two-tier gap analysis | solid; selected Knowledge, Memory, Project, and Sources briefs can persist as owner-private `retrieval_brief` artifacts through separate routes; gap findings are advisory artifact metadata, not a proposal channel |
| Ask Space (unified entry point) | core product slice; keyed `POST /api/v1/ask-space/think` (`modules/askSpace`) queues the existing one-attempt content-retrieval Job and returns 202; `GET /api/v1/ask-space/requests/:jobId` releases the typed whole result under one current multi-domain/trajectory/Artifact closure. The worker runs the per-domain Context Brief pipeline across Knowledge (default) + opt-in Memory/Project/Sources/Inquiry through `RetrievalSearchService`, reusing each domain's own read gate and Memory access logging; returns per-domain cited answers, optional opt-in cross-domain `combined_answer`, aggregate gap summary, domain-tagged provenance, and proposal-first follow-up descriptors (Claim Candidate Packet / maintenance scan, surfaced only with Context Ops scan authority); combined synthesis reuses `ProviderSynthesizer` and the same external-egress/source-policy gate over the union of included sources, and Memory is excluded from the combined prompt unless `combine_include_memory` is explicitly set; optionally persists per-domain `retrieval_brief` artifacts plus an owner-private `ask_space_session` artifact; creates no Memory proposals and performs no canonical writes; web `Ask Space` page + `ask_space_session` renderer |
| Personal aggregated retrieval | `POST /api/v1/me/retrieval/search` fans the explicit retrieval object-type list across every active member Space, running and live-revalidating each Space independently. Results persist only as source-Space pointers; `/me/retrieval/pointers/resolve` re-authorizes. Single-source summaries land owner-private in their source Space. Multi-Space conclusions require disclosure followed by explicit Personal-Space storage, full pointer lineage, and pointer-only per-source egress records. All five POSTs are strict keyed core commands. Search and fresh resolve retain current summary-only reads; old content receipts and stored Artifact/Reader bodies recheck their canonical source closure. |
| Claim Candidate Packet | solid backend/product slice; `POST /api/v1/knowledge/claims/candidate-packets` plus the web API client and artifact renderer is the explicit bridge from selected retrieval brief / retrieval maintenance / diagnostics / Memory maintenance artifacts into `claim_candidate_packet` artifacts and proposals; brief uncited-claim candidates include deterministic holder/perspective, validity/observation, and governed source-ref hints when available; accepting the packet creates valid child pending claim/claim-relation/object-relation proposals only and records skipped invalid children; `space_ops` packets default to `space_shared` source artifacts and require explicit `promote_private_sources_to_space_ops` opt-in plus `private_source_promotion_confirmed = true` to include the caller's private source artifacts |
| Maintenance scan (duplicate/orphan/thin/stale/relation, read-only) | solid; manual route plus Context Review Cycle route/Automation target produces report artifacts and optional packet proposals |
| Egress governance (per-space external-egress switch) | solid; backend + Space Settings UI implemented; external/local/internal destination vocabulary implemented; DB-backed chat candidates use the conservative external-provider egress gate because the collector does not receive the final provider destination |
| Source / connector consent | implemented across the retrieval read plane; source connections normalize versioned consent/policy JSON and enforce connected retention/proposal-target checks; the reader/agent/admin read gate + source-egress gate are consumed by search, Context Brief, graph/relational traversal, managed-run tools, rerank/synthesis/embedding egress, maintenance scans, relation discovery, Context Ops drill-down, claim evidence rendering, non-creator artifact attachment, and DB-backed chat candidates with explicit source ids; the connector→projection linkage is covered by a real-DB test. There are no chat-turn artifact attachments or Evidence Packs |
| Agent retrieval tool surface (viewer-scoped, audited) | implemented through the shared Agent Tool Gateway for ACP Agent Runs: Knowledge `retrieval.search` / `retrieval.brief` plus explicitly enabled Memory, Project public-summary, and Sources domain tools; `off` / `manual_tool_only` modes; UI exposes the domain-tool opt-in |
| Runtime Context acquisition | retrieval results remain access-safe candidates; managed/CLI invocations acquire them only through Runtime Context typed acquisition, deterministic planning, live Delivery authorization, and safe Invocation Snapshot audit. There is no manual artifact-attachment bypass or `/context/build` surface |
| Context Ops read model + Context Health page | operator console; `GET /api/v1/context-ops/summary` and the web `Context Health` page aggregate whole-space index/embedding/source health plus the current operator's private maintenance, diagnostics, explain, brief, feedback, and Memory provenance loop; `GET /api/v1/context-ops/drilldown` turns the index-freshness, embedding-backlog, source-warning, maintenance-report, diagnostics-report, explain-report, and recent-brief aggregates into bounded, access-safe detail lists/summaries (object lists pass the same adapter read gate **and** source read policy as search; source-warning details are owner-scoped unless owner/admin; artifact sections reuse owner-scoped/`space_ops`-gated summary queries); the page also exposes maintenance-scan, diagnostics-report, targeted explain, explain preset/comparison, Context Review Cycle scan triggers, and artifact-level or batched Claim Candidate Packet actions for supported recent briefs/reports (with optional packet creation and a Memory maintenance toggle) gated by `context_ops_scan_mode`; `POST /api/v1/context-ops/review-cycle/run` and Automation target `context_ops_review_cycle` run the broader read-only/proposal-first cycle and return `degraded`/`warnings` when optional packet stages fail after reports are saved; the `retrieval.space.settings` scoped setting's `context_ops_review_mode` can additionally expose shared `space_ops` reports/packets to owners/admins or all members without weakening private packet creator-only review |
| Context observation reports | implemented lightweight Context Ops entry; `POST /api/v1/context-ops/context-observations/scan` summarizes the current Context Ops window into red/yellow/green observations, daily observation text, periodic distillation suggestions via `suggested_target`, and source refs; it can persist a private `context_observation_report` artifact with `canonical_format = context_observation_report.v1`; response and artifact payload always include `canonical_write_performed = false` and do not write Memory, Knowledge, Capability, or Assistant preference rows |
| Object Schema Registry / object schema | implemented core runtime slices; fixed `object_type` plus governed per-space `object_profile`, active-profile retrieval filters/metadata, Space Settings registry UI, field-schema proposal validation, relation hints, object-schema export/import, and deterministic Context Ops schema suggestions |

## Invariants (load-bearing — do not relax)

1. **Rainver DB is authoritative.** Retrieval tables are derived projections,
   rebuildable from canonical Knowledge/Memory/Project/Sources tables. No external retrieval runtime,
   dependency, or system of record.
2. **Single live read gate.** `revalidate` runs on every candidate *before* any
   reranker, synthesizer, or other LLM stage sees its content. LLM stages only
   ever score/read the already-visible set. A `summary` effective access level
   returns stored summary text only, never the body.
3. **Access-safe signals.** Ranking, graph, salience, and gap signals are computed
   only from data the viewer can read, or from access-neutral metadata. A signal
   derived from objects the viewer cannot read (e.g. backlink counts over private
   rows) leaks their existence and is forbidden.
4. **Every hop revalidates.** Multi-hop / typed-edge / relational recall
   revalidates each surfaced object and respects `project_members` and the
   `restricted` owner-only tier. Graph expansion starts only from visible seeds.
5. **Cross-space stays fail-closed.** Nothing widens the current-space-only scope.
6. **Canonical writes stay proposal-gated.** Derived index writes may be
   automatic; accepted `ObjectRelation` and Memory create/update/archive
   stay on the proposal/approval flow. Maintenance emits *batched review
   candidates*, never one proposal per finding, never silent canonical writes.
7. **Provider calls use the ADR 0008 channel.** Embeddings, rerank, rewrite, and
   synthesis route through `provider_task_policies` + the credential channel, and
   record pointer-only `policy_decision_records` audit (task, model, counts,
   surface — never content).
8. **Vendor files / CLIs are adapters, not source of truth.** The agent-facing
   retrieval tool surface is rainver-controlled; external tools never become
   the context system of record.

## Context Observation Reports

`POST /api/v1/context-ops/context-observations/scan` is the lightweight Context
Configuration entry into Context Ops. It and `/context-ops/review-cycle/run` use strict keyed human-only core commands; report/packet writes, mandatory audit and replay receipt share the transaction, and replay rechecks current scan/review scope and dependencies. It reuses the access-safe Context Ops summary,
then produces a `context_observation_report.v1` shape:

- red/yellow/green observation items
- aggregate counts
- source refs to summary sections or recent context-brief artifacts
- `suggested_target` hints (`memory`, `knowledge`, `capability`,
  `assistant_preference`, or `review_only`)
- `access_safety` with `aggregate_or_review_refs_only = true`,
  `raw_private_content_included = false`, and
  `canonical_write_performed = false`

When `persist_report=true`, the scan writes one private
`context_observation_report` artifact. It never writes active Memory,
Knowledge, Capability, Assistant preference, or Proposal rows. Promotion from
an observation to Memory, Knowledge, Capability, or Preference goes through
the existing proposal/review packet boundaries.

## Engine & domain adapters

A generic engine (`server/src/modules/retrieval/`) owns the derived projection
tables (`retrieval_objects` / `_aliases` / `_chunks` / `_edges`) and all
domain-agnostic mechanics (arms, fusion, ranking, evidence, create-safety,
embeddings, rerank/rewrite/synthesis seams, maintenance). Per-domain adapters own
canonical loading, edge projection, and the single `revalidate` read gate:
Knowledge (`knowledge_item` / `note` / `source` / `claim`), Memory
(`memory_entry`), Projects (`project_public_summary`), Sources
(`source_item` / `extracted_evidence`), and Inquiry (`inquiry_thread`, behind
both the Project and Thread root read gates). Inquiry revalidation uses the
root's effective access level: summary readers receive its stored summary,
never Question/Hypothesis state, while the title remains discoverable. That
summary is a search snippet only: a persisted derived body (Brief, Ask Space
session) that cites a Thread needs the Thread root's current decision `full`.
Sources projections index titles,
excerpts, source metadata, preset metadata, and evidence excerpts; raw snapshots
and full extracted reader text are not indexed by default. The boundary is
strict — domains depend on the engine, never the reverse (`BOUNDARIES.md`
B33/B34). Projections carry
`source_updated_at` (the canonical object's last-edit time, distinct from the
projection's own reindex time) so freshness signals are real.

The projection is kept in place. `retrieval/projectionRows.ts` is the one
writer, for a single object and for a whole-Space rebuild alike: it locks the
objects' index rows first and reads the canonical objects after, so of two
concurrent writes the last to finish has read the newest text; then it writes
only what differs, one statement per table however many chunks there are.
Several objects that one change touches are locked together
(`reindexTogether`), in one order whoever asks. A rebuild writes beside them, a
batch at a time (below).
A chunk row never changes its text. Other text is another row, so a vector
always belongs to the text beside it, a chunk whose text stays keeps its vector
(also at another place, and across a rebuild), and a vector computed for text
that was replaced meanwhile finds no row to land on. Chunks are cut every 2,200
characters of the object's title and text: an edit that changes the length
gives every chunk after it other text. A changed visibility, owner, folder or
Source set updates the object row and leaves the vectors, since every search
still revalidates each hit against the canonical object. Only a changed
embedding chain or dimension discards all of a Space's vectors.

Adapters are registered into their registries when a module loads
(`new RetrievalRegistry()` followed by `register(adapter)` at the top of
`runtimeContext/productionAcquisition.ts`, `runtimeContext/gateway.ts` and
`crossSpaceRetrieval/service.ts`). A value used at module load must already be
evaluated, which an import cycle does not guarantee, so each
`<domain>/retrievalAdapter.ts` stays outside the server's import cycle: its
runtime imports name their own leaf files (`retrieval/registry.js`,
`retrieval/sourcePolicy.js`, the `access/` SQL helpers), never the
`retrieval/index.js` barrel, which belongs to the cycle. For the same reason
the Space role ladder is defined in `access/roles.ts` and the policy core
imports it from there, not the other way round.

### Rebuilding a Space's index

`POST /knowledge|memory|sources/retrieval/reindex` (Space owner/admin) answers
`202` with `{id, space_id, job_id, status: "pending"}`. The rebuild is a
background Job, one Job type per domain (`retrieval/reindexJob.ts`):

- One rebuild of an index runs at a time, in the order asked for. A request
  reuses the person's own rebuild that has not started; one that has started may
  be past what the request is about, so another waits behind it. The domains
  never wait for each other.
- The Job checks that whoever asked is still an owner or admin when it starts
  and again before it queues the embedding backfill, which spends as theirs.
- Its result is `{reindexed: {<object type>: count}, embedding_backfill_job_id}`,
  read by the requester at `GET /jobs/:job_id`.

`retrieval/spaceRebuild.ts` does the work in batches of 50 objects, each a
transaction of its own. No lock covers the Space's index: a save waits at most
for the batch that holds its object.

1. Every object that is to be indexed or is in the index is locked, read and
   written, or taken out when it is not to be indexed. It is judged under its
   lock, so one that was archived, restored or created meanwhile ends as it is.
2. Then every indexed object's edges are written, when each name a link may use
   is there. The links were kept from the first stage (up to 32 million
   characters, never the texts). An object that changed since, was created
   meanwhile or whose links were not kept is read again.

- **Giving way.** A batch waits 100 ms for a lock, less than PostgreSQL's
  deadlock check, then rolls back and tries again after a pause. So a writer that
  holds one object and wants another never deadlocks with a rebuild. After eight
  tries (about 5 seconds) the attempt fails: the Job says it is not finished,
  waits 30 seconds times the attempt, and goes on where it stopped. It has eight
  attempts, those of a worker that died included, and then fails. A new request
  starts from the beginning.
- **Progress** is kept in the Job's payload after each batch, only for the claim
  that made it (`PgJobQueueRepository.recordProgress`). A worker that lost the
  Job stops there.
- What `listObjectIds` leaves out is not rebuilt, so it lists whatever
  `loadCanonical` may load.

Source post-processing can use retrieval context as optional judging
background before LLM screening. Project, Knowledge, Memory, and Sources context
domains are explicit rule options; Project context requires a `project_id`.
The separate candidate prefilter ranks only the current input batch before
prompt assembly, so older global matches cannot crowd out newly materialized
items. This does not change retrieval's source of truth and does not embed raw
snapshots/full reader text. Optional deep-analysis follow-up remains an Sources
orchestration step: extract full text for selected candidates, then run a
second-stage post-processing pass over those candidate items only.

## Recall

- **Arms.** exact / alias / slug / URL; lexical (`ts_rank_cd` with a BM25-style
  length-normalization flag); **multi-hop typed-edge graph** (bounded BFS to
  `GRAPH_MAX_HOPS`, seeded from every *visible* direct match — exact + lexical +
  vector — revalidating every hop, with hop-decayed confidence; a non-visible
  intermediate node blocks the path); a small **relational intent** arm for
  "related/connected/sources/projects for X" query shapes (deterministic parser,
  visible seed resolution, typed-edge traversal, target filtering, and a
  direct-target fallback for single-type registries such as Project public
  summaries; aggregate-only trace); and a **vector** arm over pgvector.
- **Sparse visibility.** Arm SQL carries no read rule (the single live gate
  decides), so a window can be filled by rows the viewer cannot read. The exact,
  lexical and vector arms therefore count, with the search's own revalidation
  and its shared cache, how many of their first window's candidates the viewer
  can read; when that is fewer than `maxResults` and the SQL has more rows,
  they read further, bounded by `SCOPED_FETCH_MAX_PAGES`, until it is not. The
  exact and lexical arms read OFFSET pages over an order ending in the object
  id. The vector arm's SQL can only order by distance (the order HNSW serves),
  so equal distances have no stable order between statements and OFFSET pages
  were seen to repeat and skip rows; it reads larger windows from the nearest
  chunk instead (`limit`, 2×, … 4× chunks), merges objects at their best chunk
  and ranks by (distance, id). Larger windows avoid stepping across OFFSET boundaries. The returned
  candidate set can still vary when equal distances straddle the LIMIT or when
  PostgreSQL changes plans. A scoped search reads the vector arm the same way. A
  window that already holds enough readable rows is used unchanged, as are its
  ranks. Every row still passes the gate below, so this can only add readable
  candidates. Past the bound (more than about four windows of unreadable
  nearer or stronger matches) recall still degrades, and HNSW may not reach
  every element of a degenerate graph; graph and relational arms are unchanged.
- **Per-arm max-pool → RRF.** Each arm collapses to one best entry per object
  *before* fusion (so chunk count can't inflate an object), then arms are fused
  with cross-arm RRF (multi-arm agreement still rewarded). The SQL arms pick the
  best hit per object before the fetch window so one chunk-heavy object can't
  exhaust the candidate pool; the vector arm keeps its ANN window then dedupes.
- **Access-neutral ranking signals** apply after fusion and after live
  revalidation/source-policy filtering has produced the visible candidate set:
  source-tier, relation-type weighting for graph/relational candidates,
  name/title-phrase match, recency (half-life decay over the candidate's own
  canonical `source_updated_at`), and a small deterministic post-RRF **cosine
  blend** that nudges a candidate by its OWN best-chunk query/chunk similarity
  (carried separately from evidence so fusion can't drop it). Metadata boosts
  are floor-gated two ways: an absolute fused-score floor AND a **floor-ratio**
  gate (the candidate must reach a fraction of the visible set's top fused
  score, so the floor adapts to result-set scale). Both gates read only
  candidate-owned scores or the revalidated/source-policy-allowed visible-set
  top score — never a hidden object — so a weak candidate cannot win on metadata
  alone. Each signal reads only the candidate's own metadata/evidence (invariant
  3); relation weights are explained through matched-field tags such as
  `relation_weight:supports`, and the aggregate-safe `trace.boost_attribution` /
  `trace.score_buckets` record how often each axis fired and the visible-set
  score distribution (counts only, no ids/titles).
- **Deterministic intent** (`retrieval/intent.ts`) classifies the query string
  into entity / temporal / event / general and selects ranking knobs only — it
  never changes which rows are eligible. The separate relational parser
  (`retrieval/relationalIntent.ts`) only turns high-confidence relation-shaped
  queries into an additional bounded arm. That arm is part of the lexical tier:
  `mode: "exact"` stays exact alias/identity matching only, and unsupported
  relation wording falls back to ordinary recall.
- **ANN.** Baseline is exact pgvector scan; at the default embedding dimension
  (2560) `db/schema/retrieval.ts` (generated into `0000_baseline`) defines `ix_retrieval_chunks_embedding_hnsw_2560`, a partial HNSW
  index over `embedding::halfvec(2560)`, and the vector arm emits a matching
  constant-dimension halfvec query for dims in `ANN_HALFVEC_DIMENSIONS` (kept in
  sync with the migration); other dims keep the exact scan. Each ANN window runs
  pgvector's `hnsw.iterative_scan = strict_order` (pgvector ≥ 0.8, the images'
  `pgvector/pgvector:pg18`) capped by `hnsw.max_scan_tuples` =
  `ANN_ITERATIVE_SCAN_MAX_TUPLES`, so the Space/scope filters do not cut a page
  short at `hnsw.ef_search`. A vector window is one such statement with a
  LIMIT and no OFFSET. Both settings are transaction-local: a pool gets its
  own short transaction, an idle client a BEGIN/COMMIT, and a caller's
  transaction a savepoint rolled back after the read-only page; nothing is set
  for the session or database. Rewrite variants' arms run in parallel only on a
  pool; on a caller's client or transaction port they run one after another, so
  no two pages' transactions or savepoints interleave on that connection.
- **Adaptive return** (opt-in, `SearchInput.adaptiveReturn`, default off) trims the
  visible tail at a sharp score cliff so a precise answer is not padded with weak
  results. Trim-only — it never grows the set, reads only the visible candidates'
  own scores, and records `trace.adaptive_return`.

## LLM stages (gated, skippable, audited)

All run only over the already-revalidated visible set (invariant 2), route through
ADR 0008 task policies, degrade to deterministic behavior on any failure, and
write pointer-only audit.
Single-attempt retrieval calls still select the first configured task provider
and model. A failed send ends that stage without trying another provider.

- **Reranker** — post-fusion relevance judge over the visible top-N; space-setting
  gated; native rerank endpoint with a chat-prompt fallback. The payload is bounded
  by a **token (char-proxy) budget** shared across the whole window
  (`boundRerankTexts`): titles count first, and the rest is divided shortest-text
  first, each text getting at most an equal share of what remains and at most the
  per-candidate cap. A cut text becomes an excerpt around the query. A window of
  24 or more long texts therefore sends every candidate a comparable excerpt
  instead of spending the budget on the first few and leaving the rest
  title-only. The chat-prompt fallback cuts each excerpt further to its own
  snippet cap. `trace.rerank.moved` / `.truncated` record the aggregate outcome.
  Only candidates that still revalidate the same just before the send are sent
  (see the Source policy paragraph below); none left records `sent: 0`.
- **Embedding backfill** — a claimed chunk whose sources' egress policy does not
  let it reach the embedding provider is set aside under the current policy
  generation (`retrieval_chunks.embedding_blocked_generation`). The claim passes
  over it, so blocked chunks never hold the head of the queue, and spends no
  attempt on it. A chunk's generation names the space switch and the policy,
  consent, owner, and liveness of only the source connections its object
  depends on (`source_connection_ids_json`). It is claimed again when one of
  those changes; editing an unrelated connection leaves it set aside. The app
  layer computes the per-connection digests and the engine store only
  compares them, so the store still reads no domain table.
  A full batch yields and durably requeues the same Job for the next batch
  without spending a failure attempt. Each pass rechecks the Space's current
  embedding settings and egress policy.
- **Embedding after an edit** — saving a Note, Knowledge object, Inquiry Thread
  or public summary queues a `retrieval_embedding_after_edit` Job through
  `embedAfterEdit` (`retrieval/embedding/afterEdit.ts`) when it left text
  without a vector. The Job names the objects the edits changed and embeds only
  their chunks without a vector. Text elsewhere in the Space that lacks one —
  from before the service was set up, while egress was off, or after a Job
  spent its attempts — waits for an explicit backfill or its own next edit.
  - The service charges per call and an editor saves at every pause in typing.
    So the Job is due 60 seconds after the last edit, or 10 minutes after the
    first one it waits for, whichever is earlier. Meanwhile the new text is
    found by its words.
  - One Job waits per Space and person, and a further edit adds its objects to
    it. A Job names 100 objects at most; those past that go to a further Job.
    An edit made while a Job runs, or while a failed one waits to try again,
    queues another. The waiting Job stays locked until the edit commits, so it
    never starts without seeing the text it was given.
  - It has a Job type of its own, so neither it nor a whole-Space backfill is
    reused as the other. Whichever runs second finds the text embedded and
    sends nothing.
  - After a failed attempt it waits 10 minutes, then 20.
  - Nothing is queued in a Space with no `retrieval_embedding` provider chain
    or with external egress off. Authority, egress and spending are judged when
    it runs, as for every backfill.
- **Chunks a dead worker holds** — both embedding Jobs, having found nothing
  more to claim, wait for the claims still held on their chunks to end (15
  minutes) and look once more, without spending an attempt of the Job. Taking
  such a chunk over spends one of the chunk's five, because it may be what ended
  the worker. Each time they are taken in a quarter of the number, at last one
  by one, so only the chunk that ends every worker runs out; the others claimed
  with it are embedded. Chunks nobody held come first. A failure that is told,
  also before anything is sent, releases the claim at once.
- **Query rewriter** — pre-recall, query-string-only. Rewrite results are returned
  in a **separate** `rewrite_items` list, never blended into or co-ranked with the
  primary (original-query) list, so the primary list is never biased by how many
  synonym variants matched.
- **Context Brief** — Each successful keyed human POST returns a `202` Job
  receipt. The requester uses its `job_id` to poll the corresponding GET in
  the same Space. Each read of a completed Brief rechecks current access.

  | Domain | Submit | Read result |
  |---|---|---|
  | Knowledge | `POST /api/v1/knowledge/retrieval/brief` | `GET /api/v1/knowledge/retrieval/requests/:jobId` |
  | Memory | `POST /api/v1/memory/retrieval/brief` | `GET /api/v1/memory/retrieval/requests/:jobId` |
  | Project | `POST /api/v1/projects/retrieval/brief` | `GET /api/v1/jobs/:jobId` |
  | Source | `POST /api/v1/sources/retrieval/brief` | `GET /api/v1/sources/retrieval/requests/:jobId` |

  - [Knowledge and Memory](../../server/src/modules/retrieval/contentRequests.ts)
    withhold the entire result (`result: null` with a positive `withheld`
    count) if any contributing reference is withheld.
  - The [Project Job](../../server/src/modules/projects/summaryBriefOperation.ts)
    also rechecks the whole Brief under the current Job claim before committing
    completion. The [Job detail reader](../../server/src/modules/jobs/routes.ts)
    returns `404` if it cannot release the completed Brief.
  - The [Source reader](../../server/src/modules/sources/retrievalOperations.ts)
    filters items, citations and stale/thin findings to readable references.
    If it withholds any reference, it clears the synthesized answer and model
    findings (uncited claims, contradictions and missing topics). It always
    removes `trace` from the result.

  In the worker, `buildBrief` (`retrieval/synthesis.ts` +
  `modules/retrieval/synthesisProvider`) reuses the same
  `collectRankedVisible` pipeline as search (so the read gate is never
  duplicated), then synthesizes a cited answer. The synthesis prompt is bounded by
  a per-source AND total document-text **token budget** (later sources keep their
  title so their citation index stays valid), bounding the payload in tokens, not
  just row count. Citations resolve only to surfaced
  sources (invented indices dropped). Gap analysis is two-tier: deterministic
  access-neutral signals (stale via canonical timestamp / thin / low-coverage) plus
  LLM signals (uncited claims, contradictions, missing topics). It self-gates on a
  configured `retrieval_synthesis` task policy — with none, the brief degrades to a
  deterministic-only brief.

  With `persist_artifact: true`, the worker makes a best-effort save of a
  private [`retrieval_brief` artifact](../../server/src/modules/retrieval/artifacts/brief.ts)
  from the generated Brief before GET filtering. It stores the query, answer,
  refs, citations, gap analysis and settings/egress snapshot. [Knowledge](../../server/src/modules/retrieval/contentRequestWork.ts)
  and standalone human Source artifacts can retain an existing trace. Memory
  and Project artifacts omit it (`trace: null`) and never copy item snippets
  or raw content into the payload. These artifacts are `visibility = private` with
  `owner_user_id = viewerUserId`, because answers, titles, and citations can
  derive from that viewer's private/restricted readable scope. Gap findings are
  advisory output, never proposal creation and never canonical writes (invariant
  6); briefs are not auto-injected into runtime context. The only current path
  from brief-side uncited claims/contradictions/missing topics into reviewable
  claim work is an explicit Claim Candidate Packet created from selected
  artifacts; accepting that packet creates child pending proposals, not canonical
  claim rows. Memory and Project brief routes stay separate and are scoped to
  `memory_entry` and `project_public_summary` respectively.

### Managed Project summary tool sends

On ordinary managed Runs, [`launchBound`](../../server/src/modules/runs/managedRetrievalTools.ts)
is always true for `project.summary.search` and `project.summary.brief`
(`!personalAssistant && spec.domain === "project_public_summary"`), so every
server-side query embedding, rerank or synthesis fetch goes through the physical send hook.
Admission takes the shared `runtime-egress-settings`
lock and checks the current Space egress switch against the physical
fetch's destination. A trusted local route can pass while external egress
is off. Binding-time checks still apply.

Query embedding sends the query alone. Hybrid search binds directly
matched summaries to their live publication before embedding, so a republish
during embedding makes an already selected candidate stale. The rerank and
synthesis hooks carry the exact title, text, Source connections, publication
ID and source draft version used to prepare the payload. The shared content
send authority compares those inputs with the canonical revalidation under
lock, including when a republish keeps the same title, text and publication ID.
For both managed tools and Ask Space Think / Project Brief Jobs, the shared
send authority pins the item, snapshot and evidence rows used to resolve each
summary's indirect Sources, together with the resolved connections. A cited
Knowledge Source resolves its connections from its `sources` row, so its root
joins the same phase and the `sources` row joins the extension phase, even
when the Source has no Project. Every Claim the canonical lineage walks (a
summary's citation chain, or any other send candidate's lineage) carries its
connections through `claim_sources`, so the Claim root joins the same phase,
its `claims` row the extension phase and its `claim_sources` rows the lineage
phase, and the locked recheck compares the walked Claim set, and each walked
Claim's canonical edges (`claimEdges`: the `[source_connection_id,
source_object_id, source_ref_type, source_ref_id]` tuples the walk read,
sorted and de-duplicated, without row ids, quotes or policy snapshots), with
the rest of the lineage. A formal Claim update that only moves one cited
Claim's edge to a target another cited Claim already reaches leaves the Claim
set, Source rows and connection union unchanged, but is still drift: the
contribution admitted from the old edge is refused. Three different bounds
apply here. The author route accepts at most 50 citations in one summary
(`publicSourceRefs`), which is a write limit. The lineage walk resolves at
most 250 roots per batch (`MAX_LINEAGE_ROOTS`), which is a parse batch size
and not a citation limit: an Invocation Delivery that resolves several
summaries' citation lists together can pass it. Each batch is also bounded at
2,000 lineage nodes (`MAX_LINEAGE_NODES`, depth 12). A batch whose roots
together pass the node bound is halved and resolved again, recursively, so
two citations each reaching 1,100 Source items resolve root by root. Only a
root whose own lineage passes the bound stays unverifiable, which makes
publication refuse the draft. A citation list's union
(`citedSourceLineages`) whose roots resolve in separate batches (past 250
roots, or the halves a node-bound overflow splits into) keeps every distinct
edge set its resolved batches read for one Claim, so a writer committing
between two of them is never hidden by the later read under the same union;
the consistent locked re-read cannot match it. Only a batch that resolved
counts as an observation: an attempt that overflowed the node bound is
discarded whole, edges it read included, and its roots are read again in the
halves. The union lists its internal origins sorted by key
(`sourcedObjectKey`), never in the order the citations' walks first reached
them, so a moved edge that only changes that order leaves the union's
`internalOrigins` unchanged. That ordering covers only that member: the moved
edge still changes the Claim's observed edges (`claimEdges`), which the
physical send compares. Pinning these ownership rows (`pinSourceOwnership`) and comparing the
walked edges (`compareClaimEdges`) are separate options of the shared release
closure. Only the physical send compares a summary's edges there: a report,
read-only result or managed tool reply closure compares the summary's Claim
set, Source rows, connections and internal origins, keeps its publication and
current read rules, and is not refused for an edge moved within the same
union. A directly
released Claim records its evidence objects sorted, so a formal rewrite of the
same edges with new row ids is not drift. Invocation Delivery and stored preview release pin the same roots
and rows for ranked and instruction-bound summaries, ordinary and resumed
Briefs and ranked Notes; a preview's ranked Notes join its own release closure
as lock-only pins. Every ranked candidate's walked lineage, a ranked Note's
included (connections, Source item/snapshot/evidence rows, Claim anchors,
Knowledge Source records and every reached Space object, including each
candidate's own Knowledge root), joins the same ordered plan before any
per-item content lock or preview release closure (see the
[Runtime Context guide](../modules/runtime-context.md#security-boundaries)). These rows join the ordinary Source lock phase
before the publication and provenance rechecks. Source rows lock in item →
snapshot → evidence order, all before any root or `sources` row: the formal
document merge (`sources/documentMaterializer.ts`) takes the item `FOR UPDATE`
and then updates the Knowledge Source's `sources` row, so a ranked Source item
(or one a ranked Note or Evidence reaches) is never first locked after a
ranked Knowledge Source's row. The manual URL rebind writer updates the item before
its snapshots, Knowledge Source update locks the root before `sources`, the
formal Claim update applier locks every referenced root (sorted) before
`claims` and then replaces `claim_sources`, and post-processing (an
`extract_evidence`-only batch too) locks items before upserting their Evidence.
Send admission, the managed tool reply, Invocation Delivery and stored preview
release also pin every Artifact whose canonical metadata a walked lineage read
(`ObjectSourceLineage.artifacts`: an Artifact's own `source_connection_ids`
among it), summary citations and non-summary refs alike. Its owning Project
joins the Project phase as a lock-only dependency (never a content Project of
an isolated Room), and the `artifacts` row this adds joins the extension phase
after the Run, Source rows and roots (`discoverArtifactOwnership`; a Delivery
or preview with no Note group takes the rows in its own plan with
`holdArtifactOwnership` before its `claims`/`sources` rows, a Delivery with a
Note group passes them to that release closure as `artifacts`). An Artifact the
Reader Artifact plan already covers (a Note's captured Reader Artifact,
`prepareArtifactReleaseClosure`) keeps that plan's earlier lock in the Source
content phase, which sorts `artifact` refs before `run` refs of the same
closure plan: the Reader Artifact precedes its producing Run, which the plan
adds, and, for send admission and the managed tool reply, the calling Run they
pass to the same plan (`additional`). Invocation Delivery has already locked the
calling Run (`FOR SHARE OF run`, after its Projects and Rooms) when its Note
group closure reaches this phase, so there the Reader Artifact follows the
calling Run and precedes only the producing Run. The added extension-phase
`artifacts` rows come after both Runs and the Source rows. The recheck also compares each
pinned Artifact's owning Project with the snapshot taken before the Project
phase (a Delivery's Note group closure receives that snapshot, never a re-read
after the Run), so an owner moved to `NULL` or to another held Project is a
409. No product writer changes `artifacts.project_id`; its regression uses a
synthetic row update. Only these pinning closures compare the
walked Artifact ids: a report or read-only closure compares a summary's
connections, Source rows and Claims, so a formal Claim update moving evidence
to another Artifact naming the same connections is not drift there. The formal
Research Evidence Matrix writers rewrite another Project's matrix row and its
`source_connection_ids` in place (`ensureEvidenceMatrix`) only after they hold
that owning Project `FOR UPDATE`: the in-place synthesis requeue
(`ProjectResearchSynthesisCoordinator.queue`, as a synthesis retry calls it)
runs in `advanceOperation`, which takes the Project, then the Operation row
(`lockOperationRow`); `startSynthesisOnlyExecution` takes the Project, then
creates its Operation and a new matrix. Neither takes a Run, Source row or
extension row first, and lineage reads no Artifact's Room, so the order
Projects → Rooms → Run → Source rows → Artifact rows stays acyclic, with
whichever of a reader and the formal writer takes the Project first going
first: a reader holding the Project share makes the requeue wait at the
Project, before its Operation and matrix rows, and a requeue holding the
Project makes the reader wait in its Project phase, before its Run, and its
committed rewrite is found by the locked lineage recheck (Delivery 409,
preview withheld, a reply's summary withheld). Each entry's regressions cover
both orders: Delivery with and without a Note group and stored preview
(`runtimeContextPreviewReleaseDb.test.ts`); the managed tool reply, held
directly through the reply guard or as a Brief reply already holding the
cited row, and, requeue first, a lexical Search reply with no Provider stage
and a Brief reply whose admitted synthesis request is parked in flight, both
waiting in the reply closure's Project phase without the Space egress
advisory lock; and the physical send admission, held first or, requeue first,
a Brief's synthesis admission waiting at the same audience share after that
advisory lock, which then sends nothing (`managedRetrievalSendDb.test.ts`). A rebind either waits for admission to commit,
holds back until a committed admission releases its locks, or is detected by
the locked lineage recheck. The gate checks the person's current read access, Agent read
permission when applicable, and Source consent for the physical route.

The Run's Project and the contributing Projects join one sorted lock set in
the shared retrieval closure. The closure pins the Project audiences, active
account and Space membership. When a cited Note reaches a Reader Artifact with
a producing Room, the Artifact plan locks the Room before either Run. Within
the same admission transaction the send gate checks read access to the Run's
Project when bound, the Agent's context isolation, the running Run with the
same actor and Project binding, the latest attempt, and the active tool
identity. The attempt must still match the launch verified by the tool
transport. Isolation reads the Agent's retained `access_project_id`, set at
creation for standard Agents. Project links and Room execution grants leave
that field untouched.

The transaction commits before fetch, so an admitted request can finish in
flight. Think and Project Brief Jobs lock their current claim before the Space
settings lock and record irreversible start in the same admission transaction.
Their existing receipt and unknown-outcome fence still govern settlement and
replay. Managed Run tools use launch authority. Send admission requires its own
Source ownership closure and refuses a sealed report release plan. Report
preflight and read-only results retain their existing release closure and
incomplete-summary handling. Search and Brief replies can return deterministic
results when the Provider stage is refused and withhold synthesis when its
inputs become stale.

The managed tools' reply is authorized separately from Provider sends: it
returns to the Agent and Host whose launch the transport verified, not to a
Provider destination. After the search's own live recheck of the returned page
and before its read audit, `createManagedRetrievalReplyGuard` (the search
service's `replyAuthority`) authorizes the final page's content and its launch
in one transaction. It pins the page's release closure
(`lockRetrievalReleaseBatch`, each summary at its exact publication version)
with the Run's Project and the Run in the shared order: Projects, Reader
Artifact Rooms, the Run, the Source ownership rows, then extension
(publication) and lineage rows. Like send admission it pins
(`pinSourceOwnership`) the item, snapshot and evidence rows, Knowledge Source
roots and `sources` rows, Claim anchors, and Artifacts (owning Project and
`artifacts` row) through which each summary's lineage resolved its
connections, because its final Source read check walks them. A formal
`source.item.update` rebind or detach of a cited item, or a formal Evidence
Matrix rewrite of a cited Artifact in another Project, therefore waits for the
reply to commit, or commits first and is rediscovered, and the summary is
withheld if its live connections changed. Unlike send admission it
does not compare walked Claim edges (`compareClaimEdges`). It
then checks the same launch facts as send admission (Project read access,
Agent isolation, the running Run and its binding, the latest attempt's launch,
status and cancellation, the active tool identity), and only then compares
every returned object's publication version, title, text and live Source
lineage under those locks. A formal publication revoke or republish therefore
either waits for the reply to commit, or commits first and its summary is
withheld; a summary whose lineage cannot be pinned is withheld too. A lineage
that changed while the reply waited for the closure is rediscovered in a new
transaction (at most three). Withheld objects leave the page without
backfill, and any synthesized answer whose inputs include one is withheld
with the deterministic Brief rebuilt from the remaining page, as after the
search's own recheck. The guard takes no Space egress lock and judges no
destination, Source egress consent or Job marker; no Provider call runs inside
it. If the launch lost authority during the call (rebound attempt, replaced
identity, committed cancellation), the reply carries no items, answer or brief
artifact, even when an admitted Provider stage already finished in flight.
Non-summary domains and the personal Assistant have no reply authority.

## Runtime Context boundary

Retrieval owns candidate discovery, ranking, citations, and its domain read
gates. It does not own invocation assembly. Runtime Context may request bounded
retrieval candidates through `RetrievalCoordinator`, but it reauthorizes them
for the instructing user and exact work scope before an accepted Delivery is
persisted. The planner alone decides precedence, deduplication, and window
budgeting. Adapters never call retrieval directly.

A conversation retrieves only when its person turned knowledge retrieval on
(`modules/runtime-context.md`, "Knowledge retrieval switch"); a new conversation
starts with it off. That switch controls real retrieval, and retrieval is not
ingestion (B24): a retrieved candidate is read for one Delivery and creates no
Memory, no KnowledgeItem, and no accepted Delivery of its own. Material a person
attaches or pins reaches the turn whatever the switch says.

Retrieval artifacts remain reviewable
product outputs and proposal inputs; their existence does not make them
model-visible. An invocation acquires one only as a typed owning-domain
acquisition, with the same live read, source-policy, egress, and Delivery
authorization gates.

## Maintenance scan (read-only "context review cycle")

`retrieval/maintenance/service.ts` (`RetrievalMaintenanceService.scan`, route
`POST /api/v1/knowledge/retrieval/maintenance/scan`, owner/admin) is a READ-ONLY
scan over the projection emitting one batched, clustered report: **duplicates**
(by shared normalized name), **orphans** (no edges), **thin** pages, **stale**
objects (canonical content older than `staleAfterDays`, keyed off
`source_updated_at`), and **relation suggestions** (suggested edges). Every
referenced object passes the same `revalidate` gate as search **and** the same
source-connection read gate (`sourcePolicyAllowsRead` over the projection's
`source_connection_ids`), so a finding never exposes an object/title the operator
cannot read or whose source connection restricts them — even when the operator is
an owner/admin who is not an allowed source reader; per-kind capped with a
`truncated` flag. It writes nothing canonical (invariant 6) — acting on a finding
stays on the proposal/approval flow.

The route remains one-off by default. Callers can pass `persist_report: true` to
write an owner-private `retrieval_maintenance_report` artifact, or
`create_packet: true` to also create one private
`retrieval_maintenance_packet` proposal pointing at that report. Accepting the
packet is creator-owned: the private packet creator must accept it, and a space
admin cannot review another user's private packet through the current applier.
It does not mutate Knowledge directly; it marks the packet accepted and creates
child pending `object_relation_create` proposals for supported
relation-suggestion findings. Duplicate/orphan/thin/stale findings stay
review-only until a user turns them into explicit Knowledge proposals.

The same scan can run as a scheduled or manually fired Automation with
`config_json.target_type = "knowledge_retrieval_maintenance"`. This uses the
existing Automations service rather than a separate scheduler: each fire creates
a durable system Run plus `automation_runs` row, executes the read-only
maintenance scan as the owner/admin actor, persists the private report artifact,
and optionally creates the same private packet proposal when
`config_json.create_packet = true`. The selected Agent is used only for Run
attribution and must exist, be active, and have a current version; the maintenance
path does not run the agent runtime or use model credentials. Scheduled failures
mark the Run failed and advance the schedule once; they do not retry silently
forever or write canonical Knowledge. If a process crashes after creating the
running system Run, the Run participates in the existing stale-running recovery
path (`PgRunRepository.recoverStaleRuns`) on worker startup; the maintenance loop
is not a fully resumable job.

Stored report lineage and live report release both parse the frozen dependency
metadata in `retrieval/artifactDependencies.ts` and `reportClosureContract.ts`.
The live release rechecks those dependencies and the current reader's authority
without loading report production.

## Candidate-relation discovery

`server/src/modules/knowledge/relationDiscovery.ts`
(`runRelationDiscoveryScan`, route `POST /api/v1/knowledge/relations/discovery-scan`,
Context Ops scan-gated) is the proposal-gated graph review path. It reads
viewer-visible Knowledge item / Note text plus visible Activity
and inline Artifact text. Knowledge item, Note and Artifact rows also pass
the source read gate over their whole lineage (`objectSourceLineage` +
`readableLineages`: a Note or item drawn from another Note, Memory or Artifact
carries that object's Sources too); an unverifiable lineage, missing or denied
source-policy snapshot fails closed.
Activity records have no canonical source-connection field. They are gated by
Activity visibility. Do not invent a source-connection field on Activity to
satisfy the source read gate. The deterministic pass extracts wikilinks plus typed hints such as
`[[relation::Target]]`, `[[relation: Target]]`, `[[Target#relation]]`, and
`link_type -> [[Target]]`, then resolves each target against
viewer-visible Knowledge items (exact title/slug = high tier, alias = medium;
unresolved targets only become an opt-in low-tier `knowledge_create` stub).
Source rows and resolution targets are visibility-gated, so discovery can
neither read hidden text nor wire to a hidden object, and an unresolved/hidden
target leaks nothing.

It writes nothing canonical. A scan persists one batched, confidence-tiered
owner-private (or `space_ops`) `relation_discovery_report` artifact plus a
`relation_discovery_packet` proposal (`relationDiscoveryArtifacts.ts`, registered
in the policy action registry + gateway risk map at `medium`). Accepting the
packet is creator-owned (same Context Ops packet rule) and only creates child
pending `object_relation_create` / `knowledge_create`
proposals — never a direct edge or item write (invariant 6). A note source
and a Knowledge item source both propose FK-backed `object_relation` edges over
`space_objects`. Activity and Artifact anchors emit `relation_review_candidate` rows with
no child write action because they are evidence surfaces, not governed graph
endpoints. Optional LLM extraction is request-gated and injectable; without a
provider adapter the public HTTP route rejects `llm_extraction_enabled=true`
with 422 rather than producing a misleading empty LLM pass. The service hook
remains injectable for tests and internal callers. Any enabled
extractor receives only the already-visible/source-policy-allowed source set
plus source-policy snapshots and returns review-packet candidates, not canonical
writes. Scan responses and packets distinguish `candidate_count` from
`proposal_candidate_count` / `review_only_candidate_count`; accepting the packet
records review-only candidates as skipped with `reason=review_only_candidate`
because they intentionally do not create child proposals.

The claim-side analogue (advisory claim trajectory + a deterministic
contradiction-discovery scan that reuses the Claim Candidate Packet flow) is
documented in [`CLAIM_FACT_ATOM_MODEL.md`](CLAIM_FACT_ATOM_MODEL.md).

## Eval / explain artifacts

The eval and bench harnesses still run in tests, but their aggregate outputs can
now be persisted through `POST /api/v1/knowledge/retrieval/eval/report`
(owner/admin only). The protocol accepts only aggregate metrics, counts, case
labels, diagnostic codes, and aggregate rank attribution; it rejects candidate
ids, titles, snippets, and arbitrary content fields. Persisted reports are
owner-private `retrieval_eval_report` artifacts rendered by the Artifacts UI.
This gives operators a durable retrieval-quality review surface without widening
runtime traces beyond aggregate, access-safe data.

Search-quality calibration decisions persist through
`POST /api/v1/knowledge/retrieval/eval/calibration-decisions`. The route is
gated by Context Ops scan access and writes a `retrieval_calibration_decision`
artifact, private by default or `space_shared` only for explicit allowed
`review_scope = space_ops`. Each decision records one mechanic
(`visible_edge_backlink`, `candidate_owned_salience`, `richer_dedup`,
`autocut`, or `semantic_results_cache`), `adopt|defer|reject`, required
access-safety proof, aggregate eval deltas, optional guardrails/rationale, and
refs to visible evidence artifacts (`retrieval_eval_report`,
`retrieval_explain_report`, `retrieval_maintenance_report`,
`memory_maintenance_report`, or `retrieval_brief`). `adopt` decisions require a
non-empty eval delta and at least one visible evidence artifact ref. Private
calibration decisions may cite the current
operator's private evidence artifacts; `space_ops` calibration decisions may
cite only `space_shared` evidence artifacts, so the shared calibration artifact
does not expose private artifact existence or ids. The persisted artifact is
evidence-ref-only: no raw content, snippets, hidden ids, private backlink
counts, or dropped candidate ids are stored, and
`ranking_behavior_changed = false`. It records decision/runtime summary metadata
(`adopt` decisions become `runtime_state = adopted`, but `shipped = false`).
Shipping is controlled separately by the Space Retrieval Settings runtime gate.
The protocol rejects adopting a cross-viewer semantic results cache; only the
existing query-embedding cache is allowed.

Live ranking mechanics are configured through the `ranking_config` field in the
`retrieval.space.settings` scoped setting. For each runtime mechanic, operators
can leave it `disabled`, mark it `adopted`, or request `shipped` with a
calibration artifact id. Because this is a space-wide runtime setting whose
resolved config is visible through Space settings, `adopted`/`shipped` mechanics
must reference a `space_shared` `retrieval_calibration_decision` artifact, not an
operator-private calibration artifact. `shipped` is accepted only when the server
can load a `space_shared` calibration artifact for the same mechanic, with an
`adopt` decision, enough visible evidence refs for
`required_evidence_artifacts`, and a primary aggregate `eval_delta` that meets
`min_primary_metric_delta`. The server writes the per-mechanic eval gate result
back into the resolved settings response. The gate runs only for an update that
carries `ranking_config`; an update of any other field keeps the stored ranking
config unchanged and does not re-check its artifacts. `semantic_results_cache` is forced
disabled and failed by policy. These mechanics are applied only after the
visible candidate set is collected and revalidated: candidate-owned salience can
boost from the candidate's own evidence/confidence/matched fields/vector
similarity; visible-edge backlink can boost from edges whose endpoints are both
already visible candidate refs; richer dedup drops lower-ranked visible
same-title duplicates by object type; autocut enables adaptive return by
default. Traces stay aggregate-safe: boosts, drop reasons, and score buckets are
counts/labels only, not hidden ids or private titles.

Owner/admin operators can also trigger
`POST /api/v1/knowledge/retrieval/eval/diagnostics/report` to generate an
aggregate trend report from recent owner-private `retrieval_brief`,
`retrieval_maintenance_report`, and `retrieval_eval_report` artifact metadata.
The diagnostic builder persists only counts, rates, case labels, diagnostic
codes, surface/object-type counts, matched-field counts, score buckets,
maintenance finding totals, eval metric averages, and current-vs-previous-window
aggregate deltas. It counts low coverage, stale/thin cited refs, uncited claims,
contradictions, missing topics, maintenance finding kinds, and aggregate eval
signals without persisting the original query, candidate ids, titles, snippets,
claim text, contradiction text, or maintenance finding object details. The
resulting report is owner-private and carries
`retention_policy.class = "aggregate_private_artifact"`. Callers can request a
private `retrieval_diagnostics_packet` proposal that points at the report;
accepting that packet is creator-owned, records review acknowledgement only, and
does not write canonical Knowledge or Memory. Self-generated
`suite = "retrieval_quality_feedback_loop"` diagnostics reports are excluded
from subsequent diagnostics aggregation so repeated operator runs do not create
a feedback meta-loop. Trend diagnostic codes are emitted only when the current
and previous windows have enough samples; otherwise the report records
`insufficient_trend_sample`. [Diagnostics](../../server/src/modules/retrieval/evalDiagnostics.ts)
count saved `retrieval_brief` artifacts across surfaces. Each window selects
the operator's readable private artifacts in the current Space up to a shared
limit across artifact types. Aggregation skips artifacts whose contributing
refs can no longer be released to that operator. Managed CLI calls alone
do not count. Stale/thin counts are occurrence totals across briefs, not distinct
object counts. `rank_attribution.evidence_kind_counts` remains empty for this
generated report because brief artifact refs do not persist evidence kind. The
retention field is metadata, not a TTL or cleanup job.

Owner/admin operators can diagnose a specific visible Knowledge retrieval target
with `POST /api/v1/knowledge/retrieval/explain`. The endpoint first requires the
target to exist in the Knowledge retrieval projection and pass the same live
revalidation/source-policy gates as search. It then reports whether the target
appeared in the visible result window, matched fields, evidence kind/source,
score bucket, relation/vector/rerank aggregate signals, and aggregate arm/drop
counts. Optional `retrieval_explain_report` artifacts are owner-private and
store query hash/length instead of raw query text. They include the live
revalidated visible target title for owner/admin operators, but do not store
snippets, raw content, dropped candidate ids, hidden object counts, or private
backlink counts.

The Artifacts UI exposes the manual diagnostics trigger, can request an
owner-private diagnostics packet with `create_packet: true`, shows trend deltas
separately from ordinary metrics/counts, and renders `retrieval_eval_report`,
`retrieval_brief`, `retrieval_maintenance_report`, and
`retrieval_explain_report` artifacts with structured, aggregate-safe views. The
same page has an owner/admin operator entry point for targeted explain reports
and a calibration-decision entry point for saving access-safety-backed
adopt/defer/reject decisions;
Knowledge Home exposes a domain-labeled Context Brief panel for Knowledge,
Memory, and Project public summaries; saving a brief uses the separate
backend routes above and persists owner-private artifacts.

`GET /api/v1/context-ops/summary` is the current Context Ops read model. It returns
aggregate, UI-facing health data for the active Space plus review-loop state.
Space-level sections are index freshness, embedding backlog, and source
consent/policy warning counts. Private sections remain scoped to the current
operator: maintenance report finding counts/private packets, diagnostics report
counts/trend metric deltas, recent `retrieval_brief` artifact summaries,
retrieval feedback signal/surface counts, and Memory access-log counters
(`context_injection`, `maintenance_scan`, total recent access). Report finding
counts, diagnostics codes/metrics and packet titles come only from reports
that pass their report operation's current release closure
([ARTIFACTS](ARTIFACTS.md#persisted-knowledge-and-memory-reports)). A report
built from these aggregates (diagnostics, observation) records the reports it
counted (`source_artifact_ids`) and is rechecked against them on every read.
The stored-report release walker supplies the Artifact decision for each
referenced report in the caller's transaction. The path rejects cycles and
over-depth chains, while each sibling rechecks its own references. An adapter
that re-enters through a public reader inherits the active report path.

Space-wide review is explicit. The `context_ops_review_mode` field in
`retrieval.space.settings` defaults to `private_only`; `admins` permits owners/admins to review
`visibility = 'space_shared'` packets whose payload has
`review_scope = 'space_ops'`; `members` permits space members/reviewers as well.
Private `retrieval_diagnostics_packet`, `retrieval_maintenance_packet`, and
`memory_maintenance_packet` proposals remain creator-only even when the switch
is enabled. Context Ops aggregates shared space_ops reports/packets only when the
viewer is allowed by that setting; it does not aggregate other users' private
diagnostics or maintenance artifacts.

Scan initiation is separate from review. `context_ops_scan_mode` defaults to
`admins`; `members` permits active space members/reviewers to start retrieval
diagnostics and maintenance scans. Full-space reindex routes remain
owner/admin-only.

`POST /api/v1/context-ops/review-cycle/run` is the broader read-only/proposal-first
maintenance cycle. It requires Context Ops scan access, rejects `space_ops` output
unless `context_ops_review_mode` allows it, and persists a
`context_review_cycle_report` artifact containing aggregate/ref-only source
health, projection freshness, embedding backlog, retrieval maintenance,
retrieval diagnostics, optional Memory maintenance, and Claim Candidate Packet
results. `include_memory_maintenance` defaults to true but is exposed by the
Context Ops manual trigger and Automation config so operators can disable the
Memory scan for cost/privacy-sensitive runs. When `create_packets` is enabled,
the route creates review packets for the participating maintenance/diagnostics
flows and a `claim_candidate_packet`.
For private cycles, the claim packet input includes recent Context Brief
artifacts plus the generated retrieval maintenance, retrieval diagnostics, and
optional Memory maintenance artifacts, so brief-side
uncited/contradiction/stale/thin signals are part of the cycle. For
`space_ops`, the cycle omits private Context Brief artifacts and only builds
shared packets from `space_shared` source artifacts.
Optional packet creation failures are checkpointed as `degraded` warnings on the
Context Review Cycle report; scan/report persistence failures still fail the cycle. None
of these steps write canonical Knowledge, Claims, Object Relations, or Memory
directly.

Automation target `context_ops_review_cycle` runs the same cycle as a managed
system run from the Automations page or scheduler. Preflight requires owner/admin
authority, an active attribution Agent with a current version, and Context Ops
review settings when `review_scope = 'space_ops'`. Success, degraded, and
failure all produce terminal run state; successful/degraded runs include
per-stage artifact/proposal id maps plus `degraded` and `warnings` in output
JSON. Scheduled failures advance the schedule once rather than retrying silently
in the same tick.

The web `Context Health` page is backed by contextOps read models over the summary plus `GET
/api/v1/context-ops/drilldown`, is gated to owners/admins by default, and becomes
available to members when either member review or member scan initiation is
enabled. Drill-down lazily expands the index-freshness (stale projections),
embedding-backlog, and source-warning aggregates into bounded detail lists, plus
four artifact sections — `maintenance_reports`, `diagnostics_reports`,
`explain_reports`, and `recent_briefs` — that return aggregate-safe
report/packet summaries (ids, types, counts, diagnostic codes) for triage.
Maintenance, diagnostics, and brief sections reuse the owner-scoped /
`space_ops`-gated queries as the summary read model; explain reports are
owner-private drill-down only. No other user's private reports leak, and
`includeSpaceOpsReports` is threaded from the reviewer role check for the shared
sections. The Context Health page offers per-row and multi-select guided Claim
Candidate Packet creation from supported drill-down reports/briefs. Explain
reports are available for operator triage and context attachment, but are not
passed directly to the Claim Candidate Packet route unless that route explicitly
supports them.
Object-level drill-downs are restricted to the injected Knowledge retrieval
registry and revalidate every listed object through the adapter read gate **and**
the source-connection read policy — the same two gates as search — so a finding
never exposes a canonical-invisible or source-restricted title (invariants 2/3);
`truncated` reflects readable findings only. Source-warning details list active
source connections the operator owns (owners/admins see all) with policy posture
labels only, never consent/credential payloads. The page also offers
maintenance-scan and diagnostics-report triggers that reuse the existing
`context_ops_scan_mode`-gated routes and can create review packets. It includes a
targeted explain panel with browser-local per-space presets, persisted explain
artifacts, and side-by-side A/B target comparison for the same query/mode/max
result options; it links back to existing Artifacts and Proposal review
surfaces. It does not expose raw queries, snippets, private memory text, hidden
object ids, dropped candidate ids, or artifact content. Cross-person read
history is queried per resource through
`GET /api/v1/content-access/:resourceType/:resourceId/access-logs`; only the
resource owner may query it by default. There is no finding-row follow-up
proposal authoring UI.

## Governance

- **Egress switch (private context).** The `retrieval.space.settings`
  `external_egress_enabled` field
  (default true) is enforced through the `retrievalEgressAllowed(ref, policy)`
  seam at every content-egress point. The policy distinguishes
  `external_provider`, `local_provider`, and `internal_process`: external
  providers are blocked when the switch is off, while local providers — a
  Provider a Space owner/admin declared a trusted local deployment, reached at
  an instance-network endpoint, running a non-cloud model
  (`modules/provider-policy.md`, "Local deployments") — can still serve query
  embedding, query rewrite, rerank, and synthesis.
  Source-derived retrieval payloads add source policy snapshots and payload
  source ids to the same egress policy before rerank/synthesis provider calls;
  provider invocation evaluates them against the actual provider destination.
  Embedding backfill filters claimed chunks before sending text to an embedder.
  Query rewrite stays query-string-only but its provider destination is governed
  by the same external-egress switch.
  The managed CLI Provider proxy checks the same Space switch at admission
  for each request tied to a launch. The settings write and admission share
  a transaction lock, so disabling external egress blocks new external sends
  even after Delivery and launch. A local lease can still send on its bound
  direct route, and a send already admitted can finish.
  Owners/admins can toggle this in Space Retrieval Settings; non-admin users see
  it read-only.
- **Source / connector consent.** Source connections normalize
  `consent_json` and `policy_json` through
  `server/src/modules/sources/sourceConsent.ts`. The first-pass model records the
  source owner, subjects, allowed readers, allowed agents, source egress class,
  retention policy, import trust level, and whether derived writes are
  proposal-gated or disabled. It deliberately reuses `source_connections` rather
  than introducing a new source table. Connected source content/snapshot queueing
  is bounded by the source retention policy, and connected summary runs can
  create Knowledge or Memory proposals only when the source policy allows the
  corresponding import target. Retrieval projections now carry explicit
  `retrieval_objects.source_connection_ids_json` for source-derived objects.
  Knowledge and Memory derive those ids from `provenance_links`; Source rows use
  explicit `metadata_json.source_connection_id(s)`; Project public summaries use
  explicit `source_refs_json` entries; Sources items and extracted evidence derive
  them from the item connection and source snapshots. Search, Context Brief, graph/relational
  traversal, managed-run retrieval tools, maintenance scans, relation discovery,
  Context Ops
  drill-down, claim evidence rendering (`GET /knowledge/claims/:id/sources`),
  non-creator context artifact attachment, and DB-backed chat candidates apply
  source read policy after the canonical domain revalidation gate and before
  surfacing content. Knowledge revalidation resolves each object's live
  Source lineage (`objectSourceLineage`) and search, rerank egress, create
  safety and Context Brief use those connections (`liveSourceConnectionIds`),
  not the projected ids written at index time; an unverifiable lineage or an
  unreadable Note on it drops the result. Memory revalidation does the same
  for an entry's lineage (`objectSourceLineage` on the `memory`), and a
  Project public summary returns its published version's whole cited lineage
  (`citedSourceLineages` over the `source_refs` read in the revalidating
  statement, through any cited Note, Memory entry or Artifact; unverifiable,
  or carrying a Note the viewer may not read, drops it). Brief and summary
  citations are parsed in `retrieval/briefCitations.ts`. The lineage traversal
  in `retrieval/objectLineageRead.ts` resolves provenance and producing Runs.
  Browser readers apply the live connection, Note and internal-origin gates
  in `retrieval/objectSourceConnections.ts`, and model delivery applies its
  recipient's release gates in `retrieval/lineageRelease.ts`. On its own pool,
  Knowledge, Memory and Project summary revalidation read each object's text and its
  lineage in one `REPEATABLE READ, READ ONLY` snapshot, so a concurrent claim
  edit never pairs the old text with the new evidence; delivery additionally
  holds the claim row `FOR SHARE`. Just before a rerank send the window is
  revalidated live again, and a candidate whose title, text or lineage changed,
  or that the viewer or Agent may no longer read, is not sent and leaves the
  result; only the survivors of that rechecked window are sent, never a
  candidate pulled in from past the window to fill a dropped one's place.
  After ranking and provider work, search revalidates both return pages together
  through the live gate, including primary results beyond the rerank window.
  A Project summary's exact title or topic evidence must still match the
  corresponding field in the live publication before seeding, ranking or return.
  Rewrite keeps its own ranking and omits keys in the final primary page. A
  revoked or changed hit is withheld from both sections. When another ranked
  hit fills its place, the next check includes the surviving hits as well.
  Each check uses one read snapshot when search owns the connection, and only
  the final returned hits are audited.
  A Brief falls back to its deterministic sources when any of the sources used
  by synthesis becomes stale or unreadable during the call. Missing,
  deleted, malformed, or cross-space source refs fail closed for rows that name a
  source connection. There is no historical-data compatibility path for source
  refs. The connector→provenance→projection linkage is covered by a real-DB test
  (`retrievalSourcePolicyDb.test.ts`). There is no activity-record source
  linkage consumer and no chat-turn artifact or Evidence Pack attachment.
  See [`SOURCE_CONNECTOR_CONSENT.md`](SOURCE_CONNECTOR_CONSENT.md).
- **Product UI.** Sources exposes source consent/policy controls for
  the normalized JSON fields, Source Detail exposes post-processing retrieval
  context controls, Agent create/detail exposes Memory, Project public-summary,
  and Sources retrieval tool opt-in, Ask Space exposes Sources as a non-default
  domain toggle, Home links allowed reviewers to Context
  Ops according to Context Ops review/scan settings and shows the other
  context-layer operation surfaces, Ask Space also exposes Inquiry Threads
  through the Inquiry adapter's live Project and Thread root read gates with
  summary-safe text, Context Ops displays backend aggregate health
  summaries, Retrieval Settings exposes review/scan settings, and proposal
  detail can accept retrieval maintenance packets.
- **Agent tool surface.** Managed retrieval stays in-platform without an
  MCP server (invariant 8). Ordinary Runs use `RetrievalToolService`
  (`modules/retrieval/tool/service.ts`) for search and Context Brief. The
  browser personal Assistant has a separate local search path. The viewer
  is always the Run's instructing user. The Agent cannot supply a viewer or
  exceed that user's read access. The model calls tools explicitly, with no
  preflight mode or automatic injection of results. See the
  [Policy module](../modules/policy.md#wired-enforcement-points) for tool names,
  binding rules, grants, validation, policy decisions and audit conditions.

  The `retrieval_tool_mode` field in `retrieval.space.settings` defaults to
  `off`. [Run mode resolution](../../server/src/modules/runs/managedRetrievalTools.ts)
  considers runtime config, model overrides, then capabilities. Set
  `retrieval_tool_mode` or `retrieval_tools.mode` to `off` or `manual_tool_only`
  (`enabled` aliases `manual_tool_only`). Within either config,
  `retrieval_tools_enabled = true` or `retrieval_tools.enabled = true` takes
  precedence and selects `manual_tool_only`. The capabilities `retrieval.tools`,
  `knowledge.retrieval_tools` and `retrieval.manual_tool_only` also select it.

  Additional domains keep separate tools from Knowledge. Domain switches
  include `retrieval_tools.domains`, `retrieval_tools.<domain> = true`,
  `retrieval_tools.<domain>.enabled = true`, `memory_retrieval_tools_enabled`,
  `project_public_summary_retrieval_tools_enabled`,
  `source_retrieval_tools_enabled` and matching domain capabilities.

  For an active ACP Agent Run, the [CLI tool transport](../../server/src/modules/runs/cliToolTransport.ts)
  lists and calls tools through the server's [dispatcher](../../server/src/modules/systemActions/systemActionDispatcher.ts).
  The dispatcher limits bound retrieval tools to those granted to the Run,
  visible as `agent_tool` and allowed for Agents. The server validates input
  and enforces retrieval policy on invocation. Separately,
  [`completePiAiChat`](../../server/src/modules/providers/invocation/piAiChat.ts)
  supplies a tool only for structured output when `output_format` is set.

  **This managed CLI path does not automatically save a Brief.** For a
  successful Brief call, `runRetrievalToolCall` builds a private
  `retrieval_brief` artifact spec alongside `modelResult` and `summary`.
  The dispatcher returns the executor's result and uses `summary` for the
  completion event. The CLI transport returns only `modelResult`. The
  [Run materializer](../../server/src/modules/runs/materializationService.ts)
  reads output artifacts from the adapter's `output_json.artifacts`. This
  call does not put the spec there (see the [Project summary case](../../server/test/managedRetrievalSendDb.test.ts#L619)).

  The managed Memory, Project public-summary and Source specs set
  `persistTrace: false` (`trace: null`). [Ask Space](../../server/src/modules/askSpace/service.ts)
  uses the same setting when saving those three domain Briefs.

## Object Schema Registry / object schema posture

Object types stay fixed (`knowledge_item` / `note` / `source` / `claim` /
`memory_entry` / `project_public_summary` / `source_item` /
`extracted_evidence` / `inquiry_thread`), encoded as a closed protocol enum and
the `public.retrieval_object_type` Postgres enum type used by retrieval/object-schema
endpoint columns. **Decision: do not adopt dynamic schema
packs as the runtime primitive.** Rainver keeps the canonical domain boundary
closed and uses the existing Space/User/Agent/Run/Proposal/Artifact governance
instead.

The Rainver-native implementation is a per-space **Object Schema Registry**:
fixed `object_type`, configurable `object_profile`, and an `object_schema` export
view over active registry rows. `object_type` is the closed domain boundary used
by protocol, the SQL retrieval object type domain, retrieval adapters, read
gates, and ownership. An
`object_profile` is a governed label/config layer under one fixed `object_type`; it
must match subtype values that the owning domain adapter can actually project,
for example Knowledge `knowledge_kind`, Source `source_type`, Claim
`claim_kind`, Memory `memory_type`, plus the current single projected kinds for
Notes and Project public summaries. It cannot create new retrieval object types
or move a row across canonical domain ownership.

The implemented data model is:

- `space_object_profiles`: per-space registry rows keyed by
  `(space_id, base_object_type, key)` with `draft|active|deprecated|archived`
  status, version, label/description, bounded `field_schema_json`,
  `extraction_policy_json`, `retrieval_policy_json`, and `ui_config_json`, plus
  proposal provenance. Archive retires the key so historical references do not
  point at a new definition.
- `space_object_profile_relation_hints`: declarative link hints for an
  `object_profile`, with fixed endpoint `object_type`, optional endpoint profile,
  constrained relation type, direction, confidence default, and `required` flag.
  Hints are config only; they never write relations directly.

The implemented server/protocol surface is:

- `packages/protocol/src/objectSchema.ts` defines object-profile list/output,
  proposal request contracts, relation hints, object-schema manifests, and
  deterministic suggestion reports without adding schema-pack values to
  `RetrievalObjectTypeSchema`.
- Knowledge routes expose owner/admin proposal creation for object profile
  create, update/activate, deprecate, and archive; member-visible list/get
  reads; object-schema export/import; and deterministic suggestion scans. The
  storage behind them is `PgOntologyRepository` (B12I); the paths stay under
  `/api/v1/knowledge/`.
- `server/src/modules/knowledge/proposalApplier.ts` applies accepted
  `object_profile_create`, `object_profile_update`, `object_profile_deprecate`, and
  `object_profile_archive` proposals. These appliers write registry rows only and
  do not create canonical Knowledge, Memory, Claim, Project, relation, or
  retrieval projection rows. `object_profile_update` is the draft activation
  path; only `draft -> active` activation is allowed.
- Object-schema export returns `rainver.object_schema.v1` manifests with
  registry definitions only. Import creates draft object-profile proposals and
  never activates definitions directly.

Retrieval projections include nullable `retrieval_objects.object_profile`,
populated by domain adapters from subtype fields such as `knowledge_kind`,
`source_type`, `claim_kind`, and `memory_type`. Search and brief APIs accept
optional `object_profiles` filters under the fixed `object_type` boundary and
surface active profile key/label metadata only after normal read/source-policy
revalidation. The projection slot is not a license to change canonical
`object_type`. `retrieval_policy_json` remains advisory unless a separate
calibrated runtime setting adopts a mechanic with access-safety proof and shared
evidence; object schema config must not become a backdoor for ranking changes.

Context Ops can run deterministic object-schema suggestion scans from visible
aggregate usage and registry rows: missing registry definitions for used kinds,
deprecated kind usage, and active kinds with no current visible usage. A usage
row counts only when the viewer reads its whole Source lineage
(`objectSourceLineage` + `readableLineages`, indirect Note/Memory/Artifact hops
included; an unverifiable lineage is not counted). Suggestion
reports are artifacts/review surfaces; they do not call providers or mutate
active config. Relation hints guide the injectable relation-discovery LLM
extraction hook and required-hint gap findings without changing the deterministic
wikilink extractor. Required-hint gaps are review-only unless a user accepts an
explicit packet/proposal flow.

Load-bearing boundaries:

1. No dynamic replacement of `RetrievalObjectTypeSchema`.
2. No schema-driven canonical writes.
3. All object schema changes are proposal-gated and require owner/admin
   authority.
4. Source policy and live read gates apply before any schema-driven discovery,
   extraction, relation hinting, provider call, UI drill-down, or suggestion
   report surfaces content.
5. Ranking, salience, backlink, graph, diagnostics, and gap signals may use only
   visible rows or access-neutral metadata.
6. Cross-space behavior stays fail-closed. An object schema from space A never
   changes read, write, cache, discovery, or UI behavior in space B.
7. Object schema config is declarative only. Bounded JSON config rejects
   executable/script/tool, SQL, and regex-like keys.
8. Imported object schemas create draft proposals, not active runtime changes.
9. Schema/kind hints cannot widen source retention, provider egress, connector
   import targets, Memory visibility, Project public-summary scope, artifact
   attachment policy, or canonical write authority.

## Cross-references

- Current-state pointers: [`ROADMAP_AND_FUTURE_RISKS.md`](ROADMAP_AND_FUTURE_RISKS.md).
- Module current-state: `.agent/modules/knowledge-base.md`,
  `.agent/modules/memory.md`.
- Credential channel for all provider calls: ADR 0008.
- Cross-module boundary for engine/adapter ownership: `BOUNDARIES.md` B33/B34.
- Memory current-state: `MEMORY_MODEL.md`, `MEMORY_MAINTENANCE.md`.


Stored Source retrieval request release (a83 follow-up) uses a Sources-owned
transaction: `retrievalReleaseLocks.ts` pins the complete ordered multi-hit
provenance/Source/ACL/subscription/history closure. `revalidateForRelease` reloads
canonical policy lineage, runs the registered adapter and Source-policy gates,
and records B11 on the same client through commit. Stale projection Source ids
are not release authority. The engine imports no Sources lock implementation;
Sources composes it around the existing retrieval service.

Before returning a Context Brief, search rechecks the selected result page and
any replacements. The synthesis input window is part of that page. If any
synthesis input becomes stale, the answer and its model findings are discarded.
The deterministic Brief uses the rechecked page even when no provider takes
part. The read audit covers the items that actually leave the service.


### Human Knowledge/Memory request Jobs (P5 continuation)

Eight retained retrieval POSTs now admit `content_retrieval_request` Jobs with
one attempt, reusing the Source dispatch/effect fence. Provider work is outside
the core transaction. Owner result readers pin canonical subtype/provenance and
Source consent closures before release; any contributor demoted to summary or
denied withholds the whole historical result, including all synthesis and
provenance. Generic Jobs suppress these results. Ordinary Memory search rereads
canonical active entries. See the Knowledge and Memory owner guides; scan/report
and Reader migrations are not implied by these registrations.

Persisted Brief/Explain Artifacts and Ask Space session aggregates use the
same release closure at both ends: `settleRetrievalArtifact` relocks the
current Job claim and the owner's contributing-ref authority (and Explain's
maintenance role) in a short transaction after provider I/O before the INSERT,
and every Artifact exit (generic list/detail/export, artifact access
decisions, Reader, claim packets, eval diagnostics, the Context Ops Explain
drill-down) withholds the whole derived object once any contributor is no
longer releasable. The closure (`retrieval/releaseClosure.ts`) expands each
domain's real lineage — Knowledge/Memory roots, extensions and provenance,
Inquiry Thread roots and Projects, Project summary publications and their
Sources, Source items/evidence — under one lock order and requires each
ref's canonical root decision `full` (an Inquiry Thread at `summary` is
search-visible but cannot release a derived body). `releaseContentRequest` and
the Artifact gate share it. Details: [ARTIFACTS](ARTIFACTS.md#retrieval-derived-briefs-and-explain-reports).

A person-only release propagates the oversight opt-out to report references,
nested report Artifacts and their retrieval rechecks, including stored cross-Space
pointers. The limit of eight
report levels counts the root for both stored Artifacts and unsaved results.
A repeated report on the current path is withheld.

Captured Reader excerpts keep the original Artifact's release dependencies,
including its snapshots and any producing Room and Run. The retrieval closure
combines these Artifacts with report roots before taking the shared locks and
checks the discovered dependencies again under lock. Preview release discovers
the extra Projects and Rooms before locking its Run. They are lock
dependencies and do not extend the isolated Room's content scope. An isolated
preview checks the current Project ownership and shares of its retrieval
inputs again under the content locks before releasing them.
Delivery discovers the Reader dependencies for ranked Notes, summaries and
ordinary or resumed Briefs before locking its Run. The Reader plan and the
summary and Brief Source rows then use one ordered content lock phase.
In an isolated Room, Delivery checks the locked content scope of ranked
Notes and Notes cited by ranked summaries.

Project summary text and its publication ID and source draft version are
read in one snapshot. Brief and Ask Space carry that pair through
provider sends, settlement, Job polling and stored lineage. An older publication can no
longer be used once that pair stops matching, including when a republish
keeps the same publication ID. Historical results missing the pair
withhold their derived body.


The retained Think formal entry now returns a keyed Job receipt and the web
client polls its owner result reader. Final answer release, B11 and Job terminal
receipt commit together; auxiliary calls opt into a single physical attempt.
Each Think and Project Brief physical text, embedding or native-rerank fetch invokes the
server-only send authority after provider/SDK preparation. In a short transaction
it locks the current Job claim, the canonical retrieval/Source closure and current
egress settings, compares the payload's full canonical title/text and Source
lineage, checks current audience/consent against the actual provider destination,
and marks irreversible start. The transaction commits before fetch. Combined
synthesis inherits the original domain contributions rather than treating its
synthetic answer ids as provenance. Unknown sends retain the one-attempt fence.
The Project Brief Job also rechecks the result under its current claim before
committing completion. If terminal commit confirmation is lost, both Job
handlers wait for the settlement row lock before re-reading the exact completed
receipt and reporting the outcome. They never rerun provider work during that
check. A confirmation query failure is logged by the worker loop and leaves
the Job for its recorded outcome or normal claim recovery. When the worker's
failure update changes no row, it skips the failure event.
Callers omitting this authority retain their established provider behavior.

Both Context Ops formal entries discover all selected reports, packet inputs,
scan findings and recursive report dependencies before taking owner locks. The
retrieval closure composes the existing Artifact owner plan (including producing
Runs, Rooms, Project/Folder and Source dependencies) into one globally ordered
Source/root/extension/lineage lock set and rereads drift under those locks.
Report batches admit at most 2000 discovered references; the Artifact owner
composes independent research graphs, each still capped at 200 Artifacts,
before locking their union once. A legal per-section limit of 200 therefore
does not become an accidental aggregate limit across sections or windows.
Domain authorization runs before the core's later person lock. Nested checks
still apply their owner gates but refuse a newly discovered input before taking
another lower lock, including Brief diagnostics and the shared retrieval
release entry points. Only successful canonical Artifact/Proposal INSERTs add new
outputs to the transaction-local plan; an existing pending packet is discovered
as input. The core transaction and branded savepoints retain optional packet
failure recovery and atomic report/audit/receipt settlement. B10 writes still
use the proposal applier. These are implementation guarantees with focused PG
barriers; whole-batch parent review remains a separate acceptance step.

The server composes lineage, stored report and domain Run authorization in
`composition/runReadAuthority.ts`. The recursive checks take the active
authority as callbacks. They use the caller's queryable for origin checks
and keep report rechecks within the existing transaction and report path.
The public façades expose the same decisions to the respective read paths.
