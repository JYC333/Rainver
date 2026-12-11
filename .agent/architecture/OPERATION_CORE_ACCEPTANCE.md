# Operation core acceptance

The matrix maps operation core invariants to executable checks. The accepted
constraints are in [ADR 0028](../decisions/0028-operation-execution-core.md)
and the [execution contract](OPERATION_EXECUTION_CONTRACT.md). Candidate reviews
and historical test runs are available in Git history.

## Historical verification index

The pre-cleanup guide at `b20bbae17` contains the dated results and their scope.
Use `git show b20bbae17:.agent/architecture/OPERATION_CORE_ACCEPTANCE.md` to read it.

- **Recorded local verification, 2026-11-05.** Stage 4 working tree on
  `2edce778`: 548 server files and 6311 tests passed, with one file and five
  opt-in smoke tests skipped. All nine Operation Core fault cases passed.
- **Test-failure investigation and gate on `2d129e17` + repair.** Task Detail
  Chromium timed out against a missing or stale Web build. After adding the
  startup build check and rebuilding Web, it passed alone and during the full
  server run. The full Server, Host daemon and Web gates each exited 1,
  respectively on a Source Goals assertion and budget overruns, test timeouts,
  and the import budget. Only targeted tests reran after the Source Goals fix.

## Program closeout

The Operation Core implementation program is complete within its accepted
scope. The execution contract and System Actions guide own P1. The
[plugin platform contract and acceptance](OFFICIAL_OPTIONAL_MODULES.md#operation-platform-acceptance)
owns P2, including the later invocation-role correction. P0 and P4 are
documented in [ADR 0031](../decisions/0031-runtime-database-roles.md) and
[ADR 0030](../decisions/0030-plugin-agent-data-access.md). Instance activation
and unsupported sensitive-read paths remain in the
[deferred register](../tasks/deferred-register.md). P5 and P7 closeout evidence
is below. Applications product follow-ups and conditional plugin platform
extensions have independent plans.

## P5 closeout

As of 2026-11-14, P5 is complete within its core-module migration scope.
Original delivery remains **23 / 41 / 26 = 90**; Activity upload adds one
separate correction and the account/daemon workspace follow-up adds four.
Verified dev landings are `8283ccece4ee0203ea16053414548c9fee30454a`
and `b09de48bc2649f0426fd3439d2f1ff52ca9e5ac0`. These are historical P5
landings. The current inventory is in [System Actions](SYSTEM_ACTIONS.md).

| Completion condition | Final evidence / disposition |
|---|---|
| No P5 legacy writes | Actual inventory: 630 = 575 core + 15 P4 legacy + 40 exempt. The remaining entries are Diary (2) and Finance (13); P4 is excluded. |
| Whole-batch independent review | Earlier 23/41 batches retained their accepted reviews; full third-26 Claude/Antigravity review followed by targeted repair reviews closed ContextOps closure capacity/sealed-plan issues and upload terminal input retention. Final four-entry correction also passed independent Claude/Antigravity static reviews, P1/P2 zero. Reviewers did not independently rerun implementation tests. |
| Exemption owner review | Remaining 40 = auth21 + pending conversation media2 + Host10 + subscription credential input1 + Run tool transport1 + internal5. Auth/credential channels own secret/session lifecycles; media is pending/unclaimed staging only; interactive relays do not retain replayable secrets. Host outputs use attempt-bound transactional ownership and deduplication. Run tool transport delegates to the admitted action owner. Policy is the decision/audit owner; internal Run execution uses existing Run authority/execution locks; deployment callbacks consume already admitted Jobs with event deduplication. These are protocol-owner exemptions, not claims of zero persistence. Admin enable/disable and daemon workspace create/remove were removed from exemption. |
| Stateful GET review | Saved-item processing and Source Goal GET no longer cancel/settle/reconcile or persist cleanup. Existing Run finalizer, scheduler and retention owners retain those duties. Folder/Run file release and live credential streams retain their explicit access/audit or authentication lifecycle boundaries, not a pure-query claim. |
| Executable evidence | Prior family evidence remains attributed to its recorded candidates. Final four-entry prepared landing: Node24 protocol/server/daemon/web typechecks, five workspace dependency builds, server routes19/contracts16/guides8/hygiene12, mandatory real-PG17, protocol2/daemon3/web2 passed. Earlier sandbox PG skips and setup failures are not passes; the mandatory shared-test-PG rerun passed. |
| Canonical boundaries | Memory canonical applier/provenance, frozen production linked mappings, current-authority replay, mandatory atomic audit/receipt/domain effects and existing Job/Run effect ownership remain; no P4/schema migration or second execution engine is implied. |

**Explicit scope limits accepted for P5 closeout:** focused affected checks are
the plan's acceptance method; full server/web, 18-browser, stress/fault-process,
live provider/Host and production deployment acceptance were not rerun or
claimed. They are not hidden passing checks or newly imposed P5 blockers.
Upload normal terminal/cancel/reclaim paths clear private input. If the database
is unavailable or a process dies before trustworthy cleanup/terminal state,
private bytes or an unreachable file can remain; uncertain ownership is never
resolved by blind deletion or resend. This documented conservative residue is
accepted for this bounded migration; no scavenger or backup-history rewrite is
part of P5. Further lifecycle work requires its own scope. P5 completion does
not authorize deployment or assert all forty protocol implementations are free
of every possible defect.

## P7 closeout

Diary and Finance shipped as operation-manifest packages with existing pages
wired to scoped Web operations. Their legacy routes and descriptors were
removed. The packages retain their ids and existing enablement scopes.
Diary is user-scoped, with human save/delete and Agent append through a reviewed
Proposal. Finance is Space-scoped, with owner filtering and separate import
and posting operations. See the [package contracts](OFFICIAL_OPTIONAL_MODULES.md#diary-package).

The migration landed on dev at `aeb85954` and was included in master at
`1af12fd38`. The unused legacy table copy was removed at `d1591b6d`; the
installer creates the package schema and retains existing migration journals.
The read-only inspection of `rainver-test` found the new schemas and no old
Diary or Finance public tables. The page redesign remains deferred.

The P7 landing passed 303 targeted server and 67 Web tests, Server and Web
typechecks, and the Web build. The legacy copy removal passed 131 targeted
server checks. Finance's test schema cleanup passed 78 targeted checks.
These are repository checks and do not establish production deployment.

## Executable matrix

Run from `server/` with Node 24 and `REQUIRE_TEST_POSTGRES=true`. Use the shared
`useTestDatabase` fixture, never product connections or another test container.
`pnpm exec vitest run test/operationFaultsDb.test.ts test/operationExecutorDb.test.ts`
runs the new core fault/transaction cases. `buildServerDist` rebuilds actual
server artifacts once per test run with the existing shared build lock.

| Promise | Permanent executable evidence | Scope/result |
|---|---|---|
| Actor identity, current grants, isolation | operationExecutorDb: same Agent/key with different instructing persons; revoked success replay; operationContracts immediate seven-origin mapping; runLineageDb root, delegation/continuation verification; projectResearchOperationCancelDb old grants and current authority | No identity substitution or new grants. Production cancellation is Run-bound; separate Runs/audiences have separate scopes. No generic Room-content operation has been enabled. |
| Same key, conflicting input, version change, redaction | operationExecutorDb: version advances then successful replay, concurrent 409, changed input/unsupported version, redacted receipt 410 | No durable executing row or repeat effect; archived/missing results never substitute for current authority. |
| Transaction/mandatory audit/output/Job | operationExecutorDb invalid output, audit trigger refusal, required Job failure, business savepoint, pool/COMMIT/ABORT escapes, actual note writer savepoints | Real PostgreSQL rollback, not mocked SQL. Required Jobs commit with the cancellation state. |
| Process dies before COMMIT | operationFaultsDb: pause actual Job INSERT in PG, observe backend, SIGKILL HTTP server, observe connection exit/rollback, retry same key | Status/version, Job, decision and request roll back. No in-progress tombstone. A dead process cannot append a post-rollback audit; the retry is a new audited admission. |
| Connection dies before COMMIT | operationFaultsDb: pg_terminate_backend during real enqueue | Typed retryable 503, server survives, no partial status/request; retry commits once. Checked-out Client error events cannot crash the process; query failures still propagate. |
| COMMIT succeeds but response disappears | operationFaultsDb: hold actual onSend after commit then SIGKILL; PG TCP relay withholds actual CommandComplete(COMMIT) from pg then either kills the server process or drops only the PG connection while the server survives | Retry resolves the durable key. No second Job/write, failed state, or duplicate failure audit. The relay passes real authentication/SQL bytes, not a fake database. |
| Worker discovery/recovery | operationFaultsDb: committed pending Job, actual startJobsWorker loop/registry/queue and cancellation handler; SIGKILL worker after effect before settlement, reclaimStuckJobs, new process claims/completes | Screening batch effect happens once; retry reports zero repeated effects, job attempt 2 completes. The canonical stale-claim sweep uses an explicit test clock/threshold; production timing is unchanged. Existing projectResearchOperationCancelJobDb covers Runs, backfills, checkpoints and Workflow executions. No new worker/scheduler is implemented. |
| Host WebSocket, local bridge keys and response loss | runToolSurfaceRoutesDb drives the real CLI through an authenticated Host socket with real PostgreSQL. operationFaultsDb kills the local bridge after commit before response, then retries with the same explicit key. | One Job and the original Agent receipt. Expired identities reject a replay. The daemon settles disconnected requests without resending them. |
| Canonical approval, races, failures | operationExecutorDb: actual PgProposalApplyService/registry/hook integration; accept vs accept/reject try-lock, accepted retry, reject, expiry vs cleanup reservation, precondition/mapping/version drift, missing mapping/revoked authority, accepted-without-result inconsistency, output/audit failure and independent denial recovery | Test registrations only. Business/result/Proposal/audit share one transaction. Direct supersession fixture uses the same key→Proposal→request reservation and same-transaction reconcile; rollback keeps both pending. |
| Query readonly, policy, Source/audience, B11 | operationExecutorDb readonly write refusal; independent policy denial; Source canonical egress gate withdrawal, visibility narrowing, required B11 failure and same-owner exclusion; two concurrent queries with every slot of a two-connection data pool held | No business/progress mutation or unchecked content release. Host-only audit capacity is independent of the data pool. Production queries include the metadata catalog and Source backfill preview; content tests are controlled registrations. |
| Existing errors/consumer compatibility | projectResearchOperationCancelDb REST↔generic omitted-project normalization, 409/422/404, receipts and Job rollback; agentIdDiscoveryReadsDb real Agent discovery with grant/Project/private/Space controls; operationRoutes exact inventory | Old URL/flat success receipt and Agent lifecycle retained. REST writer preflight keeps 403; policy denial inside core uses hidden 404 (documented compatibility exception). |
| Old/new server/schema | operationFaultsDb compiles actual pre-core `95d61d90` source and serves its real REST route against the additive migrated fixture, interleaving old/new calls and Job effects | Requires reachable Git history (CI fetch-depth 0); missing basis fails, never silently skips. Compiles against protocol declarations from the same historical revision; external dependencies and runtime workspace packages remain installed versions, not an old deployment image/old dependency lock. No product migration/rollback was performed. |
| Legacy invalid material attempts | sourceGoalsDb selected `corrects invalid schema`, `existing links use the same granted material`, `collect grants only`; full existing suite | Legacy invalidInputExecutor remains authoritative for its bounded attempts/failed records. New core schema rejection runs no domain executor. |
| Retention/inconsistency | operationExecutorDb seven-day terminal retention, actionable pending preservation, expiry, missing Proposal evidence, redaction, independent terminal/pending/anomaly budgets | Corrupt pending evidence remains visible to scheduler health and cannot starve terminal cleanup. |

## Space equivalence, not a cross-Space existence oracle

Cancellation target resolution checks only the actor's Space. An existing UUID
in another Space and a random absent UUID produce the same Agent status, code
and fixed unavailable message (apart from request correlation ids), with no
target echo or inline list. `agentIdDiscoveryReadsDb` checks this equivalence,
private/foreign targets, explicit authorized discovery, and grant revocation
against real rows. Only explicit `research.list_operations` and
`inquiry.list_threads` reads return canonical visible objects, under current
Run/Project/content gates. Revoked Run action grants return 403; hidden objects
retain 404. No other-Space row is read.

## Approval enablement boundary: eight legacy writer families

The cancellation pilot has no approval gate; no actual approval-bearing business
operation is necessary to this pilot. The accepted Plan 1 baseline contained
`system.actions.list` and `research.cancel_acquisition`; neither has an approval
mapping. Later registrations, including the user-only collaboration participant
command, are documented in SYSTEM_ACTIONS. The dynamic production test attempts every legacy registry
entry with a Proposal type and proves generic writes fail closed (404).
Canonical engine fixture acceptance is not production family enablement.

| Legacy owner | Current production condition / later obligation |
|---|---|
| proposals/applyService.ts | DB decision/recursive Source cascade now joins sorted-key atomic transitions; advance-grant and external code-patch rollback refuse linked requests. External owners and proposal-type effect closure still block production mapping. |
| projects/projectDefinitionProposalService.ts | Direct replacement atomically supersedes linked requests; frozen Brief edits use the shared payload revision port. |
| projects/monitoring/service.ts | Scope/details replacement now atomically supersedes linked requests; public command/Source approval mapping remains disabled. |
| memory/proposalRepository.ts | Linked pending revision supersedes the old draft/request and returns a fresh review; active Memory remains canonical B10 only. |
| plans/repository.ts | Review supersession and Pool-owned root reconciliation admit linked requests before domain locks; nested checkpoint Proposal owners now admit the combined request/Run closure (see [the execution contract](OPERATION_EXECUTION_CONTRACT.md)). |
| runs/repository.ts | Independent recovery/publication and prepared-root owners use the shared transitions. Composed Proposal/Research and direct coordinator/Room owners still block full qualification. |
| importedSessions/extraction.ts | Linked Brief merge creates a fresh frozen review and atomically supersedes the old request with read marks. |
| skills/proposalApplier.ts | Complete package sibling request set is admitted before package locks; original human/risk/uniqueness gates retained. |

Before any affected production mapping is enabled, migrate its complete writer/
effect closure with the same key order and same-transaction request transitions.
No internal assertion, this document, or test-only mapping permits bypassing that
work. The [deferred register](../tasks/deferred-register.md) tracks approval enablement.

## Verification limits

The core fault tests require real PG and child processes; they have no fake-DB
fallback and no conditional skip when REQUIRE_TEST_POSTGRES=true. Existing OS/
provider smoke skips in the full suites remain separate environmental acceptance,
not counted as passes. Native cgroup/Host provider termination is exercised by
its owning existing smoke path, not manufactured by the operation tests.

Live rollout, product-data migrations, full old release images/dependency-lock
combinations, multi-node deployment and production rollback remain unperformed
and unauthorized. The historical source test establishes local additive-schema
compatibility; it does not claim deployed mixed-version safety for every module.

When shared PostgreSQL is unavailable, `useTestDatabase` marks individual
optional tests as skipped. With `REQUIRE_TEST_POSTGRES=true`, global setup
fails instead. Keep setup and teardown guarded for the optional run and use
the fixture's skips so unavailable infrastructure remains visible.

## P5 action-grant family

`actionGrantOperationDb` covers strict input, REST/generic keyed replay,
contended writers, live owner authority, Agent refusal and atomic rollback.
`operationExecutorDb` and `operationRoutes` cover registration and
`runToolGroup` exercises rollback and audit recovery during authorization
request decisions. See the [policy guide](../modules/policy.md#action-approval-grant-commands).

## P5 Project operation commands

`projectOperationCommandsDb` covers draft/receipt validation, replay,
content visibility, archive refusal, authority and audit/result rollback.
`projectResearchOperationCancelDb` covers the shared stop transaction and its
required Job. See [Project operations](PROJECTS.md#project-operations).

## P5 Project Board subfamily

`boardAgentActionsDb` and `projectBoardColumnsDb` cover exact placement,
scoped replay, revision checks, WIP hints, rollback and Agent authority.
`taskMergesDb` covers required merge Job rollback and the Web Board tests
cover optimistic rollback and post-save reads. See the
[Task Board model](TASK_BOARD_MODEL.md#core-project-board-configuration-and-exact-placement).
