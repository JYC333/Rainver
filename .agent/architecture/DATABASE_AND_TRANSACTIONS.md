# Database and Transactions

The reviewed operation-core contract is recorded in
[ADR 0028](../decisions/0028-operation-execution-core.md). The current opt-in
implementation is described below; unmigrated paths keep their existing behavior.

## Read authority at server entry points

HTTP, worker and standalone operation assembly bind the same domain read
authority to their main and reserved audit pools. Each checkout inherits its
pool's immutable binding. A host operation port, a session-bound advisory
connection and the Gmail release deadline wrapper explicitly carry that
binding to their derived queryable. The checks execute through that queryable
with the caller's transaction, lock order and oversight options. Plugin
executors receive the existing scoped PluginDb API.

Run, Artifact, report, Source lineage and cross-Space reads use the owning
gate through this binding. Core data tool descriptions remain available
independently of live availability and consent checks. An entry that lacks a
required gate fails closed. Embedded hosts and real PostgreSQL fixtures can
compose a supplied pool with `composeDatabaseReadAuthority`, or a standalone
queryable with `composeDatabaseReadPort`.

## Transaction Helper Pattern

`withTransaction` (`server/src/db/tx.ts`) owns transaction control for
server repositories: `BEGIN`, `COMMIT`, rollback on error, and client release.

- Wraps an existing `pg` pool/client boundary.
- Does **not** provide generic query methods.
- Keeps transaction ownership visible at service/repository call sites.

Repositories and stores still own domain queries and row construction. The
transaction helper owns only transaction control.

`withQueryableTransaction` (`server/src/modules/routeUtils/common.ts`) accepts
either a pool or an already checked-out `pg` `PoolClient`. It first recognizes an active host-branded operation port, then identifies a
legacy checked-out client by its `release()` method; `pg` clients also expose `connect()`
on their prototype, so `connect` alone is not a valid Pool discriminator.
Existing clients join the caller's transaction without issuing a nested
`BEGIN`/`COMMIT`. A checked-out client must already own an explicit
`BEGIN`; merely checking it out is not a transaction. Proposal insertion and
transition ports recognize the existing core brand, and otherwise verify a
stable real transaction id across two statements before using transaction
advisory gates. They never start or commit a transaction on behalf of a raw
client, cache a previous transaction lifetime, or nest a COMMIT. Pool callers
retain the existing short-transaction owner. Code given a checked-out Client must await each query before
starting the next; `Promise.all` of queries on that Client queues them concurrently
and triggers the pg@9 deprecation warning.

`boundStatements` applies transaction-local PostgreSQL lock and statement
timeouts on the owning client and reduces both to the remaining budget.
It preserves the client's identity for commit guards and restores its query
method before commit or rollback. The clock includes pool wait, though it
cannot interrupt connection acquisition or a commit in flight. These checks run
when a statement is sent. For a caller that stops sending, a transaction-local
`idle_in_transaction_session_timeout` (the time left plus one second) has
PostgreSQL end the session and release its locks; the pool discards the
connection. The operation core installs the limits before creating the port:
`room.message.send` (lock 1 s, statement 3 s, total 5 s) and `run.stop`
(5 s, 5 s, 10 s). Personal sends, queued personal releases and the WeChat reply
transaction share `withPersonalSendTransaction` (2 s, 5 s, 10 s). A send or stop
past a bound rolls back with its receipt and answers a retryable 503, and the
same key or request id runs it again. A release Job is deferred without spending
an attempt. An optional step of a bounded call takes `withStatementBudget` inside
its savepoint: past its share only that step fails, what it had queued is refused,
and the call keeps its own bounds. The Project context a Room send reads for the
Agent uses it (1 s per read), so a slow reminder never fails the message.
History tools and resume checks use their own budgets. Optional Note
recall can recover a lock refusal at its savepoint during bind. Queued Room
releases and the after-commit stop are not bounded this way; their durable Jobs
recover them.

Every canonical pool in `db/pool.ts`, and the dedicated lock connections made
from its options, also starts its sessions with
`idle_in_transaction_session_timeout=300000`. It is a backstop for a lost
continuation, set per connection and never on the instance. It does not limit
running statements, idle sessions or session advisory locks.
They also set `client_connection_check_interval=1000`: PostgreSQL stops a running
statement within about a second of its client disconnecting, instead of finishing
it for nobody after a server restart. `withAbandonableRead` builds on that for one
HTTP read: the requester leaving closes the read's connection. The conversation's
unfinished-changes read uses it.
`isTransientDatabaseError` and `isDatabaseConnectionError` (`db/postgresErrors.ts`)
are the one classification of passing database faults, including pool
acquisition timeouts, which carry no SQLSTATE.

On `room.message.send`, `roomSendTransaction` sends checked parameterized
SELECT, WITH, INSERT and UPDATE statements of 256 to 16,384 characters to
`pg` as named statements. Each physical connection can retain up to 96
distinct send statements. Additional shapes run unnamed. Only SQL text
determines the name. Each execution supplies current parameters and runs
the normal authorization, SQL guard and timing checks on the same client.
No results or permission decisions are reused. A new connection starts cold.

Services an operation core may call take a `Queryable` and open their
transactions through `withQueryableTransaction` (Agent, Room, Room roster/
discussion/queue, Agent group and conversation execution-context services do),
so a Pool caller keeps its own short transaction and a core caller is joined.
A worker-only step that genuinely needs its own per-item transactions (turn
boundary admission, group lifecycle projection, quota-held dispatch) asks for
`independentPool(db, purpose)`, which fails closed on a client or core port
instead of joining the caller or opening a second connection.

Operation resolution may read the existing host-authored invocation port (request id and validated command key) to discover that request's cached output roots before domain locks. The key never enters the business DTO or grants authority; resolved authority/targets still determine its request scope and fingerprint. Capture relocation uses this for current cross-Space replay checks.

The named person-scoped `capture.file` registration separates storage from
authority: core resolves the person's actual owned Personal Space for receipt
and policy rows while its actor remains the verified person. No request-Space
membership authorizes the transfer. The canonical filing owner discovers and
locks Project/audience -> person/membership -> content/grant closure before
rechecking source ownership and destination writer authority. Its Queryable
service joins the branded transaction, so Note/provenance, capture state, audit
and receipt roll back together. Successful receipt replay repeats current domain
admission before output is released. This is a closed human-only exception,
without approval mapping, plugin enablement or a new memory writer.

## Prepared Run terminal owners

`withRunTerminalOwner` reuses `withQueryableTransaction`, the existing operation
transaction brand, P1 transition admission and `withPolicyAuditRecovery`. For a
Pool root it discovers the entire Run set before domain locks, admits every
linked request key in canonical order and binds the exact admitted set to an
expiring transaction object. Children assert membership through that object;
there is no caller-supplied readiness flag, nested commit or late key acquisition.
A newly observed Run conflicts and rolls back the owner. Request transitions
finish only after the domain/required Job work; failed mandatory audits use the
existing recovery after rollback/release. Raw or branded composed clients join
their existing transaction and retain linked refusal unless their actual parent
prepared that same port. This is not approval mapping authority.

Core commands declare a purpose-specific `runTerminalOwner.discover` when their
canonical service may retire or reconcile Runs. After reserving a new request,
the executor prepares that same owner with its raw transaction client and branded
domain port, before domain admission locks. The host identity must match; a child
port cannot prepare itself. Cached replay skips preparation. The executor finishes
linked transitions after domain/output/request validation and closes the owner on
every exit; audit recovery runs after rollback and release. Project update/archive
and Research report snapshots reuse this seam. Scope growth returns a conflict;
the caller may explicitly retry with a freshly discovered set.

## Transaction Ownership Rules

- API routes may open or receive a transaction helper, but must not scatter
  commits across unrelated operations.
- Workflow/service layer owns commit for multi-object workflows.
- Repository/store helpers may query and write, but must not commit unless
  explicitly documented as a standalone operation.
- Low-level helpers must not commit invisibly when used by proposal apply, run execution, job terminal state, or Project Folder lifecycle workflows.
- `commit()` should appear only in approved transaction-owner modules or explicit standalone operations.
- `rollback()` belongs at workflow boundaries and failed transaction recovery
  paths, not inside unrelated low-level helpers.

## Savepoint and Best-Effort Rules

A step that must not fail its caller runs behind a savepoint only inside an open
transaction. Code that may be handed a pool, an idle client or a transaction
asks `queryableState` (`server/src/db/transactionState.ts`), which reads the
status PostgreSQL last reported on the connection (`pool`, `idle_client`,
`transaction`, `aborted`). It never sends a `SAVEPOINT` to find out: outside a
transaction that is a server error in the log on every call, even when it is
caught, and a caller's declaration can be wrong when the same repository is
built on a pool elsewhere. `bestEffortStep`, `retainSafely` and the work run
records use it. In an `aborted` transaction a best-effort step records nothing.

**Best-effort evidence** (use a separate short transaction):
- RunStep metadata and terminal detail
- Auxiliary Activity records
- Non-privacy execution traces
- Non-critical replay and observability rows

**Critical writes** (must not be abandoned due to evidence write failures):
- Run terminal status
- Proposal status
- MemoryEntry creation, update, archive, and provenance/source fields
- Runtime Context Policy version + active binding + typed audit write
- Work Context Setup immutable version + base-version check + typed diff
- Execution Control Snapshot creation before adapter invocation
- Invocation Delivery + safe Invocation Snapshot attempt creation
- Critical policy/tool/approval Context Event capture and terminal
  Invocation Snapshot + Micro Checkpoint finalization
- Bounded provider-task control + Delivery + safe Snapshot attempt creation
- Authorized Sealed Payload read + access-audit insertion
- Job terminal state
- Project Folder lifecycle state
- Backup manifest/archive state
- Accepted Invocation Snapshot source attribution and the corresponding Run taint summary
- A cross-person `content_access_logs` row before the successful read is
  returned; privacy audit is fail-closed, while same-owner reads write no row

Accepted Delivery preparation derives `runs.has_context_taint` and
`runs.context_taint_json` from authorized source ownership/visibility before
adapter execution. Safe Invocation Snapshots retain the source refs consumed by
content-demotion disclosure. There is no Context Snapshot table or compatibility
column exists.

Explicit fused cross-Space storage is also one critical transaction. It locks
the disclosure and contributing Space setting rows, re-authorizes every source
pointer, writes the private Personal-Space artifact plus one pointer-only egress
row per source Space, emits enabled member notifications, and consumes the
disclosure together. A concurrent setting change therefore either precedes the
validation and invalidates the disclosure or follows the completed action.

Content visibility demotion is likewise one critical transaction after its
preflight disclosure. The update locks the resource and disclosure row,
recomputes readers, consuming Runs, and still-shared derived outputs, rejects a
changed or expired exposure snapshot, narrows policy/grants, and consumes the
confirmation id together. There is no silent or one-step demotion path.
Disclosure creation and readback are each one transaction that releases a
named Run's, Artifact's or Proposal's title only under
`lockDemotionReleaseClosure` (`contentAccess/demotionReleaseClosure.ts`).
That lock reuses `lockSourceRetrievalRelease` for Projects/audience → person
and membership → Space → Folders → Rooms → Room members → content rows (the
demoted resource, Runs, outputs, report and lineage Artifacts, Source
items/snapshots/connections, Threads), each followed by its shares and grants
→ channels, subscriptions and windows; the Rooms and members are its
`beforeContent` step. Discovery and revalidation batch the Run roots and
viewer grants. For multiple shared Run locks, dependent lateral reads follow
the ordered Run IDs and lock each Run followed by its grants. Exclusive Run
locks retain the individual lock path. It then locks research Operations → Following goals and
versions → Run groups and sessions, all `FOR SHARE`. The Room comes before
its members, Runs, groups and conversations because every Room-exclusive
writer takes it first: the roster writer (Room → members), the Room Agent
context reset and summary restart (Room `FOR UPDATE OF room` → member → the
`host_threads` row joined with its session, host and Agent `FOR UPDATE` → the
conversation append lock `sessions FOR UPDATE`), and `room.quota.continue`
(Room `FOR UPDATE OF room` → conversation queue and turn advisory locks →
every held queued Run of the conversation `FOR UPDATE OF run`, recovery holds
included, before it filters them). A quota recovery hold keeps the Run's
accepted Invocation Snapshot (the supervisor requeues the same Run, then
holds it), so a disclosure can name it. Groups and sessions stay after the
Runs because the Run status writers (supervisor requeue and quota hold, hold
notice) update the Run before appending to its conversation. Ownership
and every title are re-read after the locks, and the response is built before
commit. A lineage that changed while waiting, or a deadlock or lock-timeout
abort, is a 409. The confirming recompute takes the same closure inside the
policy transaction.

`lockArtifactReleaseClosure` (same file) is that closure for an Artifact body
another surface releases on the Artifact reader's own decision
(`artifactBodyReleased`, `artifacts/repository.ts`): the Runtime Context
Evidence Matrix, in preview release and execution Delivery alike. It first
discovers the research dependency set the full content gate
(`assertResearchArtifactReadable`) walks —
`discoverResearchArtifactDependencies` (`projectResearch/researchArtifactClosure.ts`):
the recursive `input_refs` Artifacts (cycles deduplicated, more than 200 is a
409) and every Note, Thread and Task those calls reference — then takes the
demotion closure over all of them, with the referenced Tasks and this person's
Task grants after the Source closure, and discovers the dependency set again
under the locks. A different answer is a 409, which the caller treats as
withheld.

The Tasks include the implicit owners: an `artifact` input ref also passes
`referenceReadableSql` (`inquiry/problemReferences.ts`) when the Artifact has
no Project and a `task_artifacts` link names a live Task of the call's Project
this person reads at `full`. Discovery therefore returns every link of every
dependency Artifact (`taskArtifactLinks`) and its Task; the closure takes each
Task's Folder in the Folder phase (`lockSourceRetrievalRelease`
`additionalFolders`, with its Project's audience), the Task row and this
person's Task grants after the content rows — the content-policy writer
(`ContentAccessService.updatePolicy`) takes the Task `FOR UPDATE` before its
grants, so either order serializes — and then the links `FOR SHARE`. Links
are only inserted (`applyRunArtifactDeclarations`); a link added, or a Task
moved to another Project, between discovery and the locks is a different
second discovery and a 409. Deleting a locked link or Task waits.

The Delivery gate (`PgInvocationDeliveryAuthorizer.authorizeEnvelope`) holds
the Run `FOR SHARE` from early on, and a Room writer takes the Room before that
Room's Runs ("Continue anyway": Room `FOR UPDATE` → conversation queue → every
held Run of the conversation `FOR UPDATE`, recovery holds included). So the
gate takes its Rooms first: after the Work Context lock and the person's Space
membership, `lockEnvelopeRooms` share-locks, in id order with this person's
member rows, the Run's own conversation Room (group or session), the Room of a
`room_recipient` scope, and every Room of each Evidence Matrix release closure
(`artifactReleaseRooms`). The later message, continuity and Matrix gates
re-lock only those; one outside the set (`HeldRooms`) is a 409 before anything
else is locked. No deadlock is caught or retried.

If a transaction fails, callers must not continue as though the transaction were clean.

Runtime Context Policy mutation is one fail-closed transaction. It locks the
scope's active binding, compares the requested base version, validates ACL and
the resolved higher-scope hard constraints, inserts one immutable version,
advances the active binding, and writes the typed diff audit. A stale base,
unauthorized actor, or attempted widening rolls back all three writes.

Work Context Setup mutation uses a scope/user advisory transaction lock,
revalidates scope bindings and referenced objects, compares the required base
version, and appends one immutable setup with typed diff, reason, and a linked
Policy Decision Record. Checkpoint correction takes the same scope lock before
selecting the latest Setup, so it cannot commit against a version concurrently
superseded by setup creation. A stale editor receives 409 and cannot silently
replace a newer active setup.

Every newly created Space is seeded with an immutable empty root Runtime
Context Policy version and active binding. Run execution resolves the current
Space/Project/Folder/Agent/User chain after the existing execution-policy gate
and persists an immutable `execution_control_snapshots` row before invoking an
adapter. The Runtime Context Gateway turns that row into the Delivery the
adapter receives. The row is a real snapshot, never a placeholder id.

Invocation attempt creation uses a short transaction and a per-Space/invocation
advisory lock. It loads and locks the persisted same-Space Execution Control
Snapshot, rejects caller/control drift, and reauthorizes the live Run adapter,
viewer, current Setup, Agent, Project/Folder membership, provider grant,
external-egress setting, and every accepted direct/retrieval source before
allocating a distinct attempt. Source reauthorization locks the canonical root,
content grant, Project/Folder/share scope, Source connection/subscription, and
Evidence provenance dependencies before re-running the authoritative read and
source-policy predicates; concurrent revocation therefore fails closed before
Delivery persistence. A briefing reference carried by a Room turn first locks
its whole authorization closure, in this order:
reference messages → briefing rows → audience (`lockProjectAudience`, or a
personal owner's Reading opt-in shared lock) → context roots (Tasks, Goals) →
scope signals → content grants and subscriptions → Source items and
connections.

Goal writers follow the same audience-before-roots order
(`sources/goals/transaction.ts#lockGoal`): the goal's Project row (FOR UPDATE)
before the goal row, re-checking that the goal did not move Projects in between.
The Goal core commands, every domain Goal writer, topic analysis, the scheduler
cohort (Project, then its goals in id order) and goal creation (Project FOR
UPDATE before the writer check's share lock) take it; a reading Run's Delivery
(`lockReadingRunAuthority`) locks every Project audience, its Following goals' own
Projects included, before those goals. No Goal holder therefore waits for its
Project while a Delivery holds that Project and waits for the Goal. A Source Goal
collection batch commit takes Project and Goal share, the binding (lease, revision)
FOR UPDATE and the Source connection's read authority (row, owner subscriptions,
content ACL) before its final re-verification, so a pause/delete, Project writer
removal or Source change serializes against the batch instead of slipping between
its check and its writes.

It is then re-verified against the destination the Delivery is authorized for
(`informationDigest/briefing/referenceDelivery.ts`). Project membership writers
take `lockProjectAudienceForChange` (`FOR NO KEY UPDATE` on the Project row),
which conflicts with the Delivery's Project share lock, so a newly inserted
member cannot slip past a Delivery that rests on the whole audience. The Space
level has the same fence: writers that add an active Space membership take the
Space row `FOR NO KEY UPDATE` (`lockSpaceAudienceForChange`) before inserting it,
conflicting with the Space share lock a whole-membership decision holds before it
enumerates members (taken directly, never upgraded from a share lock). Within one
content resource the Delivery read lock (`lockContentAclDependencies`, exported as
`lockContentReadAuthority`) takes the resource root `FOR SHARE` before the viewer's
grant rows, the order every audience writer takes them (`content.access.update` and
the egress-review applier: root `FOR UPDATE`, then the grants); a grant-first reader
and a root-first writer would otherwise each wait on the other. A
briefing generation Run's request Delivery takes the same closure locks for
its whole version before it re-authorizes the version on its authorized
destination. It writes the immutable
Window Plan reconciliation, content-free Delivery metadata, and protocol-safe
snapshot together. Optional
raw replay is encrypted separately and joins that transaction only when the
persisted control grants a positive retention period. A Sealed Payload read locks
the payload, reauthorizes through the same transaction, verifies AEAD-bound
Space/snapshot/payload/retention metadata, and inserts its access audit before
returning plaintext. Expiry deletion commits before the caller receives 410.
Acknowledgement and finalization each lock the same-Space Delivery snapshot.
Acknowledgements and finalizations retain separate content-free fingerprints,
so each is replay-safe and rejects a different receipt/terminal state; finalization
requires a prior acknowledgement, preserves any acknowledged error, and is
idempotent only for the same terminal state. Window-usage reconciliation is a
separate retry-safe write after the acknowledgement transaction commits.
Adapter acknowledgement alone leaves continuity capture `partial`.
Finalization appends the canonical terminal Context Event, advances the dense
scope cursor, creates an immutable Micro Checkpoint, and writes the snapshot's
capture/cursor projection in the same transaction. Noncritical capture failures
create explicit gap rows that stay on record; nothing extracts from the ledger
or replays into it afterwards.

Public-summary draft admission already holds the Operation actor and target
Project locks. It discovers lineage from the prompt candidates and uses
`lockSourceLineageRows` to hold the discovered items, snapshots and evidence in
that order before reading the prompt bodies. A fresh lineage resolution and
candidate comparison gate the Run and Job writes. Admission reads other
Projects' lineage metadata without acquiring their Project locks, and the
provider call runs in the worker after its send authorization commits.

A public-summary draft's attempt, physical send and successful settlement transactions first admit the
closure's whole Project set (`lockPublicSummaryProjects`): every Project it
names — the draft's own, the Projects of a research Artifact's Operations,
Thread (and every Project the Thread is shared into), requesting Run, Source
items and connections, and the Projects owning its Folders (the sources', the
Thread's, the requesting Run's) and Rooms — is discovered unlocked and then locked in one id order, the draft's own
`FOR UPDATE` and the rest `FOR SHARE`. Two drafts whose research read each
other's Project Sources therefore queue on the lower id instead of each holding
its own Project and waiting for the other's (a real deadlock before). The
closure never waits for a Project outside that admitted set: reaching one after
its waits refuses with 409. They then share-lock the frozen sources' closure
(`projects/publicSummarySourceClosure.ts`) before re-reading it: the viewer's
audience in every admitted Project → research Operations → Source
connections → channels → the viewer's subscriptions → windows → Source items
(Notebook admission's order, shared as `lockSourceReadClosure`) → lineage
snapshots and evidence → research
Threads → their Project shares → content rows → the viewer's content grants →
Folder scope (sources', Threads', requesting Runs') → Run → research Runs'
grants → session/group → Room → Room member. The requesting Run is held to the
whole `runInheritedReadSql` gate (its own Project and Folder scope, visibility,
grants and Room); an ordinary Artifact's or Proposal's Run contributes only its
Room (`roomRunReadAccessSql`). Every row is
locked before its grants, the order the content-policy writer uses. A frozen
research-call output Artifact's closure (producing Operations, Thread and its
current Project shares, requesting Run with its Project and Folder, Source
items/channels/connections;
`projectResearch/researchArtifactClosure.ts`) is discovered before these locks
and again after them; a changed closure refuses the request with 409 instead
of resting on rows it never locked. The physical send and settlement discover
formal lineage with the frozen connection IDs before admitting Projects. Once
the closure is locked, they resolve lineage again and read current Source
policy for the requester. Settlement keeps those locks through the running
Run and current Job claim checks and the atomic draft and success writes.
A question-refinement completion share-locks
its Job row (`running`, same claim and attempt) before the session lock, so
cancel, reclaim and fail serialize against the answer write.

## External Call Boundary

## Room roster transaction boundary

Room roster mutations use one transaction after locking the active Room row.
The lock serializes `roster_revision`, specialist add/remove, grant revocation,
human membership changes, invitation snapshots, and owner transfer/claim.
Invitation approval transactions take the Room lock before the invitation lock,
then compare the persisted revision and current private-Agent owner/status
projection; a mismatch invalidates approvals and cannot silently widen access.
Activation inserts the human membership and all Room-only grants atomically.
A specialist or preset add also upserts the Agent's `project_agent_links` row
in the same transaction, so a Room member is never missing from the Project's
Agent list; a removal leaves that row.
Unexpired invitations with a stale roster snapshot are explicitly invalidated
and recreated, and private-Agent owners have a Space-level pending-approval
inbox whose rows are filtered by current Project read access before they can be
shown or decided.

`room_agent_access_grants` is a Room execution predicate only. It is joined
with an active `room_user_members` row, an active Room Agent member, and the
Agent Group's matching `room_id`; no generic Agent visibility query consumes
it. Removing a specialist or human member revokes future grants in the same
transaction but does not rewrite historical Runs or messages. The partial
unique owner index is cleared before a transfer or suspended-owner claim
promotes the new owner, so concurrent ownership changes cannot leave two
active owners.

## Conversation execution-context boundary

`conversation_execution_contexts` is the sole authority for a Project
Conversation's execution Host, Primary Workspace, initialization state, and
Conversation-wide dispatch lock. The draft route creates the row only after an
explicit user action; initialization locks the Conversation and visible Room
session, validates Project/Space membership and same-Host Location placement,
then writes all participating Agent bindings and conversation-shaped
`host_threads` in one transaction. Host, CLI installation, and Primary kind/
Location become immutable once initialized.

`conversation_folder_access_grants` binds each attachment to a concrete
Location and carries its `read`/`write` mode and lifecycle. Attach/revoke/
permission changes take the same Conversation advisory lock used by dispatch,
so no Run can snapshot a half-committed grant. The mutation ID is the durable
event idempotency key; the access row and immutable system event commit or
roll back together. Attachment state is read again for every later Run,
whereas the Folder's active Location and Agent runtime-profile defaults are
candidate inputs only before initialization and never dispatch fallbacks for
an initialized Conversation.

The same execution-context row records the Git state observed at
initialization (`git_branch`, `git_head`, `git_dirty`, `git_execution_ready`,
and `git_observed_at`) for display and audit. No send compares the current
checkout to it; the vendor CLI reads the directory itself. The Run contract
separately snapshots the Git state observed at Run creation as historical
execution evidence.

## Room conversation summary boundary

There is no server-side rolling summary of a Room conversation. The vendor
CLI session compacts itself, and the only summary Rainver keeps is the
document an Agent writes when a person asks for one ("Summarize context",
`agentGroups/sessionHandoff.ts`): an `agent_handoff` Artifact in the Project
whose `metadata_json.session_id` names the conversation. A whole-thread
reference carries the newest such Artifact. Runtime Context gives an
API-provider Run only the uncaptured recent tail (6,000-token floor); a CLI
Run gets nothing of the transcript.

## Imported history originals

Whole-session references identify the imported source for on-demand history
reads. A live Run reads original records only after the current audience and
source checks. Previously attached summaries remain part of their conversation
messages after the legacy summary table is retired.

## Shared files

Every writer of the `files` module takes what it needs of this order, from the
top, and several rows of one kind in id order:

1. its own `jobs` row, when a job settles a result (`lockCurrentJobClaim`);
2. Projects with their audience, then the person, memberships, Space and Folders;
3. the charged person's `file_storage_accounts` row, then the instance-wide
   advisory lock of disk admission;
4. the rows a use's gate consults, in the order of `lockSourceRetrievalRelease`;
5. `files` (versions and uses are written only under their file's lock);
6. `extraction_jobs`;
7. `file_ingests`;
8. `file_blobs` (locations are written only under their content's lock).

`lockForWrite` (`files/locks.ts`) takes ranks 2 to 5. It finds the files, their
uses and the rows behind them without locks, locks them and finds them again; a
difference is a 409 `operation_conflict`. A file whose version is only read, as when another
holder gets a copy, is locked shared. What decides about a source outside the files, such as an Artifact that is
imported, is part of the plan (`GateClosure`): its Projects, Rooms and rows are locked in the same pass at ranks 2 and
4, never after the file. Projects of another Space that the write needs, as when a Note there refers to the file, go
along (`GateClosure.elsewhere`) and are locked in the same phase, the Spaces in the order of
`lockSourceRetrievalReleaseBatch`, not before it. `enterLockRank` records the rank a
transaction has reached and throws when it would go back, so a wrong order fails
in tests instead of deadlocking in use. `files` does not import `sources`: the
operation runtime hands it `lockSourceRetrievalRelease`. A job that saves an original for
nobody in particular passes a plan without a person and locks only the rows it changes,
in the same order.

**The Space's egress setting.** A file command of an Agent asks for it last (`AgentTurns.confirm`) and shares its
advisory lock (`egressSettingsFence`) until the commit. It only tries for that lock and answers a retryable 503 when a
writer of the setting has it: those writers take it before some of the ranks above and after others.

**Who else reads.** An import that becomes a new version, or is shared, asks what other people read as well: everybody
who will read the file (`FileUseSite.newVersionReaders`), and whether each reads the Artifact it comes from. The locks
above pin the rows that decide and the acting person's own grants, Room membership and subscriptions, not those of the
others. That is enough only while every writer of `content_access_grants` first holds the row the grant is on
`FOR UPDATE`, and every writer of `room_user_members` its Room. A new writer of either must do the same; a
grant written without that lock could change the answer between the question and the commit. Subscriptions to a Source
channel are not covered: one that begins meanwhile counts as begun after the import.

No file IO runs inside these transactions, except that disk admission asks for
the free space and the storage marker, and makes the empty storage directory
once. An upload's bytes are written and synced
outside any transaction, and `received_bytes` advances afterwards only while the
writer still holds its lease. Verification hashes the object first and settles in
a short transaction under its job claim. Commit only changes rows. The server's own
writers do the same: `storeOriginal` before their transaction, `placeOriginals` in it. A
large link download holds no connection while bytes arrive.

A purge takes ranks 2, 4, 5 and 8 and only changes rows. Removing an object takes two short
transactions at rank 8, one before and one after, and deletes the object between them. All
removals run in one process at a time, under the file lock that a backup also takes
(`backups/lock.ts`, `acquireBackupLock`), and each asks just before it whether the lock is still
its own (`BackupLock.isHeld`).

## Transaction hold rules

Do not hold an open transaction while calling:
- Runtime adapters
- LLM/model providers
- Deployers
- Backup tar/snapshot creation
- External file/system commands
- Network APIs

Required pattern:
1. Open short transaction.
2. Write pending/running/context state.
3. Commit.
4. Perform external work **outside** the transaction.
5. Open short transaction.
6. Persist result or failure.

Proposal appliers are the explicit exception for small compensatable file
operations such as `code_patch`: the applier returns an external rollback handle
to the transaction owner. The handle remains live until `COMMIT` succeeds and
is invoked if commit fails; post-commit telemetry callbacks run only after a
successful commit and never participate in the critical write outcome.

`RunOrchestrationService` applies this: setup state is committed before adapter execution; result/failure is persisted in a separate transaction afterward.

## Backup and Restore Consistency

- `BackupService` opens one `REPEATABLE READ READ ONLY` transaction, exports its snapshot, and runs `pg_dump -Fc --snapshot` with it (`backups/snapshot.ts`). In the same transaction it reads which stored files exist, so the dump and that list are one state whatever commits meanwhile. The transaction ends before any file is copied. `db_snapshot_method` is `"pg_dump_custom"` in the manifest.
- If `pg_dump` fails, the backup fails closed — no partial archive is produced.
- Stored files stay in place while the backup holds its lock, because every removal takes the same lock. The backup captures each `available` location with its recorded size and hash or fails; uploads in progress are left out. The other directories are plain copies, so restore verification checks artifact and shared-file rows against restored files.
- After a failure on a lost file, the backup clears `checked_at` of those rows, one short statement each, through the `files` module and the server's ordinary connection. The backup role only reads.
- Run `ops/scripts/system/verify-restore.sh` after restore to verify server
  migration rows, core table counts, and that the files of `artifacts.storage_path` and of
  every `available` shared-file location are there; `--content` compares the latter with their hashes.
- Long-running app transactions must be avoided so backups stay fresh.
- Backup metadata and manifests must not contain raw secrets.
- `backups/` is always excluded from backup archives (recursion prevention).
- **`db/postgres` is the live PostgreSQL data directory — it is never copied into a backup
  archive.** The database is captured logically with `pg_dump -Fc`; copying the live data
  directory is not a supported backup. The manifest records `db/postgres/ (live PostgreSQL data)`
  in its excluded paths.
- **Manifest version metadata.** Every manifest (online `BackupService` and offline
  `ops/scripts/system/backup.sh`) records `backup_format`, `app_version`, `git_commit`,
  `schema_migration_version`, `schema_migration_checksum`, `postgres_server_version`, and
  `pg_dump_version`. Each value is best-effort and may be `null`; gathering it never aborts a backup.
- **Restore preflight validates version metadata.** `ops/scripts/system/restore.sh` reads the
  manifest, prints the recorded versions, and stops on an unknown `backup_format` or a PostgreSQL
  major-version mismatch. Manifest metadata is never silently ignored.

## Database: PostgreSQL

- **PostgreSQL is the server database.** Server database URLs use
  PostgreSQL connection strings. The app rejects non-PostgreSQL URLs at startup.
- **Local compose/env resolution** is shared by `ops/scripts/start.sh`, `ops/scripts/db/*.sh`,
  and `ops/scripts/system/*.sh` through `ops/scripts/lib/local-compose.sh`: mode validation,
  `RAINVER_ROOT`, `$RAINVER_ROOT/<mode>`, `$MODE_ROOT/.env`, `RAINVER_MODE_ROOT`,
  compose project/file, and `docker compose --env-file "$ENV_FILE"` are one path.
- Local PostgreSQL containers have stable mode-specific names:
  `rainver-dev-postgres`, `rainver-test-postgres`, and `rainver-prod-postgres`.
- Schema authoring is owned by Drizzle definitions under `server/src/db/schema/`.
  `server/migrations/` is both the drizzle-kit output directory (`meta/`
  journal and snapshots) and the **append-only chain** the server migration
  runner applies: the frozen `0000_baseline.sql` followed by one numbered file
  per schema change. That baseline is the access, reading and execution integrity schema epoch (B59, [ADR 0025](../decisions/0025-unpublished-migration-squash.md#historical-schema-epochs)). A pre-epoch database has no upgrade
  path and must be recreated from it; within the epoch an older build's database
  is brought forward by the normal migrate step. Edit the Drizzle schema, then
  `pnpm run schema:generate -- --name <name>` appends the diff (`--custom`
  for an empty file when drizzle-kit cannot derive the change); review the SQL
  and add data backfills before it is applied anywhere. A file any database has
  applied is never edited — the runner records checksums and refuses a changed
  one. Both migration status and apply check every known applied file before
  advancing the chain. `schema:check` (no-write) validates chain shape, declared extensions,
  and schema drift. The explicit exception for an unpublished plan's terminal
  suffix is ADR 0025: prepare a separate merged chain, then convert each
  existing database's verified history without a reset. Published files and
  the baseline stay fixed. See `server/migrations/README.md` and B59.
  Maintenance-marked migrations are deliberately refused by the live-start
  path once an instance already has an applied release; the offline migration
  path applies them during a coordinated cutover. Authentication lives in
  the current `0000_baseline.sql`. There is no separate auth backfill, dual
  read, or compatibility path ([ADR 0025](../decisions/0025-unpublished-migration-squash.md#historical-schema-epochs)).
  `ops/scripts/start.sh` never generates a migration; it applies the committed
  chain, so a host running the stack needs Docker but no Node toolchain.
- Authentication provisioning is a transaction-owned boundary: Better Auth may
  commit identity/session rows before Rainver creates Spaces and memberships, so
  `registration_intents` records `pending_user_id` and `provisioning` and the
  scheduler rechecks stale intents. A retry locks the intent, user and
  invitation and is idempotent; no external OAuth, password or mail call runs
  while that transaction is open. Better Auth verification rows are hashed and
  remain the sole password-reset token issuer.
- In bundled compose modes, server uses the Postgres owner/app role from
  `POSTGRES_USER`/`POSTGRES_PASSWORD`; ops scripts generate
  `SERVER_DATABASE_URL` from those values and do not maintain a separate
  per-table app role.
- Boolean defaults are PostgreSQL-native (`true`/`false`).
- **Migration command path** (`ops/scripts/db/migrate.sh`): defaults to Docker-native. The normal
  `ops/scripts/start.sh` path invokes this helper, which runs the no-write schema check
  (`pnpm run schema:check` inside a one-shot server container), verifying the committed chain
  matches `server/src/db/schema/` before any database bootstrap. Docker-native mode then creates
  `POSTGRES_DB` if the target database is missing, and finally runs `node dist/db/migrateCli.js up`
  inside a one-shot server container using the in-network `postgres` host (Postgres is not
  published to the host), applying every pending migration in order. Production server image
  builds also run `pnpm run schema:check` so prod artifacts are validated before release.
  Deleting the database and then running migrate is a valid empty-instance initialization path;
  an instance on an older migration is brought forward by the same command. `--host` runs the
  same schema check and migration runner from `server/` only against an explicitly configured,
  reachable external Postgres.
  `ops/scripts/db/reset-postgres.sh` reuses this path after dropping the target DB and always runs
  it before touching any saved dev setup archive, so the reset database is always on the current
  schema (an empty DB is never left unmigrated). When a private dev setup archive exists (dev mode,
  `$MODE_ROOT/setup/database.dump`, written by `ops/scripts/db/save-dev-setup.sh`), reset then
  imports its data (`pg_restore --data-only`) into that freshly migrated schema — not the archive's
  own schema. The archive is a private convenience snapshot, not a versioned backup. Data-only
  import is best-effort — `pg_restore` reports and continues past a table/column that no longer
  matches rather than aborting the reset; refresh the archive with
  `ops/scripts/db/save-dev-setup.sh` once the database looks right.
  `ops/scripts/start.sh` invokes this migration helper before starting app services; the server
  service process itself still does not run migrations on startup.
  Dev/test compose bind-mounts `server/migrations/` so generated local migration artifacts are
  visible to the one-shot migration container. Prod uses migrations bundled into the server
  image; build the image for a new release before starting prod.
  If Docker-native migration starts the compose `postgres` service, it stops that service on
  exit; DB-only dump/restore/reset and offline system backup/restore/verify use the same
  start/stop ownership rule. They leave a pre-existing running database untouched.
- **Pre-migration backup safety** (`ops/scripts/db/migrate.sh`): `--mode prod` requires a
  pre-migration `pg_dump -Fc` backup before server migrations run whenever one is pending
  (`migrateCli.js pending`), written to
  `$RAINVER_ROOT/<mode>/db/dumps/pre-migrate-<timestamp>-from-<version>.dump`. If that dump fails, migration
  aborts before migrations touch the schema. Non-prod modes skip it for convenience; opt in with
  `PRE_MIGRATION_BACKUP=1` or `--pre-migration-backup`.
- **Fresh-instance bootstrap** is server-owned: on an empty migrated DB it
  idempotently ensures the default personal space, default owner user + active
  membership, system memories, and default note collections — the usable initial state.
- PostgreSQL data lives under `$RAINVER_ROOT/<mode>/db/postgres` (bind-mounted into the postgres container).
- Database dumps live under `$RAINVER_ROOT/<mode>/db/dumps`.
  The shared backup retention count bounds generated `pre-migrate`/`pre-squash`
  dumps (per schema recovery point) via the hourly migration-artifact retention task. Manually named dumps
  are preserved. Unfinished dumps are not published as completed recovery points.
  Managed squash archives live in `db/migration-archives/<content-id>/`; resolved
  pairs (cutover done, or this database already past the target) are retained
  while any recorded local backup/dump depends on them. Other pending pairs and
  failed cutovers are pinned. See Operations and Safety for locking and
  the distinction between managed pairs and read-only external source catalogs.
- Local test mode reaches the server API through the frontend proxy at `localhost:3100/api/v1`; compose-internal web traffic uses `http://server:8010`.
- Job queue uses `SELECT ... FOR UPDATE SKIP LOCKED` for safe concurrent claim. `jobs.scheduled_at`
  is NOT NULL with a server default, and DB CHECK constraints enforce the allowed `status` set,
  `attempts >= 0`, and `max_attempts > 0`.
- `RunStep` has DB-level `UniqueConstraint(run_id, step_index)`.
- `BackupService` and the removal of stored files share a kernel lock on the file
  `backups/.backup.lock` (`backups/lock.ts`), which ends with its holder; see
  [Operations and Safety](OPERATIONS_AND_SAFETY.md). A backup fails closed when
  `pg_dump` fails.
- Backup/restore uses `pg_dump -Fc --no-owner --no-acl` (custom format) and `pg_restore`. Backups are disabled by default; prod fails fast at startup unless `BACKUP_ENABLED=true` or `BACKUP_ACCEPT_NO_BACKUP=true`.

## Deployment Topology Assumption

Current local deployment assumes one server process owns bootstrap and schedulers. Migrations are explicit ops commands. Multi-server deployment is out of current scope and requires separate bootstrap/scheduler leadership.

## Rules

- Use explicit FK, index, and unique constraints.
- Timestamps must be UTC with timezone.
- Store large files in storage; store metadata and relative paths in DB.
- Avoid long transactions and transaction-spanning external calls.
- Do not rely on application-only `MAX()+1` ordering for distributed writers. Current `RunStep.step_index` uses `MAX()+1` — a documented distributed-runner risk.

## Conversation input persistence

Conversation image uploads use `conversation_input_media` for Space/owner-scoped
metadata and a generated relative path below managed conversation-input storage;
the database does not store browser paths or image bytes. A send claims pending
media and inserts ordered `message_input_parts` in the same transaction as the
message. A current Files & Code attachment instead revalidates the saved/draft
descriptor, writes or reuses a bounded content-addressed blob, inserts its
message-owned `conversation_input_resources` row, and appends the normalized
`input_resource` part in that same transaction. The resource is immutable and
later read through Run-scoped actions; it is not materialized on a Host.
`conversation_file_snapshots` stores the frozen text of a `file_reference`
part. A retry reads that row. Do not re-read the workspace. `conversation_turn_idempotencies` records client turn
keys and the committed response for replay-safe sends. Expired or orphaned
media/resources are tombstoned or unreferenced by retryable sweeps, so a
filesystem or blob cleanup failure does not lose the database record needed for
cleanup.

Manual conversation retries use the same short transaction boundary: an
Idempotency-Key is fingerprinted to the original Run/session, the persisted
input is revalidated against current recipient capabilities, and new retry Run
ids are linked to the existing user message. Existing image media and file
references are not re-uploaded or re-claimed during retry.

## Scoped Settings Store

Low-frequency instance, space, user, and space-user settings use the
generic `settings(scope_type, scope_id, settings_key, settings_json)` table.
Business modules must not hand-write `settings` table CRUD. They define a typed
descriptor with a stable key, scope type, defaults, parser, and serializer, then
read/write through `server/src/modules/settings/scopedSettings.ts`.
Use the settings module helpers to encode composite `space_user` scope ids.

The store owns row identity, create-if-missing, upsert, timestamp updates,
`updated_by_user_id`, and JSON-object normalization. Owning modules still own
business validation and public response shapes. This keeps one table for sparse
settings without turning it into a generic domain service or moving product
rules out of their owning modules. Scheduler cursor/state belongs in the
scheduler task store, not in scoped user setting rows.

When adding a new setting:

- Reuse `server/src/modules/settings/scopedSettings.ts`; do not add
  feature-specific tables such as `space_<feature>_settings`,
  `user_<feature>_settings`, or `instance_<feature>_settings`.
- Define a typed descriptor with a stable `settings_key`, exact scope
  (`instance`, `space`, `user`, or `space_user`), defaults, parser, and
  serializer. Register shared keys in `server/src/modules/settings/keys.ts`
  when they are consumed outside one module.
- Keep business authorization and response shape in the owning module. The
  generic store owns persistence mechanics only.
- Use env/config only for deployment hard limits or process wiring. Runtime
  product policy that an instance admin, space admin, or user can configure
  belongs in scoped settings.

## Scheduler Task Store

Per-scope scheduler cursors and state use the scheduler-owned
`scheduler_tasks` table, keyed by `(task_type, task_key)`. Scheduler fan-out
features define a stable task type and task key, while `scheduler_tasks` owns
`next_run_at`, `last_run_at`, status, scope identity, and task-local
`state_json`.

Business modules must not create one scheduler state table per feature. They
read/write scheduler task rows through `server/src/modules/scheduler/taskStore.ts`
and keep product settings in scoped settings or domain tables. The durable
`jobs` table remains the execution queue; `scheduler_tasks` is only scheduler
cursor/state metadata used to decide when to enqueue or fire work.
Current recurring scheduler cursors include daily capture reports
(`daily_capture_report`), automation schedules (`automation`), Source goal and
Channel topic ticks (`source_goal_tick`), and source post-processing rules
(`source_post_processing_rule`). `source_goal_tick` is the one collection clock
for Channels: a due Channel topic queues its scan through
`PgSourcesRepository.scanChannel` while the scheduler holds the project and goal
locks and takes the Channel `FOR UPDATE NOWAIT` (a busy Channel waits for the
next pass). Channel writers lock the parent connection, then the Channel, then
the task and goal (`syncChannelCollectionSchedule`). `scanChannel` re-checks
the Channel, the active plan owner and any scan in flight, and inserts the job
and any paired row (a Custom Source `source_handler_runs` row) in one
transaction, so overlapping passes and retries enqueue at most one scan per
Channel. `source_channel_scan` rows are archived connector scan state (cursor,
watermark, last run) with no due time; see
[Channel topics](SOURCE_GOALS.md#channel-topics-one-collection-scheduler).
Do not move execution-queue timestamps such as `jobs.scheduled_at` or
domain work-item due timestamps such as `memory_maintenance_jobs.run_after`
into `scheduler_tasks`; those rows are the work being processed, not the
recurring scheduler cursor that discovers work.

When adding a new scheduler:

- Put the in-process task registration and lifecycle wiring in
  `server/src/modules/scheduler`, with tick behavior delegated to the owning
  product module.
- Store recurring cursor/state in `scheduler_tasks` via `PgSchedulerTaskStore`.
  Do not add feature-specific scheduler state tables or recurring cursor columns
  such as `next_run_at`, `next_check_at`, `last_run_at`, or `last_checked_at`
  to product tables.
- Use a stable `task_type` and `task_key`, plus the correct scope columns
  (`space_id`, `user_id`) so rows can be inspected and controlled later.
- Keep `jobs` for execution queue rows and retries. A scheduler may enqueue a
  job, but the scheduler cursor must remain separate from the queued work.

## Information Digest Snapshot Transactions

Personal and Project daily snapshots are serialized with a scope/day advisory
lock acquired before the authoritative existing-snapshot recheck. Replacing a
snapshot, inserting all attributed item rows, and consuming selected
`information_digest_serendipity_pool` rows happen in one transaction. Candidate
day windows are explicit UTC instants and do not depend on the PostgreSQL
session timezone.
A lazy read-created snapshot may be replaced once by the authoritative
scheduled Run. The replacement keeps that snapshot's serendipity rows, whose
pool items are already consumed and which may carry the reader's feedback,
instead of selecting a second batch; a snapshot already carrying `generated_by_run_id` is returned
unchanged on repeated fires so standby items cannot be double-consumed.

The weekly external probe never shares the delivery transaction. Its
`information_digest_probe_runs` row is unique per `(space,user,period)` and
constrains `request_count` to 0–3, the same cap as the reader's
`probe_domain_budget` setting. Probe results and existing Source
recommendations land in the private standby pool before a later daily
transaction selects them. Network work therefore cannot hold digest locks or
turn daily delivery into an external-call transaction.

Explicit serendipity feedback takes an item-scoped advisory lock and writes
the immutable `information_digest_serendipity_feedback` row together with its
owner/domain cooldown or blocklist projection in one transaction. It may
clean up still-pending recommendations for the newly blocked domain in that
same transaction. These queries have no write dependency on any
`interest_profile*` table; implicit item read state stays on the separate
interest fact-layer path.

Project digest reading aggregates are computed at read time, never copied into
the shared snapshot. Item counts are returned only when at least 3 distinct
active Project members have a non-unread private state for that item. Corpus
domain blind spots are limited to zero-reader domains and are returned only
when the active-member cohort itself is at least 3. The query returns counts
and domain keys only; no member id leaves the repository.

## Anti-Patterns

- A massive `DatabaseService` or `DatabaseOperations` class owning everything.
- Moving every query into one file mechanically.
- Low-level helper commits inside accepted proposal apply.
- Catching `IntegrityError`/`DBAPIError` and continuing without rollback or savepoint isolation.
- Runtime/model/deployer/backup calls inside long DB transactions.
- Persisting raw secrets in inspectable DB fields or backup manifests.
- Shell scripts writing business DB state directly.
- Hard-deleting Project Folder metadata because a path is missing.

## Transaction Audit Summary

| Area | Transaction owner | External call risk |
|---|---|---|
| Run creation | runs module | Low |
| Runtime execution | `RunOrchestrationService` — setup commit before adapter | High: adapter/sandbox |
| RunStep writes | Caller — savepoint-isolated best-effort | Low per step |
| Artifact persistence | Caller (`RunOrchestrationService`) | File storage write |
| Proposal creation / acceptance / rejection | proposals module | Code patch file write |
| Memory proposal apply | `PgProposalApplyService.accept` — one commit with rollback on failure | Source monitoring only (in-process) |
| Runtime Context Policy mutation | `RuntimeContextPolicyRepository.write` — version, binding, audit in one commit | None |
| Execution control preflight | `ExecutionControlSnapshotRepository.createForRun` — one immutable insert before adapter | Adapter runs only after commit |
| Work Context Setup mutation | `WorkContextService.create` — serialized base check, revalidation, immutable version and typed diff | None |
| Invocation Delivery lifecycle | `InvocationSnapshotService` — transaction-bound live reauthorization plus atomic plan/attempt, then short acknowledgement and finalization transactions; gateway reconciles Usage after acknowledgement | Provider call occurs between attempt creation and acknowledgement |
| Runtime Context continuity | `RuntimeContextContinuityService` — per-scope advisory lock, dense append-only event sequence, gaps, terminal Micro Checkpoint, immutable corrections | None |
| Bounded provider-task lifecycle | `PgProviderCommandStore.beginProviderTaskAttempt` — immutable task control, unique physical-attempt Delivery, and draft safe Snapshot in one short transaction; completion updates only the draft Snapshot and Usage carries the same refs | Domain-owned provider call occurs after attempt commit and before completion |
| Activity capture | `PgActivityRepository` | None |
| Sources daily briefing Activity pointer | Source post-processing repository short upsert after successful run; auxiliary failure logged | None |
| Information Digest daily snapshot | Transaction-scoped advisory lock by scope/day; root upsert plus complete item replacement commit together | Existing snapshot remains intact on failure |
| Activity consolidation | One short commit per activity outcome | Low (consolidation model call possible) |
| Job queue / handlers | Short standalone commits; auxiliary events isolated | Handler execution |
| Project Folder archive/unregister | Single-row status update commit; physical directory left untouched | None |
| BackupService | Independent from ORM — no business commits | Tar/snapshot/file IO |
| Deployment/deployer client | `deployment_jobs` persist (ADR 0020); socket/network remains outside the DB | High: socket/network |

Advisory locks are PostgreSQL locks shared by every server process on the database. `RunStep` ordering uses `MAX()+1`.

## Dedicated Lock Connections

`db/advisoryLock.ts` holds a session advisory lock on a connection outside every
pool, so it spans external work. The process keeps at most 32 of these at the
outermost level and 8 at each nesting level, first come, first served. Each level
has its own budget because callers nest: a holder only waits for the level below
it, so holders cannot deadlock on connections. Work that outlives its holder
counts as outermost again. The plugin owner lease occupies one outermost slot for
the life of the process.

- `acquired: false` means another session holds the lock. No free connection
  within 30 seconds is `DedicatedLockCapacityError` (code `53300`); the callback
  has not run.
- Durable Job work takes these locks through `jobs/jobLock.ts`, which turns that
  error into `JobDeferredError`: the Job waits without spending an attempt, and
  handlers that compensate or record a failure let it through as they do a busy
  lock. Code patch and evolution bundle decisions (applying and compensating),
  workspace publication, Folder IO, Host and system commands, Project monitoring,
  Source rules, alert dispatch and Project notices use it. A manual Source dispatch
  releases its start fence only when its own claim was refused
  (`SourceDispatchCapacityError`); a deferred monitoring collection resumes the
  page it had dispatched but not started. Do not catch the raw error as a failed
  effect or as a lock held by someone else.
- A waiting caller holds no connection between tries. It is woken when a holder in
  this process releases the key, and otherwise retries after a jittered delay that
  grows from 10 to 500 ms. PostgreSQL alone decides who holds the lock.
- Closing is bounded (unlock 10 s, goodbye 2 s, then the socket is destroyed) and
  always returns the slot. Closing the session releases the lock, so a failed
  unlock does not replace the result of finished work.

## Main Pool Admission

`db/admission.ts` decides who may borrow the main pool's 20 connections before
`pg` is asked. Without it the pool serves whoever queued first, so callbacks that
all wait for one row can hold every connection while a person's stop cannot even
read its session. Work carries a class for its whole asynchronous extent, from
authentication to what runs after its commit (`runAsWork`, an
`AsyncLocalStorage` unit):

| Class | Work | Limit |
|---|---|---|
| `critical` | A person's sends, stops and cancels; a Host's liveness writes | All 20 connections |
| `ordinary` | Everything unmarked: lists, reads, event streams | 17 in total with the two below |
| `job` | Job lanes, Run recovery, scheduled tasks | 6 connections |
| `callback` | A Host's frames, uploads and reports for its Runs | 6 connections |

- The limits count connections, however many units ask for them. No unit of any
  class holds more than 3, so a request that starts many queries at once queues
  behind its own bound instead of taking everyone's.
- Three connections are therefore always left for `critical`, and five for
  `ordinary` whatever the background does. `job` and `callback` are apart because
  callbacks stuck behind one lock would otherwise stop the Jobs that finish Runs.
- A class is a claim on capacity, never authority. Every caller is authenticated
  and authorized as before; an outsider's stop is refused as before.
- `gateway/workAdmission.ts` picks a request's class from its matched route:
  `CRITICAL_OPERATIONS` by operation id (also through `/api/v1/actions/:opId`),
  or `config: { work: "critical" }` on a route outside the operation core. Add a
  new send, stop or cancel there. An unmarked one still works, as `ordinary`.
- The last connection of each limit below `critical`'s (the 17, the 6 and the 6) is
  only for a unit that already holds a client, since it cannot give that up until it
  gets the next. Separate units therefore start at most 16, 5 and 5 at once. This
  covers one level of nesting, a held client while one more is borrowed, and no
  server path uses more. Two levels, or a unit at its own bound of 3 that waits for a
  fourth, can still wait on each other until the wait limit, as in a bare pool.
  `critical` work has no such spare: only its own nested checkouts can compete for
  the last of the 20.
- When a connection frees, critical work is served first, then units that hold a
  client, then everyone in order, counted from the start of their unit: a request, Job
  or Run tool call borrows many times and finishes before a later one begins, instead
  of queueing anew at each step. Past 5 seconds a unit of any class counts from when it
  asks, so neither an event stream nor a Job that runs for hours keeps overtaking.
- `critical` and `ordinary` wait 5 seconds, as the pool's own connect timeout;
  `job` and `callback` wait 30. Giving up raises the pool's own error, so
  `isTransientDatabaseError` and every 503 or retry path behave as before. A slot
  returns on release, destruction or a failed connect, and ending the pool refuses
  its waiters. A request that fails for want of a connection and has no answer of its
  own for that is a 503 with `retryable`, not a 500 (`gateway/errorEnvelope.ts`).
- Admission adds no connection and never changes the client a statement runs on.
  The audit, plugin control, Gmail control and monitor pools and the dedicated
  lock connections are outside it. Limits are per process: a second server
  instance has its own pool and its own shares, and row locks still span both.
- Admission does not shorten lock waits or save CPU. A stop still waits for a
  transaction that holds its Run, and every request shares one JavaScript thread: once
  that is busy, latency grows without anyone waiting for a connection.
- The cost falls on callbacks. While a writer holds a Project's row, at most 6 callbacks
  wait for it in PostgreSQL and the rest wait for admission, reads among them, so a Run
  tool's read can take as long as the writes ahead of it.

The repeatable measurement is `server/test/mixedLoadDb.test.ts`; see COMMANDS.

Reuse / Dependency Check: extends the canonical `pg` pool, `poolStats` and the
connection monitor. `pg-pool` has no priorities or reservations, and a general
limiter (`p-limit`, `bottleneck`) knows neither units that already hold a
connection nor the pool's release. Splitting the pool was rejected: helpers reach
the pool by URL, so one request would cross pools between authentication and
commit, and idle connections could not be lent.

## Connection Monitoring

`db/connectionMonitor.ts` samples every 30 seconds, from server start until just
before the pools close. For each pool it reports total, idle and waiting counts
and acquisition latency since the previous sample (`db/poolStats.ts`: count,
failures, mean, maximum and fixed buckets). For the main pool, `waiting` and the
latency include the wait for admission, and `admission` holds each class's held and
waiting counts. `critical` or `ordinary` work waiting is pressure; `job` and
`callback` work waiting at its own limit is not, unless it is slow. It also reports open and waiting
dedicated lock connections, long and idle transactions, and blocking chains with
at most five root backends.

- The database half uses its own single connection with client and server
  timeouts, and the next sample is scheduled only after the previous one ends. A
  full pool can neither block sampling nor gain waiters from it.
- `pg_blocking_pids` is asked only while something waits, for at most 50 waiters.
  `longest_wait_ms` is counted from `pg_locks.waitstart`, so execution before the
  wait is not included. `longest_chain` follows the longest route to a root; while
  a deadlock is unresolved it is a lower bound.
- `getMonitorPool` and `openPools` refuse calls from inside core-owned operation
  work, as the other pool accessors do.
- Samples hold counts, durations, connection states, known application names and
  backend pids. They never hold SQL, parameters, lock keys or error messages; a
  failed sample reports a SQLSTATE or `unavailable`.
- Logs contain `database connection pressure` when the set of reasons changes and
  every tenth unchanged sample, then one line when it clears. Nothing is logged
  while healthy. There is no API or status-page surface.

## Schema Authoring (drizzle-kit as a generator)

Current schema state is declared as TypeScript under `server/src/db/schema/`
(one file per module-ish domain area, e.g. `tasks.ts`, `runs.ts`,
`retrieval.ts`; see `index.ts` for the full list). This is **schema
declaration only** — it is not a query layer. Repositories keep writing
hand-written SQL through `pg`; nothing about how queries are written
changes.

**Generator vs. applier — a strict split:**
- `server/src/db/schema/` is the schema authoring source for tables,
  constraints, indexes, and foreign keys that Drizzle can represent.
- `server/migrations/` is the canonical append-only schema history (B59).
- `server/src/db/migrator.ts` is the normal schema applier for real databases.
  It reads ordered `NNNN_*.sql` files, rejects duplicate version prefixes,
  records checksums, and holds the migration advisory lock.
- `migrationSquash.ts` and `migrationConversion.ts` are its explicit ADR 0025
  operations companion. Its operator entrypoint is
  `ops/scripts/db/squash-migrations.sh`, with argument handling in the adjacent
  `migration-squash.mjs`; there is no server package CLI for this operation.
  The shell reuses `local-compose.sh` for dev/test/prod one-shot containers
  (existing env files only, no bootstrap), or accepts `--host` with an explicit
  `SERVER_DATABASE_URL`/`DATABASE_URL` for any reachable database.
  The explicit `cutover --mode MODE --archive DIR` lifecycle wrapper delegates
  to `ops/scripts/lib/migration-cutover.sh`: build/check before downtime
  (the archived target may be a prefix of the checkout chain), record and stop
  running/restarting apps, use the existing dump helper behind a verified
  partial file, convert, run normal `up` for later migrations, and recover
  the recorded app set (also on a retry after a failure). It holds a per-mode operations lock in addition to
  the converter's DB lock. PostgreSQL stays running; failures stop the sequence.
  Conversion has no dev/test mode restriction. It only accepts an exact source
  prefix (a history at or past the target is a no-op) and byte-for-byte ordered merged SQL, applies missing source files,
  then swaps suffix records and writes a conversion audit in one transaction
  under the same migration lock. Default preview does not execute SQL or write.
  `public.server_schema_migration_conversions` is runner-owned operations
  metadata like `server_schema_migrations`, not an application schema table;
  it stores original timestamps/checksums, both chain identities, catch-up
  versions, database/operator and backup reference. SQL/backfills must be
  transaction-safe; no embedded transaction controls/nontransactional effects.
  History validation is not a live schema-drift or business-data validator:
  rehearse on a restored copy and verify plan-specific invariants before cutover.
  The low-level converter never resets a database, stops writers, infers publication status,
  makes a backup, or changes the checkout's chain. See the migration README
  for backup, cutover, Drizzle metadata and pre-conversion restore procedures.
- `drizzle-kit` (config: `server/drizzle.config.ts`) only generates plain
  `.sql` files by diffing `src/db/schema/**` against the
  `server/migrations/meta/*.json` snapshots. It is not used to apply anything
  to a live database (no `drizzle-kit migrate` / `push` in this project).
- `server/migrations/` is the drizzle-kit output directory *and* the chain
  the runner applies; its `meta/` journal and snapshots are **committed to
  git**: the snapshots are the state `generate` diffs against on every
  machine/CI run, not disposable build output.
- `server/scripts/db/schema-migrations.mjs` wraps drizzle-kit: `generate`
  appends the next numbered file, `check` validates the chain and detects
  schema drift without writing. It passes `--out` relative to `server/` and
  treats error text in drizzle-kit's output as failure, because drizzle-kit
  exits 0 after a failed snapshot read.

**Changing a table:**
1. Edit the relevant file under `src/db/schema/`.
2. `pnpm run schema:generate -- --name <name>` (from `server/`) — runs
   `drizzle-kit generate` and appends `NNNN_<name>.sql` plus its snapshot to
   `server/migrations/`. `--custom` appends an empty file for SQL drizzle-kit
   cannot derive.
3. Review the generated SQL. Add data backfills or ordering fixes to that
   file if the plain DDL is not enough; it is editable until it has been
   applied somewhere, and never afterwards — the runner refuses a changed
   applied file, and `baselineSchema.test.ts` pins the frozen baseline's hash
   and the current epoch's chain shape.
4. `pnpm run schema:check` (CI-safe, no database needed) fails if the chain
   is malformed, if a declared extension has no migration, or if schema TS was
   edited without generating a migration — it prints the SQL that is missing.

**Narrow custom-SQL boundary:**
Some PostgreSQL primitives are not expressible in the Drizzle DSL here:
data backfills and Postgres extensions (`CREATE EXTENSION`). Those go into a
`--custom` migration, or into the generated file of the change they belong
to, and must not change table structure that `src/db/schema/` describes
unless the schema files are updated in the same change. `schema:check` is
file-based: it compares `src/db/schema/**` against the committed
`server/migrations/meta/` snapshots and checks every declared extension is
created by some migration. It does not inspect a live database or re-read
custom SQL for structural drift.

**Schema representation notes:**
- Content column defaults are storage backstops, not creation policy. Eight
  column defaults are `space_shared` (`activity_records`, `artifacts`,
  `imported_sessions`, `space_objects`, `knowledge_promotion_candidates`,
  `proposals`, `runs`, `tasks`) and five remain `private`
  (`extracted_evidence`, `reader_annotations`, `source_connections`,
  `source_items`, `source_snapshots`); `memory_entries.visibility` has no
  default and is always written explicitly. User-initiated routes
  always supply the access-owned creation context, so these contradictory
  defaults are unreachable on that path; derived writers inherit their source.
  We intentionally do not migrate these thirteen defaults into a second policy
  authority.
- The `retrieval_object_type` Postgres ENUM type (a closed enum used by ~10
  retrieval/knowledge columns) is declared with `pgEnum` in
  `src/db/schema/_types.ts`; adding a member edits the `pgEnum` and generates a
  migration. `customType` is used only for `tsvector` and pgvector.
- `retrieval_chunks.embedding` is a deliberately *unconstrained* pgvector
  column (no fixed dimension — enforced per-row by a CHECK tying
  `embedding_dimensions` to `vector_dims(embedding)`); drizzle-orm's
  built-in `vector()` helper always emits a fixed `vector(N)`, so it can't
  represent this column. It is represented with `customType`.
- `retrieval_chunks.tsv` is represented with a `tsvector` `customType`.
- Default btree operator classes are omitted from schema declarations and
  snapshots. The HNSW half-vector ANN index keeps its required
  `halfvec_cosine_ops` operator class inside the raw SQL index expression.

**Normal workflow does not use `drizzle-kit pull`.** The day-to-day tools
(`schema:generate`, `schema:check`) diff only against committed
`server/migrations/meta/*.json` snapshots. `pull` is not a schema parity check
for this repository.


## Sources retained-body reading versions

Sources distinguishes its operational `content_hash` (metadata/raw/text) from
retained Reader body identity. Migration `0005_project_reading_and_source_goals`
(the squashed form of the earlier reading migrations) defines the canonical
body hash/revision (`source_items.reading_body_hash` / `reading_body_revision`,
`source_item_user_states.read_body_revision`) and the rolling-writer guard
functions and triggers in PostgreSQL. The guards run at
actual Reader artifact-pointer/fallback-snapshot changes, normalize retained
text, preserve revision zero on first retention, and advance only between known
different bodies. Historical fallback snapshots cannot displace a newer one.
Existing records become a baseline and existing completion bindings survive.
Older state writers are bound without inventing reading origins; a non-reading
update cannot renew a stale completion. Application explicit writes still use
Sources' state store and one transaction per authorized group. No feed/hash
update or projection GET performs a new version write.

There is no `read_content_hash` column: the same migration adds it for its
backfill and drops it before it ends. Current writers bind only
`read_body_revision`, and the Sources body/state guard functions do not
reference the removed column.

## Core-owned operation transactions

The opt-in operation executor (`systemActions/operations/executor.ts`) uses
`withTransaction` and an invocation-scoped `db/operationTransaction.ts` query
port. Optional diagnostic query observation reports statement duration on that
port and on host-owned `SAVEPOINT operation_work` without proxying the raw
`PoolClient`, so commit-guard and rollback identity stay on the original
client. An observer failure cannot change the query result or replace a SQL
error. `withQueryableTransaction` recognizes its active host brand before legacy
Pool/PoolClient detection. The port exposes neither connect nor release; core
alone owns outer transaction control and invalidates the port on exit. Domain
SAVEPOINT/ROLLBACK TO/RELEASE statements with unquoted labels are translated into
private, host-generated names. A domain port cannot target the core/approval
savepoint or release an outer scope; repeated/nested labels follow PostgreSQL
stack semantics. COMMIT/ABORT/full ROLLBACK and multiple statements remain
refused. The guard skips SQL literals, dollar quotes, identifiers and comments,
so semicolons in data are permitted. The real note writer/retrieval projection
uses this capability without a second transaction or domain-service rewrite.
Node AsyncLocalStorage also rejects the canonical pool getter within migrated
business execution. This is not isolation of trusted in-process code; no
pre-retained pool/client or direct import escape is permitted in an executor. Canonical Proposal apply uses its owner client
through host decision hooks, retaining all existing Proposal authorization.

The Drizzle-authored `operation_idempotency` table has unique scoped caller/key
identity, version/input/stable-target fingerprint, same-Space unique Proposal
link and pending/terminal constraints. There is no durable executing state.
A non-waiting advisory transaction lock precedes row and authorization locks;
classified domain errors roll back their savepoint before caching a safe failure.
Policy audit can join this transaction; failure audits resolve COMMIT uncertainty
before appending independently. Query data transactions are read-only, and their
canonical cross-person content audit commits through a separate controlled port
before releasing output. Policy and B11 query audit use a separately bounded
host-only pool (two connections per database URL), not spare capacity borrowed
from held data connections. This removes the data-pool exhaustion cycle; it does
not make an unavailable audit store optional. Pool shutdown closes every cached pool.

Canonical top-level Proposal accept/reject owns an invocation-local sanitized
policy-audit recovery journal. On failure, after rollback/client release, it
checks original audit ids through the independent audit pool and restores only
uncommitted denial/failure records with their original known ids, tagged with
`operation_outcome=failed`, preserving returned denial references.
Committed ids are preserved without duplication, including COMMIT-response loss.
Audit storage failure still withholds output and never authorizes a denial.
A mapped `acceptInTransaction`/`rejectInTransaction` caller must wrap its entire
transaction lifecycle in `withPolicyAuditRecovery`; otherwise the mapping fails
closed before apply. Unmapped legacy transaction ownership is unchanged.

The hourly `operation_request_retention` task uses the same try-lock and retains
terminal requests seven days, never deleting actionable pending approvals.
Expiry/supersession is reconciled under locks; an accepted Proposal lacking its
atomic request result, or a missing linked Proposal (including LEFT JOIN NULL),
is retained as inconsistent and raises scheduler attention without deleting its
frozen evidence.
Output validation, audit persistence and post-commit/Job recovery obligations in
ADR 0028 still gate each production migration. The production cancellation pilot joins its existing status/Job service to the
core. No production approval mapping or external-workflow atomicity is claimed.


Stage-3 review refinements: core failed audits reuse the original decision id,
so a COMMIT becoming visible between check and recovery cannot create a second
identity. Terminal pruning, actionable pending reconciliation and inconsistent
pending inspection have separate bounded budgets; corrupt evidence cannot starve
normal retention. Controlled ports reject session/default transaction settings,
RESET and set_config escapes in addition to outer transaction control. These
remain safeguards for trusted owning code, not an isolation sandbox.


Real backend termination exposed a second checked-out pg Client error event after
the active query had rejected. Canonical data/audit pools now register a Client
error listener as well as their idle pool listener. Query errors still reject,
transactions roll back, and pg discards unqueryable clients on release; the
connection event cannot crash the server before a typed 503 is delivered.
The actual fault/cutover procedures and their limits are recorded in
[Operation core acceptance](OPERATION_CORE_ACCEPTANCE.md).


## Operation plugin roles

Manifest plugins run with `plugin_<id>` search_path and a NOLOGIN DML-only
`rainver_plugin_<id>` role inside the existing core transaction. The separate
`rainver_plugin_<id>_ddl` owns the schema. Host membership uses PG16+ INHERIT FALSE,
SET TRUE; provision validates role flags/absence of inherited memberships and
schema ownership, and grants no core-table access. No startup DDL is performed.
P2 stage 1 is committed; stage-2 offline lifecycle/reconcile passed dual review (`a2e623f3`). The migration CLI uses bounded advisory/DDL locking and a separate
post-rollback failure journal transaction; restore scripts reconcile role,
owner and ACL state after no-owner/no-acl dumps. No product rollout is implied.

`withPluginDb` uses the private active-operation host bridge to install local
role/settings, expose a fresh query/transaction port, check role/GUC tripwires,
and restore host settings before mandatory core result/audit writes. Failure
rolls back its savepoint; poisoned connections cannot COMMIT and are destroyed.
Plugin SQL cannot issue outer transaction/session control. Quoted simple function
names are recognized by the shared SQL guard, so quoted set_config is also
refused. PostgreSQL still enforces READ ONLY and schema/table privileges. Local
savepoints do not grant transaction ownership. Neither roles nor the port are a
malicious same-process sandbox; domain tenant predicates remain mandatory, and
RLS/cross-person plugin content are not claimed implemented.


The private PluginDb host bridge permits only named host adapters (currently
canonical Job enqueue) in the existing transaction, with role restoration on
success/failure; it does not permit nested top-level dispatch or expose a pool.
Proposal appliers join the canonical P1 approval transaction and restore host
role before canonical result/status/audit writes. Session-residue SQL (SELECT
INTO, LISTEN, PREPARE, holdable cursors) is refused. Runtime admission validates
role flags/memberships. See [the operation manifest platform](OFFICIAL_OPTIONAL_MODULES.md#operation-manifest-platform)
for offline maintenance/restore, caller-owned SQL review and at-least-once Job
boundaries. Drizzle-authored lifecycle columns are generated migration 0012.


### Plugin invocation concurrency correction (dual review passed)

The original P2 passes/reviews did not cover host-role/query overlap or Unicode/$
SELECT-INTO alias leakage. Follow-up real-PG diagnostics proved both vulnerabilities;
the fix passed independent Claude/Antigravity review (not a claim of reviewer
test reruns). PluginDb SQL,
nested savepoint lifetimes and named host transitions now serialize on one P1
connection using callback-scoped reentrant child queues. Host-context plugin
reentry is refused. Callback exit seals its frame, drains already-running work
before rollback/role restoration, rejects queued/late work, and refuses unfinished
unawaited work; no extra connection can split atomic data/Job writes. The SQL
scanner keeps PostgreSQL Unicode/$ identifiers whole and handles quoted aliases,
comments, literals and AS/CTE boundaries. Temp/session creation remains forbidden.
Actual Job-trigger lock barriers, nested/concurrent/expiry tests and same-backend
next-person temp absence/reconcile evidence live in pluginInvocationDb and
pluginSessionReuseDb; see the [owner follow-up](OFFICIAL_OPTIONAL_MODULES.md#invocation-role-and-session-follow-up).
Historical full-suite counts are not relabeled as covering the new cases.
User-created cyclic Promise dependencies are unsupported; no global deadlock
freedom or original-exception preservation during Unawaited-work cleanup is
guaranteed. The owner follow-up describes those diagnostic limits.

### Plugin data-port admission and local lifecycle

PluginDb statement policy lives in `plugins/operationSqlPolicy.ts`: supported
roots are data statements, with local savepoint syntax delegated to P1's shared
recognizer and ownership checks. Utility wrappers, SELECT INTO, built-in SQL
string evaluators and session/advisory functions are refused. The shared lexical
scanner rejects Unicode-escaped identifiers instead of losing their executable
meaning in placeholders. This is a trusted-code safeguard, not general SQL
function safety. Local enable/disable transitions touch local effects only after a
new outcome commits. Effects are bound to durable scope holds (one per owner
process and generation); a disable's release round, the owner's after-commit
release and recovery, and the cleanup Job are fenced by hold and round, never
by the scope alone, and dispose callbacks run outside every DB transaction.
The commit of work under a hold reads the hold row `FOR SHARE` (active, owned
by the admitting instance, its lease held by its session's pid in the same
statement); that row lock lasts through COMMIT, so every hold transition
(disable round, release, adoption, `owner_gone`) is ordered after the commit and
fails the check after it — the database, not a timer or a separate `pg_locks`
read, orders the two. Query errors fail closed. Hold transitions follow scope
locks → hold row; confirming or reopening a hold (a late resource's
`retain()`, adoption, exit) takes the scope's write locks like enable/disable,
so an enable either commits before it or sees the hold `releasing`; `retain()`
refuses a hold whose generation ended rather than reopening it. A dispose
callback is registered only through a handle opened while its hold is durably
an obligation, and no owner path records a hold released while a handle is
open (an original-contract Job's handle stays open until its process ends), so
no asynchronous reopen exists. Every dispose invocation, an early dispose
included, runs under an attempt claimed in one statement against the hold's
durable per-round counter (lease proven in it), at most once per claim. Background settlement writes
skip rows another transaction locks. A cross-process owner is settled only by
its verifiably ended lease (`owner_gone`), by any process's recovery pass, which
visits foreign owners in rotation. Effects outside PostgreSQL are not fenced
by this. See the
[owner contract](OFFICIAL_OPTIONAL_MODULES.md#sql-data-port-and-lifecycle-hardening)
for admitted SQL, concurrency boundaries and real-PG evidence.

The shared operation-session guard refuses `pg_settings` references because its
UPDATE rule changes session GUCs; this applies to both P1 and PluginDb. PluginDb
also refuses calls to the exact database-wide large-object functions, without
reserving the lo_ prefix for ordinary identifiers. Both ports refuse setseed
session-state changes. Resource cleanup has a
three-second cooperative deadline: disable commits with cleanup_pending while
unfinished or rejected callbacks keep only their holds `releasing`; reenable
returns 409 in every process until they are released or their owner verifiably
ended. Phase-specific failure events distinguish installation,
provision, individual migrations, reconcile and finalization; only an actual
migration failure gets a failed plugin_migrations row. The hold table is the
appended migration 0026; no historical migration or journal is rewritten.

A repair-required install retry is rejected under the install session lock before
the journaled transaction starts; it preserves the original failure summary and
events instead of relabeling an admission denial as another migration failure.

The raw-client transaction check uses `txid_current()`, which **assigns a real
XID** (it is not a content read without side effects). Two autocommit statements
consume distinct XIDs and are refused; statements inside BEGIN see the same XID.
The existing branded core port avoids this probe. The check does not cache client
lifetime or silently turn a checked-out autocommit client into a transaction.


Pool-owned `withRunTerminalOwner` requires the Pool's configured
`options.connectionString`, the same database identity used by canonical failed
audit recovery. Missing configuration refuses before BEGIN/business writes;
there is no silent audit-less owner. Maintenance scans use independent candidate
transactions with nonwaiting Proposal/request/Run admission and skip busy targets
for the next existing sweep. This does not split atomic Project/graph actions:
those still conflict and roll back as a whole. Orphan execution-lock maintenance
remains its own safe step rather than depending on linked-request admission.


Independent Job reclaim/autonomy timeout scans explicitly reject checked-out,
composed and branded transaction ports before querying/writing. Their busy-skip
rule is valid only with independent Pool-owned candidate transactions, never by
catching a SQL error and continuing an aborted outer transaction. Real PG tests
retain a caller BEGIN and verify rejection leaves it usable; normal Pool scans
retain progress. JSON-null Job payload run_id is consistently excluded from both
Run discovery and abandoned-Run projection; the Job itself still expires normally.


### Source result release and final Source commits (a83 follow-up)

`source/retrieval` request GETs use a caller-owned writable transaction for their
canonical recheck and B11 audit. `sources/retrievalReleaseLocks.ts` discovers the
whole hit set's actual Evidence/item/snapshot/ontology provenance, Source
connections and Project/share/folder scopes without releasing content. It locks
Projects/audiences in id order, the active viewer (users before Space membership),
Space/folders, all resource roots and grants in type/id order, then channels,
subscriptions and historical windows in id order. The type order places
Evidence directly after snapshots, so Source rows follow every Source writer's
item → snapshot → evidence order (post-processing locks its batch items in id
order before upserting their existing Evidence, including an
`extract_evidence`-only batch whose candidates arrive in model order). Discovery is compared again
under those locks; scope/lineage drift returns 409 for a fresh read. Archived or
missing origins remain a canonical-gate withholding, not an ACL fallback. The
adapter, canonical Source policy lineage and B11 insert use that same client;
locks end only after the audit commits. This is the two Source retrieval types'
release closure, not a new generic authorization authority.

Personal Assistant lexical search uses that closure inside a repeatable-read
transaction with the account, settings and policy fences held before the
snapshot. In the closure's before-content phase it pins the Agent, Run,
Session, current attempt, tool identity and provider grant. A row changed
since discovery fails the release lock with `40001`. A polymorphic
`provenance_links` insert versions the target ontology or Memory row in the
same statement, including when the inserted edge was absent from discovery.
The Claim update writer already updates the root and Claim extension before
replacing `claim_sources`. Archived or revoked authorities remain subject to
the owning read gate. A dependency without a release lock stays out of the
lexical response. This includes Artifacts with reverse links to retained
Source items, snapshots or research origins whose writers lack a common
target-row versioning contract.

Custom Source repair's final transaction takes Project audience, active caller
(users then active membership), Project writer authority, Source and channels.
Collection takes Project audience, active owner, Project/Goal, binding and Source
read authority before rechecking. The production auth disable endpoint updates
`users.status`; its update now conflicts with either commit's user share lock.

Collection locks the binding first and checks token, revision and
`lease_until > clock_timestamp()` together afterwards. It checks them again at
the final commit decision after materialization and theme preparation. The rule
is lease validity at admission and at that final decision: expiry before either
rolls back items, membership, notifications and cursor. The locked binding keeps
reclaim/renewal/replacement behind the transaction through COMMIT; PostgreSQL
cannot assert wall-clock time at the physical COMMIT acknowledgement. No claim
of an unbounded valid lease, or of validity beyond that final decision, is made.

Native digest backfill settles its deterministic snapshot, execution audit and
Job together under `lockCurrentJobClaim`. The queue worker recognizes an atomic
settlement only after `confirmCompletedJob` independently matches persisted
completed status, worker, attempt and exact result. A handler flag or a different
terminal receipt cannot substitute for that check. No effect is re-executed.
If the confirmation query throws during handler recovery or the worker's independent
check, the worker leaves settlement and expired-claim recovery to the queue's
existing rules. Its loop logs a fixed description, a category and any validated
PostgreSQL SQLSTATE. The underlying database error stays out of this log.

Briefing content queries retain the read-only data transaction. The existing
host audit callback receives the validated DTO plus an optional original result
for owner-private non-wire audit references; only the audit port writes B11.
Adoption uses the Source release closure's `writtenProjects` option to take the
canonical destination write lock in the initial sorted Project phase, avoiding
late shared-lock upgrades when the Task writer joins.


The reviewed Reading preference/annotation/Source-backed interest registrations
use `domainAuthorizationFirst`: request reservation and nonlocking actor/grant
checks precede their complete domain closure; core then rechecks and pins the
actor in that same transaction before policy/effects. On replay, the original
result closure is locked instead of a fresh candidate discovery. The opt-in
rejects approval mappings, placement and terminal-Run owners; other operations
are unchanged. See the Information Digest owner guide for discovery/recheck and
the real invitation-writer cycle negative control.

`lockBeforeActor` is a narrower opt-in for an Agent's command whose domain
locks must precede the actor pin, without moving its authorization: the core
calls it, for an Agent only, after the request reservation and before the
locked actor pin, then runs the normal pin, grant check and `authorize`. It
refuses nothing (`authorize` repeats every check under the locks), so refusal
precedence and a person's order are unchanged, and a concurrent same-key
request is still refused as in progress. The core Task and Board commands of an
Agent use it to take their Run's Project before person and Run, the order of
the Agent releases (ADR 0034, `PROJECT_WORK.md`); a Project-bound package
command takes the same lock in its `resolve`.

The core's locked `assertCurrentActor` uses `lockActivePerson`: separate users
then Space-membership `FOR SHARE` statements, never a joined two-table lock.
Invitation acceptance takes the user `FOR UPDATE` before its membership upsert;
even its active-member refusal locks the conflicting membership. This order
also applies to default core commands, not only domain-first registrations.
The nonlocking preflight stays nonlocking; authority refusals stay hidden 404s,
and database failures propagate. Existing Project/Source closure placement,
Agent/Run/grant validation and receipt reauthorization remain unchanged.


Daily report worker admission, provider-attempt admission, send admission and
settlement take the existing Source/current-authority closure before the Run
row, then the Job claim row. Failure cleanup takes Run before Job claim too.
This matches `PgJobQueueRepository.cancelJob` and final `failJob`: each locks
the backing Run (`lockBackingRun`) before its conditional Job UPDATE and
`endRunBehindJob`'s canonical Run terminal write.
Under that held Run row, both failure writers (`failBoundedProviderTaskRun` in
the cleanup and `endRunBehindJob` for a failure) leave a `cancelling` Run whose
reconcile Job is active (`cancellationOwnsRun`); the stop settles it.
`withRunTerminalOwner` pre-admits linked request/Proposal transitions; unlinked
shared advisory admission does not lock the Run row. It must not be mistaken
for Run-before-Job serialization. The reclaim owner remains nonwaiting (Run
NOWAIT, then Job SKIP LOCKED), so it never waits back on a held Job. No authority
closure is moved behind domain locks, and no transaction spans provider I/O.

Personal cross-Space retrieval extends the existing Source/retrieval release
closure to a batch of Space scopes; the single-Space entry delegates to the same
phases. All Project audiences precede all viewer/grantor roots and memberships,
then Spaces, Folders, resources/grants/Source subscriptions, extensions and
lineage. Every discovered closure is reread before use. Only the named person
pointer resolver may pin an inactive source membership so canonical access can
return unresolved; destination Personal membership stays mandatory. No inactive
membership grants content authority. Pointer state, source audit, summaries,
disclosure consumption, fused provenance/egress and core receipts commit together.

## Personal Web conversation sends

The account lock precedes live owner, Session, roster and turn checks.
`personal_conversation_sends` keys a browser request by Session, request id
and recipient position. A pending row and its ordinary release job commit
together. The job carries identifiers only. Under the same lock it rechecks
FIFO order, membership, Host and turn availability. A busy job defers.
Run creation, message attachment and the receipt update commit together.
Withdrawal links the next release job to the first cancelled position’s
predecessor under the account lock. A worker rereads its persisted link after
taking the lock, even if it claimed the job before the edit. A sent prefix of
a multi-recipient request remains intact. Release requires the expected Run,
succeeded or degraded, with a successful latest chat completion referencing
its nonempty assistant reply in that Session.
Released or withdrawn rows retain no input text. A release refusal rolls
back the dispatch savepoint and leaves the failed text for the owner.
Only the owner-facing read merges recipient Runs by receipt. Model history
always uses the original Session boundary.

### Schema runtime imports

The backend import check covers the Drizzle schema and requires zero runtime
import cycles there too. Tables whose foreign keys form a loop (Runs, Projects,
Tasks, Artifacts, Files and others, in 21 files) are therefore declared and
built in two steps:

- The declaring file, such as `runs.ts`, exports a `define…` function that
  builds and returns its tables. Tables of another such file arrive in its
  `refs` parameter as callbacks typed with `TableRef` from `_types.ts`. The type
  names the table and only the columns used, so wiring another table fails to
  compile. Drizzle calls them when it reads the constraints, after all the
  tables exist. Do not call one while the function runs.
- `coreSchemaTables.ts` imports the functions, builds every table once and
  passes the references. `index.ts` exports the tables from there.

Other schema files import those tables from `coreSchemaTables.js`; a declaring
file must not import it, even through another file. Give a table without such a
loop its own ordinary file with one-way imports. When a new foreign key closes
a loop, convert the declaring file and wire it there. To add a table to a
converted file, return it from the function and add it to the destructuring in
`coreSchemaTables.ts`. `test/baselineSchema.test.ts` fails if a declared table
is not exported, because such a table would silently get no migration.

Reuse / Dependency Check: this uses Drizzle's own lazy constraint callbacks and
`AnyPgColumn`, with no new package, registry or generator.
