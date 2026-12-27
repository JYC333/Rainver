# Research calls and Inquiry result assessment

Current Research call and result authority is constrained by [ADR 0027](../decisions/0027-problem-engine-research-separation.md).
The problem workspace, Task boundary and [isolated upgrade](PROBLEM_ENGINE_UPGRADE.md)
are implemented. The P1 contract is a historical design archive; this guide owns
the current call/API contract.

## Identity and admission

Query-strategy activation's canonical service owns a transaction when entered
with a Pool and joins an existing transaction when called by materialization or
proposal apply. Channel, scheduler, Project binding, activation history and
Workflow updates therefore roll back together if the final publication fails.
The four retained query-strategy REST commands now use keyed OperationExecutor
admission. Evaluate/retry return a content-free accepted Job (202); the existing
one-attempt worker settles strategy, model Run when needed, audit and Job result
atomically. Business intent is fenced across strategy ids; an unknown send cannot
be retried through a fresh key. `GET /research/query-evaluations/:jobId` releases
the typed result only after current strategy/context/Source authority checks.

Research uses the existing Workflow, `project_operations`, Jobs and immutable
Workflow Executions. There is no new Call lifecycle table or parallel executor.
The initial Operation is the logical invocation identity; `research_call.v1`
in `research_call_json` records Thread version, cognitive position fingerprint,
originating round/boundary, invocation Step, optional foreground source Step,
method stage, gap, typed input references, output expectations, requested scope
and trusted initiating user/Run. `research_step_id` is unique and references the
original Step through a Project/Space composite foreign key (`NO ACTION` on
standalone Step deletion). It is never chosen by kind or the earliest timestamp.

`researchProblemCalls.ts` owns admission/reconciliation adapters. Explicit
initial intake creates the Operation and bound background `invoke_research`
Step in the same transaction as existing Source provisioning. The Agent's
asynchronous `research.start_acquisition` also creates/reuses the Workflow and
binds an Operation/Step in the queue transaction, before provider planning.
The queued Job is linked to that Operation and the accepted Frame context is
pinned before planning. Material intake resumes the same
Operation and retains its immutable call/Step/round instead of starting another
logical call. Provider query planning and all Source setup still use their
existing gates. Planning failure stays on that original Operation.

Request idempotency includes instructing user/Run, Project, Thread and request
key; fingerprint comparison rejects scope changes. Repeating a Job reads its
durable outcome; if admission committed before that outcome was saved, the
rerun reports the admitted start instead of re-running preparation. Agent requests require the dispatcher’s canonical action-call
identity, namespaced by instructing user and Run; there is no Thread-id fallback.
Same-key changed payloads conflict. A new key while the Thread has an active
bound call returns `already_starting` and its Operation id only after full call
authorization and scope/version comparison. Omitted scope fields continue the
original accepted bounds; explicit changes conflict rather than widening them.
A caller unable to read an active call's inherited Thread/Run gets a generic
409 without its identity. Metadata permission alone cannot continue withdrawn
content: full content denial returns 409 and does not enqueue new work or return
`already_starting`. A legitimately replayed receipt grants no result or restart
rights. The alias receipt remains stable after completion. A fresh key after completion
starts a new call. Scan-first incremental monitoring waits for outstanding ordinary channel scans
before concluding that there is no new material. If a Workflow is still waiting for its ordinary scans, the post-processing run
stays pending before applying any Workflow results. The background reconciler
retries after scanning settles. Empty scans also wait for successful runs in the
same project and monitored channels that have items pending Research reconciliation.
Eligible items for a Workflow whose current Operation cannot accept them are
queued in that Workflow’s pending incremental items. Background reconciliation
starts a bounded incremental update when the Workflow is idle and ready to monitor.
An incremental update without a new scan watermark carries forward the Workflow’s
existing publication watermark. Completing an earlier-history extension preserves
the live monitoring watermark and channel scan cursors. Research completion
respects existing channel status and scan cadence. Channels configured for
manual scans retain that frequency when the first baseline completes. Research
completion keeps an existing scan due time and last-run time.
Direct daily/incremental
monitoring retains its existing path and
does not manufacture problem Steps merely because its Workflow has a Thread.

Caller options `problem_call` on initial intake accept a gap, up to 20 typed
input references, output expectations, optional initiating method stage and
expected problem versions. Scope remains the existing history/provider input;
these options cannot grant Source, credential, budget or publication rights.
The background Step does not replace the current primary or choose next work.
Step DTOs expose the actual invoke_research kind and persisted method/work/round facts.

## Attempts, cancellation and reconciliation

After material admission, existing Workflow Executions remain the attempt/pass
history. Explicit retry increments `research_attempt` once at the accepted retry
Execution; concurrent retries share that execution. Setup retry reuses the
original Operation. Pre-intake preparation uses its existing Job mechanism:
explicit retry serializes under the Project/Operation locks, reuses the call
and Step, increments the attempt once and binds a new Job. The old Job cannot
fail or admit the newer attempt because writes check `acquisition_job_id`.
Exhausted/dead preparation Jobs become explicit failed Operations through the
handler or the existing reconciliation entry. Source/pipeline internal retry,
budgets and provenance remain authoritative.

The central managed Operation state writer reconciles its exact Step in the
same transaction. Recovery re-reads current status/attempt under locks, never
trusts a terminal callback's stale payload. Only a change of the bound Step's
status (settled, abandoned or reopened by retry) advances `problem_revision`;
a new pass, attempt or Operation sub-status updates only the reconcile receipt,
so reconcile sweeps do not invalidate readers' revision tokens. Settlement locks
the Project row without requiring it to be active: an archived Project still
records how an in-flight call ended. Success ends only this invocation;
failure/cancellation abandon this execution Step and retain diagnostics and
legal partial artifacts. None of these writes accepts a judgment or closes a
problem round. A missing/inconsistent binding throws; zero updated Steps is not
success. When reconciliation owns the transaction, it attempts a pending
diagnostic only after rollback. Diagnostic failure preserves the original error.
Nested callers never write into an aborted transaction: the transaction/Job
owner must handle failure after rollback; no successful reconciliation is implied. A problem call without its explicit binding is a conflict; direct nonproblem
operations are `not_problem_call`. No historical binding is guessed.

Cancellation uses the existing durable cancelled status and queued process-stop
handler. The request reason/time is retained separately from process-stop
confirmation. Late results cannot reverse cancelled status or a superseded
attempt. Clearing old focus or archiving a Thread does not cancel an admitted
execution: its Step keeps its original provenance and settles through Research.
A user cancels that specific Operation through Research; the generic Project
Operation cancel route delegates research Operations to the same service, so it
queues the same process stop, reconciles the Step and applies the Thread change
gate. No new primary is opened.

An explicit history extension whose earlier Operation failed or was cancelled
starts a new logical call under a fresh retry key; the ended call and its Step
remain history and are never replayed or revived.

## Results and explicit adoption

`research_result.v1` contains the call snapshot, current attempt/Execution,
actual status, bounded report findings/support/references, limitations, gaps,
legal artifact pointers, canonical usage-ledger totals and failure/cancellation/
reconciliation diagnostics. Full reports remain reachable through existing
report routes. Findings carry explicit truncation when a preview is bounded.
Execution bookkeeping alone does not make a snapshot stale; Thread definition,
cognitive position or round changes mark `requires_assessment`. A late result
continues to belong to the original call.

HTTP routes under `/projects/:projectId/research/operations/:operationId`:

- GET `/result`: read the versioned result package.
- POST `/adopt-result`: explicit current-version applicability/reason,
  counterevidence and remaining gaps; writes current-round Inquiry Verify work.
  It is the human core command `research.result.adopt` (explicit Idempotency-Key,
  ID receipt); the body's `idempotency_key` remains the domain request key.

Agent tools `research.read_result` / `research.adopt_result` use separately
granted `research.result.read` / `research.result.adopt` policies.
`research.adopt_result` and `research.start_acquisition` are grant-bound core
registrations (`agentResearchOperations.ts`): the live Run binds the Project, the
canonical tool-call id is the transport key and derives the domain request key
(`problemCommandKey` with the Run), Room origin comes from the Run's own group,
adoption keeps the Run destination Source egress gate, and an unknown Thread id
answers with the visible active Questions. Their old executor callbacks are removed. Adoption is
origin-gated like other problem writes; older Run grants do not gain either
action implicitly. It atomically checks the current result attempt and both
problem versions and records an idempotent `assess_result` fact with its
Operation target, typed inputs and canonical Updates event. The fact cites at
most 20 evidence references (report archives first); the pinned Operation,
attempt and execution keep the complete result reachable. A retry/replaced
result conflicts. Adoption does not write protected cognitive fields; a further
explicit `recordIteration` remains the only cognitive writer.

Reads and adoption recheck full Thread, inherited Run, typed input, Source
connection/item consent/retention, producing Run and Artifact permissions.
The Artifact-origin walker and the call reader share the Source dependency
checks in `researchCallSourceAccess.ts`. Channel connections use the canonical
content row decision and registered policy guard with oversight disabled.
The Artifact walker still checks all input Artifact bindings and cited evidence
under the caller's existing database context.
Report citations are resolved through the existing reference resolver; withheld
sources do not leak through copied finding text. Agent tool returns separately
resolve original Source provenance (including report/evidence/artifact inputs)
and call the canonical fixed-Run-destination egress gate; human read access is
not treated as model-egress consent. Content-bearing Operation reads enforce the
new binding permissions too. Content-bearing Workflow projections also require
full access to their pinned Thread; new Workflows for nonshared Threads start
private, without copying or broadening grants. Stopping a specifically
authorized call remains possible after Source content permission is withdrawn;
it reads no withdrawn body and grants no restart or result access. Agent
Operation discovery can still return authorized call ids/status/Thread pointers
with a generic title for stopping them; it returns no Source-derived body. Result pointers do not grant content access.
HTTP Operation list/detail first filter bound calls by Project, full Thread and
inherited initiating-Run metadata access. Authorized calls retain their existing
full Operation projection after the full content gates pass: Workflow identity,
run kind, phase, partial flag, history limit, Steps and links remain available to
the existing workbench controls. This is not a metadata-only API for all users.

Only explicitly classified content-dependency denial (typed inputs, Source
items/connections or retention-cleared Source dependencies) degrades a bound
call to the strict metadata whitelist: id, Space/Project, status/version/time,
generic title, redacted null identity/intent fields, empty Steps/links,
`content_withheld` marker and Stop pointer. Metadata authority is rechecked
before degrading. Thread/Run denial never falls back; malformed bindings,
projection failures, SQL errors and arbitrary 404s propagate. Withheld rows do
not expose Source names, call payloads, cached progress or diagnostics, and have
no Workflow identity to attach a cached research question. Stop independently
requires write permission. Results and model egress retain full gates.

Lists use id-keyset pages of at most 100 rows (`limit`, `after_id`), optionally filtered by `kind`; a full page
returns `X-Next-Cursor`. The web client exhausts pages before sorting by recency,
so authorized older/active calls are not silently dropped. Metadata eligibility
runs in one SQL query; per-row full projections reuse existing permission and
refresh paths, including Source checks. Both bound full reads and independent nonproblem
projections therefore retain bounded per-row query costs (at most 100 rows per
page). There is no new cache or authorization relaxation.

A withdrawn or retention-cleared input, report or Artifact makes the entire
result unavailable (404), even if some other evidence remains readable. No
partial synthesis or cached report is exposed. Authorized metadata/history and
Stop remain available. Restore legitimate current authorization where retained
content exists, or explicitly request fresh research within accepted bounds;
deleted evidence is not recreated and a new request does not widen consent.

Independent Research and monitoring Operations are not problem calls: the
result route returns a conflict for them, and their reports and operations stay
under the existing Research APIs.

FINER is an optional Frame capability. Its sessions, confirmations, versions
and failures are retained, and manual assessment/query-planning routes keep
their method-specific contract. Direct acquisition builds an immutable
accepted-Thread context without synthetic FINER scores. It conservatively
inherits previously confirmed scope limits and records their source; it never
replaces the Thread wording. The internal accepted-Thread planning basis is
revalidated against current Thread version/permissions and is not an HTTP/model
approval flag. No routine monitoring or direct Task needs this process.

## Reuse and verification

Reuse / Dependency Check: existing Operation/Workflow/Job owners, transaction
helpers, canonical work-event writer, content/Source gates, report reference
resolver and `PgUsageRepository.summarizeRunUsage` supply the mechanisms. Zod and
Drizzle are installed contract/schema tools. No scheduler, graph/state-machine
library, new retry engine or external dependency is needed for these domain
bindings. Schema is authored in `projectOperations.ts`; the generated
`0009_problem_engine.sql` migration adds the call binding columns without
changing any earlier migration or rewriting old IDs.

Real-PG identity, late-result, partial-artifact, permissions and preparation
recovery cases are in `researchProblemCallsDb.test.ts`; original acquisition and
synthesis retry fixtures additionally cover queue-to-intake continuity and
concurrent real Workflow Execution retry. Existing research, Source governance,
protocol and Inquiry consumer suites protect the retained execution chain.

Targeted repair coverage is in `researchOperationRepairDb.test.ts`: actual HTTP
metadata after withdrawal/retention, Stop, bounded pages/Thread denial, concurrent
continuations and durable aliases, canonical action identity, composite tenant
FKs and SQL-abort diagnostics. The web client covers metadata Stop and
exhaustive pagination.

## Problem workspace and page routing (P5)

Browser Research setup drafts and selected Workflow IDs use user-scoped keys.
The setup draft is also scoped by Project and the Workflow being edited.
The shared browser session residue policy clears both values on sign-out.

Research execution is embedded in the selected problem, not another five-stage
workbench. `POST /projects/:projectId/research/acquisitions` is the authenticated
human core command `research.acquisition.start`: manual origin comes from the
session actor (never from the body), the transport key is separate from the
body's domain request key, and it reuses the P3 acquisition service.
Omitted item/date limits stay omitted; the existing bounded default, approvals,
credential budget, Source authority and pipeline remain in force. Reading a page
never initializes an Area, queues acquisition, or adopts evidence.

`GET /projects/:projectId/inquiry/threads/:threadId/research-operations` pages
50 bound calls, gated by Project, full Thread and originating Run metadata
permissions. Each row uses the existing authorized Operation projection: full
progress/Workflow/partial/limit controls for full content readers, the P3 strict
metadata whitelist only on classified content dependency loss. No new metadata
exception is introduced. Withheld calls can still be stopped by an authorized
writer; result and egress remain fully gated. A running list polls reads every
five seconds; checkpoints are matched to their actual Operation.

On the Project Research records page, Refresh reads the selected tab. Runs
shows loading and read errors separately from an empty result, and commits
Operations, Workflows, Threads and Checkpoints from the same read. Same-project
refreshes and action readbacks keep existing rows mounted. A temporary Operations
read failure keeps the last batch visible with Retry. A failed supporting read
uses only the records available from the new batch. An Operations access refusal
clears the list, and changing Project or clearing the session discards the old
batch.
For the checklist, a missing Area is handled the same way on first load and
refresh.

Old page links preserve query context before navigation is reduced:

| Old page | Destination |
|---|---|
| `/research?research=new&thread=…`, `tab=focus` | `/inquiry?thread=…&section=research`; without Thread only the chooser |
| `/research?tab=standing` | `/inquiry?section=standing`: Project monitoring summary, no automatic creation |
| `/research?tab=reading\|checklist\|reports\|runs` | `/inquiry/records`, same tab, object IDs and filters |
| `/operations` | `/inquiry/records?tab=runs`, retaining `open` and other context |
| `/research/reports/:id` | Same report object route; return preserves explicit context |

Records remain Project-scoped, including unbound and cross-problem history;
no Thread is inferred from missing metadata. Reading and Sources monitoring
retain direct entries and require no FINER/Thread. Map, candidate review and
experiments retain their existing problem views. API `/research` routes are
unchanged. Source withdrawal can withhold complete synthesized results; the
metadata/status/Stop path remains, and content needs renewed authorization or
an explicitly requested new study. No partial synthesis is reconstructed.

The Runs tab and Focus Research workbench request only research operations. With a workflow selected, the Runs tab
requests checkpoints only for that workflow.

The records Reports tab uses `GET /research/report-page` (50 rows, explicit
cursor), not the exhaustive list. The optional workflow filter also scopes the
cursor and is applied before selecting a page. Bound report metadata and detail
reuse the same P3 call content gate; Area metadata also uses this repository,
so it cannot bypass withdrawal with a cached report title. Only classified
content dependency loss omits a report row; Thread/Run metadata gates are
applied in the query, and unexpected errors still fail. Operation metadata and
Stop remain the recovery path when report content is withheld. Independent nonproblem
reports keep their existing reference-resolution contract.

Bound call history is ordered by persisted creation time/ID descending, so the
latest admitted call (including the Thread's sole active call) is on the first
page. Cursors remain opaque Operation IDs within that same Project/Thread.
The Reading tab exposes the existing bounded material pagination and preserves
its bounded filter/Thread/Workflow context through Reader return links.
Project Pulse's bounded bound-call projection reuses the same authorized
Operation read; attention notices use only source-free bound-call metadata.

### Standing and report publication boundaries (P5 repair)

The Problems header's Monitoring overview mounts the existing Standing panel at
`section=standing`, with daily comparison budget, recent inflow, explicit advice
creation/dismissal and failed-batch retry. Project write authority and lifecycle
gate actions; read-only viewers retain the summary. This Project summary does
not select or create a problem and does not duplicate the Focus workbench.

Area initialization selects only unbound report candidates and retains their
existing report gate; an unreadable bound result cannot block creation of a
clean Area or fallback to an older legal unbound baseline. Idea-review
checkpoints use the same report call gate as report detail. Bound reports are never automatically copied into shared
Project Notes, including when the initiating author can read them: authorization
to read a result is not publication authorization. Materialization follows the
same rule. Independent nonproblem reports retain their domain publication behavior.
Research archives are system outputs, not independently published snapshots;
see [Artifacts](ARTIFACTS.md). Withdrawal leaves metadata/Stop recovery, never
cached report/idea text. Unexpected errors propagate instead of being treated
as content withdrawal.

Report/call page cursors are opaque existing IDs within the authorized page
scope. Malformed, unknown, cross-scope or inaccessible cursors return 422;
clients return a received cursor unchanged. Content-withheld calls retain valid
metadata cursors; reports require the complete content gate.

## Transitive input artifacts

Full call/result/report reads validate all originating input Artifact dependencies,
not only the immediate copied Artifact ACL. The shared Artifact gate uses a
bounded recursive PostgreSQL UNION (cycle deduplication, 201 identities to detect
the 200-distinct-Artifact limit), batches existing Project/Thread/Run metadata
predicates with provenance lookup, then uses the same canonical typed-reference
and Source content checks as a direct call read. Reference groups remain scoped
to the owning Project and at most 40 per query; no cached grant or new ACL exists.
A denied leaf withholds derived content, while the current call's own authorized
metadata and Stop retain their existing behavior. Malformed bindings/oversized
graphs fail with a reconciliation conflict, not successful partial synthesis.
The traversal is a read query, not another operation lifecycle or repair writer.

The gate on every Artifact read (`researchArtifactReadableSql`) looks only at
operations that record a research call, and tells `researchMetadataReadableSql`
so (`hasCall`): the rule for operations without a call is then not written into
a statement it could never decide.

Model egress is separate from human read entitlement. Result egress reuses the
same validated input-Artifact origin set and applies the existing per-operation
Source/target-owner egress policy once to each proven origin (deduplicated by
Operation identity). A readable leaf marked internal_only still refuses model
egress. This performs checks only; it creates no Run, spends no new budget and
does not invoke a provider. Unbound history retains its existing policy path.


## Cancellation operation adapter

The stage-3 pilot uses `researchCancelOperation.ts` as its registry adapter.
REST `/projects/:projectId/research/operations/:operationId/cancel` keeps its URL,
200 flat receipt and legacy error envelope; generic POST uses the typed outcome.
Agent calls keep current grants, Project binding, flat cancellation receipts and
Run action/refusal events. All three dispatch through the shared operation core
and the one existing cancellation service. Explicit-key response-loss retry
replays the original already_terminal value and enqueues no second Job. Fresh
keys retain the existing already-terminal success. No approval is required to
stop research; no production approval mapping is enabled by this pilot.

Cancellation compatibility refinements: after binding/checking the stable target,
core input normalization fills its resolved project_id; callers may omit it on
generic retry after REST without changing the fingerprint. Conflicting Project
hints are rejected before normalization, and Agent authority always comes from
the current stored Run Project. Missing, private and foreign targets return the
same Agent 404 without echoing the target or listing other objects. Discover ids
only through explicit `research.list_operations` / `inquiry.list_threads` reads,
which retain current Run, Project and content-access checks. Revoked Run action
grants return 403; object visibility refusals remain hidden 404. Policy denial
uses hidden 404 on the old REST URL too; its preliminary writer check retains
the old 403 error shape.

The stage-4 existence-equivalence regression is part of
[Operation core acceptance](OPERATION_CORE_ACCEPTANCE.md): target resolution
consults no row outside the actor Space. The same guide records real executor/
worker death, actual HTTP/file-bridge response loss, and old/new source cutover.


## Nested graph transaction ownership

Research pass start, operation reconciliation, checkpoint decision/resumption,
initial/history/report/incremental starts and post-processing reconciliation
prepare existing Project graph Run request sets before their Project/operation/
checkpoint/graph locks. Workflow reconciliation recognizes Research binding and
prepares the same Project set, including when entered by background settlement.
Pure draft/item-limit/pending-item updates retain their existing ordinary owners;
they do not acquire unrelated graph request keys.

The prepared transaction scope follows nested action handlers. New immutable Run
rows can be registered only by canonical Run insertion on that same scope; their
terminal writer verifies no linked request exists instead of taking a late key.
The existing active-pass branch settles its graph through the same Run writer.
Checkpoint state and resume/failure effects now share their true root transaction.
Existing human gates, actor/Thread responsibilities, provenance and Job writers
remain unchanged. No production approval mapping is enabled by these internal
changes; Evolution and full qualification evidence remain pending.

## Research workspace commands in the Project migration package

The first eight human API commands use OperationExecutor: `research.area.initialize`,
`research.checklist.create/update/delete`, `research.claim.link/update`,
`research.evidence_card.update`, `research.screening.configure`. Their original
REST URLs are thin adapters; generic POST and browser calls share canonical
ProjectResearchAreaService / ProjectResearchRepository writers and the same core
transaction, current Project/content authority, policy audit and ID-only receipt.
They are user-only, non-grantable and do not enable an approval mapping.

The key is admitted before sorted Projects and Source parent/child rows. Current
role/grant/resource binding is checked after waiting; scope growth conflicts
without a late Project lock. Claim reference read levels and Source card readable
levels retain their canonical predicates. Checklist deletion replay checks current
Project authority and never repeats deletion. Initialized-area inspection remains
available to existing Project readers without repairing missing notes. Mutable
content is fetched through current GET readers in the receipt Space; receipts
contain only object/Project/Space IDs. Card detail reads require the active Corpus
reference, current Source gate and mandatory cross-owner B11 audit.

Screening configuration still writes the criteria and existing rule snapshots
atomically. Note initialization stays on NoteWriter/outbox. Services joining a
single transaction client issue their own queries sequentially. Only explicit
ResearchWorkspaceMutationError validation sites are cacheable business failures;
unexpected Http422 remains internal with full rollback and no cached body.

This is 8 of the 32 baseline Research writes, not completion of the whole Research
or Project package. Execution calls, workflow actions and remaining Research
mutations retain their explicitly unmigrated inventory status until implemented.

Project-package continuation adds research.intake.limit, research.standing.dismiss
and research.standing.retry to the same human-only workspace core adapter. Limit
configuration uses the canonical Workflow writer; retry persists the existing
standing dispatch Job in the receipt/audit transaction and retains the original
pending/running/finished semantics. Dismiss does not require Source content access
that the original cleanup did not need, and caches no advice detail. Browser
standing controls refresh their existing parent status surface; limit editing
reads the exact receipt Workflow.

`research.intake.draft` and `research.workflow.stage.record` use the same core
under their retained PUT initial-intake and POST workflow-stage URLs. Drafts
retain the existing question, partial refinement JSON, source-channel references
and execution options; saving them grants no execution or Source authority.
Stage recording writes metadata only. Existing Workflow and Thread roots,
grants and optional same-Project Run references are locked and re-authorized
before the writer and on replay. Receipts never include question or Workflow
state; clients read the current authorized Workflow in the receipt Space.
Replaying a saved draft or recorded stage cannot overwrite later edits. Only
the known domain validation sites produce cached canonical 409/422 failures.
This closes 13/32 Research writes; the complete Project-package progress and
executed verification remain in the original P5 plan.

`research.question.assessment.confirm` adds one keyed confirmation intent under
the retained POST assessment/confirm URL. The canonical confirmation writer,
context version, assessment session and policy audit commit together under the
Project/Thread fences. Its receipt identifies the context version and Thread;
the browser reads the current authorized assessment and confirmation history in
the receipt Space and refuses to pair an older receipt with a newer framework.
Those GETs enforce current full Thread access and mandatory cross-owner content
audit, including after a prior confirmation succeeded.

`research.ask_ai` uses the same core on the retained POST ask-ai URL. Admission
atomically creates the private ProviderTask Run, its required existing Job, any
initial notebook content, the receipt and policy audit. Its stable target is the
requested Project/section; a reserved role held by an unreadable Note cannot be
replaced. The receipt contains queued execution metadata and IDs. The browser
submits one caller key and reports that work was queued; provider invocation and
Note publication remain owned by the existing ProviderTask worker.

Admission discovers and fences the actually copied Note, Source items, their
connections, derived Note Source provenance and parent Projects before checking
authority. It preserves the original readable excerpt tier, the shared daily
Research ceiling and canonical Source consent for the fixed provider destination.
The complete target Note audience must be allowed to read selected excerpts.
Mandatory content-read audit failure rolls admission back. The worker rechecks
current requester membership, Project state, frozen context visibility, provider
eligibility, Source consent and Note audience before invocation and again before
Note publication. The external provider call runs outside those transactions.
Revocation during model execution prevents publication; the canonical worker
records its ordinary failed result. No new execution or retry engine is added.

Reuse / Dependency Check: both additions reuse OperationExecutor, canonical
Research/Note writers, ProviderTask preparer/finalizer hooks, existing Job and Run
repositories, Source prompt-egress policy and content-access predicates. No new
dependency, execution engine or approval mapping is introduced. This closes
15/32 baseline Research writes before the snapshot continuation; the remaining execution/workflow entries remain
pending in the P5 inventory.

`research.report.snapshot` retains POST reports and admits one immutable report
execution through the core's prepared Run-terminal owner. The host discovers
the complete existing Research graph Run set and admits linked request/Proposal
transitions before Project, Corpus, Workflow and Thread locks. Nested graph
settlement uses that exact set; newly observed Runs conflict and roll back.
The canonical synthesis-only Workflow writer still owns the two-node graph,
private evidence matrix, coordinator/leaf Runs and required Agent Job. There is
no provider or filesystem work in the command transaction. Corpus scope growth
after waiting conflicts before any new child authority is admitted.

The requester needs current full Workflow and originating Thread access; the
snapshot selects only fully readable Source material. Mandatory context and
matrix-content read audit is part of admission, with an uncached safe 503 on
failure. Coordinator and child Runs are private. That Run visibility is frozen
in the Workflow Execution contract, and recovery applies the frozen value when
scheduling later children. Missing values preserve the existing legacy default;
invalid frozen values fail closed. Operation detail reads recheck the snapshot's
current Workflow/Thread and frozen Source dependencies. Operation lists filter
snapshots whose originating Workflow is hidden, preventing copied private
questions from escaping through unbound Operation progress. The browser reads
the exact queued Operation in the receipt Space after one keyed submission.
This closes 16/32 baseline Research writes; other entries remain pending.

Strategy lists fetch provider plans and attempt summaries in batches. Each plan
retains its recent attempts, the selected attempt, the latest observed attempt,
and the full attempt count.

### Query strategy human commands

The retained strategy `materialize` and `activate` POSTs use keyed, strict
`research.strategy.materialize` / `research.strategy.activate` registrations.
Both remain human-only and non-grantable, with no approval mapping. Their
canonical Materializer/Activation services join the core transaction: Source,
Search Spec, binding, schedule, activation and Workflow changes commit with the
mandatory Source-management/binding policy audit and transport receipt.

Admission discovers context provenance (including inherited contexts and
Threads), same-context strategy/selection history, affected Workflows, Source
parents, channels and all consuming Project bindings. Source release supplies
sorted Project/audience/person/Folder/root/grant fencing; the owner locks context
and strategy identities before Source children and rechecks discovered scope.
Only the destination Project requires writer access; other referenced Projects
retain read checks. Source management uses current non-oversight authority.
Replay repeats current admission and releases the original receipt without
activating an old strategy over a later choice. Withdrawn Source parents withhold
receipts. Provider evaluation/retry retain their existing routes and are not
qualified by these two DB-only command registrations.

Reuse / Dependency Check: existing OperationExecutor, formal route adapter,
Source release locks, canonical Materializer/Activation/Source/Project writers,
PolicyGateway and installed Zod provide the mechanisms. No new dependency,
execution engine, schema or Memory writer is introduced. Focused real-PG coverage
is in `researchStrategyOperationsDb.test.ts`; protocol and typed-client tests
cover both strict keyed entry points.

### Query-evaluation Job owner

`research/evaluationJob.ts` owns the shared evaluate/provider-retry Job handler
and the caller-transaction `requestRunJob` / `auditRunJob` admission helpers.
`server/src/composition/jobHandlers.ts` registers the handler for the canonical
jobs worker. The core Job type catalog uses the same registration and exposes
its name before plugin contributions. `server/src/composition/operationRegistrations.ts`
collects `research.strategy.evaluate` / `.retry` from `evaluationOperations.ts`
into the executor shared by HTTP, CLI and Agent dispatch for that configuration.
Their retained REST entries
(`POST /api/v1/research/query-strategies/evaluate` and
`.../:strategyId/providers/:providerKey/retry`) use keyed OperationExecutor
admission with domain authorization first and answer `202` with a content-free
`ResearchQueryEvaluationAcceptedJobSchema` receipt (`job_id`, nullable `run_id`,
`strategy_id`, `queued`/`running`/`succeeded`). Evaluate first reuses a matching
active or completed business intent for the same context version, otherwise
creates a planning strategy in the same transaction; receipt replay reruns
current strategy admission. No provider I/O happens at admission.

`GET /api/v1/research/query-evaluations/:jobId` (`readEvaluationResult`, `private,
no-store`) is the authorized result read. Only the Job's own requesting person in
its Space can read it; the read re-admits the strategy under current
context/Project/Source authority, records the execution audit and rechecks the
intent hash. Status is `queued`, `running`, `succeeded`, `failed` or
`cancelled`; the typed strategy result is released only for a completed Job.
Refused or foreign reads answer 404. A read that raced the worker's final commit
answers the narrow settling 409 described below. Askthink and Context Ops remain separate
outstanding entries.

The private owner reuses Jobs, `lockCurrentJobClaim`, `withJobEffectAuthority`,
`withRunTerminalOwner`, bounded ProviderTasks and `admitStrategy`; it adds no
queue, lifecycle table, dependency, approval mapping or memory writer. Its
request-local `evaluationWrites` journal delegates computation to the existing
adaptive orchestrator and applies ordered writes through `ResearchQueryRepository`
only in the final transaction. Reserved attempt UUIDs preserve the exact selected
attempt references; no attempt/selection is published before that commit.
Single-attempt mode turns every provider preview error and a failed
additional preview check of the chosen query into a Job failure, raised only once
every concurrently evaluated provider settles, so a failed Job
flushes nothing, including a retry's plan reset: the earlier committed status
and selection stay.
Current context/version, Project/Source authority and the trusted worker claim
are checked at admission, each physical send and settlement. Strategy writes,
execution audit, model Run terminal (when present) and exact Job result commit
together. The handler records a safe replacement marker only for a current owned
failure with no admitted send; a started unknown send never authorizes a replacement.
Pure heuristic planning/Source preview creates no fabricated model Run. Actual
model planning binds the admitted Run to the bounded task's canonical attempt,
Delivery and snapshot; the owner refuses a changed attempt. That Job type is
Run-backed in the queue: public `job.cancel` of a pending/claimed Job, queue
cancel, final queue failure and exhausted reclaim end its Run in the Job's
transaction; an owned handler failure fails its bounded Run with the Job. Worker
gates and failure settlement lock the Run row before the Job claim, the
canceller's order, so a canceller holding the Run never deadlocks with a waiting
worker.

`admitStrategy` first tries (never waits for) the person's Source
monitor-creation advisory key. Admission that creates nothing — the result
GET (still at write-level ACL and audit), strategy list/attempt GETs and the
worker gate — takes it shared. That only stops the key itself from refusing a
read or a worker of the same person; it neither serializes them nor makes them
mutually exclusive. They still wait on the same admission row locks (no
transaction holds them across a send), and admission discovers its closure
before those locks and rechecks it after. Operation admission and Source
monitor creators keep the key exclusive, and a creator holding it still
refuses both readers and the worker gate before any send. In the other
direction, while a shared holder's transaction is open, exclusive tries
(Operation admission, composed creators) answer 409 at once, and only a root
creator that waits for the key queues behind that holder until it ends.

A read can therefore discover the old attempts/selections, wait on the Project
or plan rows held by the worker's final transaction, and recheck after that
settlement committed. Any closure difference stays a conflict: nothing is
released. Shape alone does not attribute a difference to the formal Job:
monitoring adaptation and other writers can append completed attempts, including
failures carrying `error_class`, and reselect one. The difference must first
have the shape a successful Job flush writes (a failed Job flushes none) —
attempts added and none removed, every added attempt carrying its `completed_at`
completion marker and its plan selected onto an added attempt, no selection
removed or newly pointing at an earlier attempt, every other closure set
identical — and the full Project, Thread, Workflow, Source ACL and Source policy
must still admit the person on those unchanged authority rows. The result GET
then attributes it to its own Job through the persisted receipt that the
worker commits in the flush transaction: that Job was not `completed` when the
read began, is `completed` now with the same intent, and its stored strategy
result newly holds exactly the added attempts, every receipt attempt is
present, and every changed selection is the receipt's and still stands. Only
then does it answer 409 with `code: "research_evaluation_settling"`. Any write
outside that receipt, a Job completed before the read, or another Job's
settlement keeps the generic `operation_conflict`, as do all other callers. The Web `waitEvaluation`
poll rereads the same Job's result GET on that code only, at most three times
within its deadline; other conflicts, refusals and lost reads end the wait,
and it never resends the evaluation POST. Strategy list and attempt GETs still
answer the generic conflict in that window.

Recovery after cancellation follows the daily-report rule in
[activity](../modules/activity.md): a cancelled Job that never started dispatch
may be replaced. The handler's first write records `source_dispatch` only while
`result_json` is null, under its claim, before any send can be admitted, so the
queue's status-guarded `cancelJob` statement adds `research_evaluation_retry_safe`
only to a `research_query_evaluation` Job whose `result_json` is still null. The
exhausted-reclaim terminal update (`reclaimStuckJobs`, under the same Run-then-Job
locks) does the same: a worker that died after claiming its one attempt but before
that first write leaves a `failed` Job with the marker and its Run
`run_abandoned`; the old worker, having lost its claim, sends and writes nothing.
A `cancelled` Job with SQL-null `result_json` is also replaceable: only a
cancellation committed before `cancelJob` wrote the marker leaves that shape, and
every handler version records dispatch first and no writer clears it. The
predicate is evaluated in SQL (`result_json IS NULL`), because the driver returns
SQL NULL and a JSONB `null` alike as JavaScript `null`; a JSONB `null` result is
not that proof and stays unknown. A `failed`
Job left null by that era's reclaim or by a worker failure outside the handler is
not inferred and stays refused. A fresh key for the same context and input then
admits one new Job (and Run when model-planned); the original key replays its
original receipt, and an active replacement is reused. A Job cancelled or reclaimed
after dispatch was recorded, or with an admitted send (`effect_started`), gets no
marker: its outcome is unknown and a fresh key within its scope is refused with 409.

A replaced predecessor's model Run does not outlive it. Before the queue ended
this Job type's Run with it, `cancelJob` wrote only the Job, so a legacy
cancellation can pair a `cancelled` SQL-null Job with a model Run still
`queued`. Admitting the replacement (`endReplacedRun`, in the same transaction)
locks that Run row, then rechecks the predecessor Job row under lock — the
queue canceller's and worker gate's Run-then-Job order — and ends the Run
`cancelled` (`run_cancelled`) through `withRunTerminalOwner` and
`markRunTerminal`, as the queue cancel now does. Only the Run in the
predecessor's `run_id` is touched, and only when it is provably that Job's (same
owner, Project, ProviderTask and the `research` route hint naming its strategy)
and unstarted (`queued`, no start time or ledger reference). A Run already
`cancelled` or `failed` needs nothing. Any other Run — started, `cancelling`,
completed, missing or foreign — is not proof that no work ran: it is left
untouched and the fresh key is refused with 409. A rollback of the admission
restores the queued Run; the original key's replay, reuse of an active
replacement and the intent's busy refusal for a concurrent fresh key are
unchanged, so the Run is ended at most once and nothing is resent.

That scope is the predecessor lookup in `requestRunJob`, for the same person and
context version: Jobs of the same kind and provider in any status, every active
Job, and every `failed`/`cancelled` Job with `effect_started`. An unknown Job
without `effect_started` therefore refuses only the same kind and provider; a
different input of that kind and provider meets the full input comparison. A
`completed` Job in the scope refuses a fresh key for its own strategy (already
completed; do not resend, or 409 for another input), so a strategy's provider is
retried successfully at most once per person and context version. A `completed`
Job of another strategy is that strategy's finished work and does not refuse: a
different strategy's retry or evaluation is an independent request. Active and
unknown Jobs in the scope are considered first, then a `completed` Job of the
requested strategy, then any replaceable or other-strategy completed one;
`created_at` orders only within each of those three groups. It is written from
the application clock, so a safe old Job stamped after its replacement still cannot
hide an active replacement (reused, or 409 for another strategy or input), one
that started a send (409) or a completed one of the same strategy (409); nor can
another strategy's later completion hide the requested strategy's own (409).

`ResearchQueryEvaluationAcceptedJobSchema` is the accepted Job receipt above,
including a nullable Run for work that uses no model. The orchestrator's explicit `singleAttempt`
option passes through PreviewGateway and model invocation: it forbids implicit
preview retry, key rotation, provider/task fallback and structured-output
correction sends. Provider failures propagate instead of selecting an earlier
fallback; the first failure in provider plan order propagates, closing the Job credential, only after
every provider's evaluation settles, and the other providers are not cancelled,
so they may still send their remaining previews and additional preview check. Other callers retain their existing retry/adaptation behavior. These
semantics have real-PG owner, formal-route and scripted HTTP coverage in
`researchEvaluationJobDb.test.ts`.
