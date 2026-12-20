# Goal-driven Source collection

## Current implementation and ownership

`server/src/modules/sources/goals/` owns the goal aggregate, immutable plan
versions, bounded previews, source bindings, candidate validation and CAS
publication/rollback. `packages/protocol/src/sourceGoals.ts` owns public input
schemas and conversation/detail DTOs. Drizzle owns `source_goals` and eight
`source_goal_*` tables (versions, previews, bindings, repairs, runs, items,
item changes, change user states);
migration `0005_project_reading_and_source_goals.sql` includes the goal Session association, compatibility identity,
creation idempotency and the legacy extraction-job scheduling guard.
The old Level 3 runner remains frozen and is never an execution fallback here.
The conversation UI is implemented. Every scheduled Channel collection runs
through the one collection scheduler (`source_goal_tick`) as a Channel topic; see
[Channel topics: one collection scheduler](#channel-topics-one-collection-scheduler).

The HTTP entrypoint is `/api/v1/sources/goals`: POST creates a natural-language
goal with an existing owned Agent/Profile and optional Project. GET lists goals
with optional `scope=personal` or `project_id`. The selected scope and reader
permissions apply before the 50-goal window. Versions, binding authority, planning
progress and follow-state facts are loaded by page in one read snapshot.
GET `/:goalId` recovers versions, preview status, source progress, recent runs
and repair candidates. The personal and Project topic pages poll this detail
read every five seconds while background work is known to be active, skipping
ticks during an in-flight read. Each read has a ten-second deadline so the next
available tick can recover from a hung connection. The browser's online event
immediately replaces an in-flight read. Cancelled reads cannot update the page
when they finish late. A transient failure hides stale detail and takes priority
over an earlier write error while automatic reads continue. A successful current
read restores the detail and clears the read error. An authorization,
missing-topic, or account-switch refusal drops the snapshot and stops automatic
reads until a fresh explicit read succeeds.
POST suffixes `edit`, `explore`, `preview`, `save`,
`follow`, `feedback`, `check`, `resume`, `pause`, `delete`, `rollback` operate
the domain. All 19 goal-setup / goal control POST URLs, plus the two Source-choice
commands below (including
`goal-setup/begin|message`, binding
source-confirmation, repair publish and the three theme commands) are core
commands with an explicit transport key; see the Goals family in
[Sources](../modules/sources.md#source-block-goals-family) for locks, receipts and
refusals. Preview
names an exact `version_id`. `follow` is the one continuous-following
confirmation (see [Continuous following](#continuous-following-confirmation-lifecycle-and-topic-membership));
it never requires a preview. `save` (`SourceGoalSaveSampleSchema`) is the
optional manual save of one fresh exact-version Agent-search preview into
Reading; it names that version, its `preview_id` and an `idempotency_key`, and
never starts continuous following. There is no other start entry. Rollback
names binding and expected revision. A repeated confirmation returns the
existing state, including a paused state; it never resurrects work. Activation
(`goals/activation.ts#activateGoalVersion`, shared by both) locks the selected
channels in one transaction, refuses pending legacy work, pauses their old
scan/Project-monitoring tasks, and sets manual channel frequency before creating
the single goal task. A Channel topic alone never transfers schedules.

Project collection admission freezes the existing daily Automation's timezone
and slot-local date in the collection Job payload. Optional analysis rounds and
`source_goal_runs.reading_date/reading_timezone` carry that same identity; a delayed
worker or native Agent completion cannot silently move the check into another day.
`goals/readingDay.ts` owns safe collection-only day checks and audit-day completion
metadata, using the Information Digest facade for admitted theme dates.
It exposes no source body or runtime diagnostic. Collection-only checks remain visible as day progress without publishing a content
version or starting an analysis Run. Personal collection has no Project edition.

The existing SystemActionDispatcher exposes bound `source.goal.read`, `sources`,
`inspect`, `write_version`, `repair_candidate` actions to the existing Agent Run.
A queued Run carries goal, purpose and (for repair) exact binding in its immutable
contract, selected runtime Profile, limited attempts and duration. Goal row locks
bound exploration attempts and deduplicate concurrent queue requests. Every Goal
writer takes the goal's Project row before the goal row (`goals/transaction.ts#lockGoal`),
the order of the canonical Delivery closure (Project audience → context roots), and a
collection batch commit holds Project audience → active user/membership → Goal
→ binding → Source read authority to its commit and re-verifies under it (DATABASE_AND_TRANSACTIONS.md). Model
routing, spend authorization and Agent execution remain in their existing owners.
There is no direct model SDK invocation, model substitution or template presented
as AI output. New-source activation still uses the existing activation proposal.

`source.goal.inspect` is a bounded source document read, through the same executor
and quota as preview/live collection. It explicitly labels external content as
untrusted data. Source prompt egress is checked against the selected Profile,
not an unrelated default Profile. Credentials remain server-only callbacks;
code, model prompts and subprocess environments do not receive credential values.
The isolated handler receives `{cursor,endpoint_url}` as input and uses the
stage-one sequential `request(url)` channel. Dependencies, native network,
ambient credentials, arbitrary host directories and unsafe runner fallback are
not offered. Host capability describes executability only, never authorization.

New planning writes require `plan.title` (trimmed, 1–60 characters) and a
separate `plan.summary` (1–400 characters). The existing bound version action
validates these structured outputs. Planning synthesizes the agreed topic from
the authorized conversation, excluding retries and other operational messages;
detailed questions belong in `analysis_brief`, and Source reasons describe scope.
Lists and detail receive `goal.display`, projected from the active immutable
plan, or the current plan before first activation. They never take their title
or description from conversation input or the mutable display-title cache. A
topic without a prepared plan has a translated neutral title. Briefing scopes
use the public `goalPresentationTitleSql` read projection with the same version
precedence; a frozen topic scope specifies its exact version. Neutral missing
labels never recover conversation text or mutable cached titles. Stored plans
require a title and short summary on reads and writes alike; there is no
untitled-plan compatibility contract or page-open model call. Candidate names and summaries
appear only in the proposed-direction preview until activation. This changes no
search query, Source authority, cadence, budget or collection execution.

## Authority, preview and execution

Creation resolves Personal Space without a Project, or the canonical Project
read/write context with one. Every domain access checks membership, owner and
Project access. Each source additionally needs full content access, matching
owner/Project, active connection/channel and canonical Source permissions.
Metadata visibility is insufficient for source content. Source configuration,
credential reference and approved version are fingerprinted in the preview.
Activation, each execution, physical send and result acceptance revalidate authority.
Changed source scope refuses old previews and bindings rather than expanding
network or credential reach. Pausing/deleting cancels existing goal Agent Runs;
subsequent physical requests and business result commits refuse authorization.

A preview reserves one of three attempts on its immutable plan version in the
command transaction together with a single-attempt `goal_preview` Job; the Job
repeats admission under current authority, runs all
sources through the same bounded executor (120-second deadline), and records observation time,
contributions and limitations. Empty/invalid/failed contributions are partial.
Ready requires successful nonempty relevant data from each selected Source. A single Source or multiple Sources of one type are valid; the two-kind requirement belongs to the acceptance fixture only. A ready
preview expires in 15 minutes. Activation locks the goal, creates bindings and upserts
one existing scheduler task atomically. No independent scheduler is added.

Existing scheduler tasks enqueue `source_goal_tick` jobs; existing job workers
apply their lease, retry and deployment-drain handling. Per-source leases expire
in five minutes; execution plus one history attempt are bounded below that lease.
After a crash the next claim marks old audit executions interrupted. Agent repair
Runs finishing without a publication are reconciled into bounded retry/pause.

Every physical request uses the stage-one persistent atomic account and endpoint
quota. Goal execution adds a shared bounded request group, per (server Run/preview identity, Source), shared by repeated inspect calls and live candidate validation. Offline fixture replay makes
no upstream request and consumes no live request quota. Account identity survives
connection/run changes. Current conservative hard bounds are 10/minute and
100/day as a stable owner/provider fallback and an owner-scoped endpoint group; shared credential references additionally share a credential-account group, narrowed by the goal's
1–20 requests per Source/execution scope; they are ceilings, not a promise of capacity.
Credential routes require HTTPS. Query keys and paths derive from the canonical
connector's initial request, not generated grants. Existing hard-deny settings
currently refuse goal execution as a whole; they are not ignored.

## Persistence, repair and coverage

Only CustomSourceMaterializationService writes collected Source items and their
existing Project/Reader associations. Its accepted result and the binding cursor
commit in one transaction under the live lease and revision. Stable source IDs
and URLs filter already-successful items, preserving their original history.
An empty valid incremental scan is permitted; an empty preview is insufficient.
Source output still needs canonical field/filesystem/size validation.

Network, quota, timeout, unavailable isolation and Host recovery defer the source;
they do not invoke AI code repair. Parser/execution failures create honest gap
records, with bounded repair attempts and cooldown. At 64 unresolved gaps the source
pauses instead of discarding coverage history. Covered/unrecoverable history remains audit data and consumes no active capacity. Other bindings remain independent.
A candidate cannot change the source binding or approval envelope. It must pass
saved offline fixtures (including stable identity comparison) and a small live
sample (fields, time, URL, duplicates, quantity and lexical includes/excludes).
A single Run/base revision can reserve validation only once, enforced in PG.
These checks do not prove full semantic correctness.

Publication CASes the binding's base revision with no active execution lease,
rechecks source scope and the administrator's existing automatic-repair policy,
and retains the previous implementation. Stale candidates refuse. A subsequent
parser failure automatically restores the previous implementation once; explicit
rollback also requires the exact revision. Administrator restrictions are never
rewritten by setup or repair.

New material commits before at most one bounded old gap is attempted using the
same executor/request budget. History cursors are independent of the new-material
watermark. Existing connector capabilities, not the model's assertion, determine
connector history support. Returned time-window items are checked before
materialization; coverage needs exhaustion for the exact requested window.
Unsupported history is unrecoverable; quota/network limits defer the gap. A bare
HTTP 200 or a partial page never means complete coverage. Generated handler
exhaustion remains an untrusted, validated contract assertion, not proof of all
upstream history.

## Verification and remaining acceptance

Verification distinguishes deterministic fixtures, real HTTP/PG/OS execution
and real Agent/model generation. A fixture author Run or test-authored
handler is never evidence of actual model generation. Real Agent smoke requires
an authorized existing Profile and live runtime route; absent that capability,
record it unverified rather than switching model or spend paths.
Standard-container successful execution still requires administrator-owned
cgroup/userns provisioning before deployment. Host opt-in and runtime isolation
remain mandatory, including on trusted Hosts; no instance permission was widened.

## First-review corrections

While a goal runs, exploration and candidate versions leave its approved active
version collecting. A fresh exact candidate preview can atomically replace the
active version only when no source lease is held. Source claims compare both
binding revision and active version; stale workers cannot commit after switching.

Connector selection excludes successful IDs/URLs, filters unrelated rows and
reports observed/filtered/selected/pending counts. A truncated page stays pending
until its relevant rows have persisted; API continuation cannot skip that page.
Only persisted item times contribute to the server watermark. Neither an arbitrary
handler watermark nor an unmaterialized row can advance it. Empty/irrelevant
results are insufficient, not parser failure and never grounds for AI repair.

Incremental commit and history recovery have separate error dispositions. A
history quota/timeout/storage failure cannot overwrite the incremental success,
roll back its implementation or manufacture another gap from an old cursor.

Validation is distinct from publication. Disabled automatic application or a
lease/CAS conflict retains a validated candidate. Explicit owner publication uses
`POST /:goalId/repairs/:repairId/publish`, rechecks original Source activation policy,
runner/admin restrictions, full Source access and unchanged scope. It does not
pretend automatic-apply permission is human permission. Successful publication
updates the current live calibration fixture, retaining one previous fixture for
rollback; later repairs are not pinned forever to the initial preview.

Raw calibration/failure bodies never appear in ordinary goal reads or preview
responses. Nested validation outputs are also removed, and displayed output uses
the existing retention filter. Repair reads get bounded keys/types-only failure
diagnostics; live inspection still requires the exact Profile's content-egress
consent and original Source authorization. It is a durable/charged inspection,
not a side-effect-free read. Headless Sources goal explore/repair Runs receive a work skill for their
actual granted actions rather than instructions to invoke unavailable Task tools.
The handler contract explicitly documents base64 response bytes, exact SHA and
sequential requests. No Room concurrency behavior is changed by stage two.

Real generation and repair now have recorded native Agent evidence and a captured
fixture in `server/test/fixtures/sourceGoals/observations.real-agent.json`.
Five actual native model Runs included failed generation/repair attempts; the
final check replayed captured real generation and performed a new real repair.
Monetary cost was unknown. Synthetic candidates and replay are not additional
model generation.

### Stage-two closeout boundaries

The server validates the complete response's structure, IDs, links, times and
source scope before selecting a commit batch, for connector, recipe and isolated
implementations alike. It filters relevance independently, deduplicates against
successful items and selects at most the lesser of the goal batch cap and the
existing envelope item cap. A nonempty remainder freezes the upstream page and
business watermark. Successful commits alone advance the watermark; repeated
reads consume the remaining stable IDs, including equal timestamps. Byte,
file/evidence and request limits remain enforced. A recipe's own approved
extraction limit can truncate its view before this selection; the interpreter
reports this and the binding records an unrecoverable remainder, not completed
coverage or a parser fault. It neither increases that extraction limit nor
spends an AI repair attempt merely because a batch is large.

Calibration storage follows connection **and** execution-envelope policy.
`reference_only`, `metadata_only`, summary and text extraction do not permit raw
HTTP fixtures here. Only explicitly approved `archive_original` plus
`full_snapshot`/`archived` can retain original response bytes. Every retained
sample is bounded to 1,500,000 serialized bytes, carries its original expiry and
uses the existing Custom Source artifact retention enable/days settings; no new
TTL can authorize otherwise forbidden storage. Parsed sample output passes the
canonical retention filter at the minimum of connection, envelope and capture
permissions. Approved extract_text/full_text can keep parsed excerpts without
keeping raw HTTP; expiry/disable/delete downgrade those excerpts as well. Samples
without raw-retention permission discard untrusted diagnostics text and
implementation cursor fields, keeping controlled schema diagnostics. Previous and failure samples and repair live samples
obey the same rules. Existing artifact maintenance scrubs all these copies on
expiry or policy downgrade; reads project current retention without writes,
while repair/start durably recheck before using samples.
Goal deletion scrubs them immediately, without deleting successful SourceItems.
When no raw calibration can be retained, repair uses the transient validation
path below; it never silently enables archiving. A lone successful live response
is insufficient. The historical opt-in Agent smoke explicitly seeded archive
permission; its five model Runs are not re-executed for the transient path.

Only an actual `workflow_input_json.source_goal` explore/repair contract with
Source goal grants, no Session and no Task reporting contract selects the bounded
domain work skill. It has normal skill frontmatter. Other headless, Task,
Conversation and Artifact consumers retain their existing work skill.

Plan changeover, repair publication, explicit rollback and automatic rollback
reset implementation-specific cursor state. Only the server's committed business
watermark and successful item identities survive; tokens/pages/continuations and
pending derived state do not cross implementations. Existing gaps keep their
business windows and audit status but lose old implementation cursors. Pending
pages become explicit changeover gaps instead of being silently forgotten.
Exact preview/version checks, revision CAS and lease exclusion still apply.

The final implementation checks passed 5513 server tests (3 opt-in skips),
with no test or performance-gate failure. Five pre-existing server type errors
in two untouched test files were independently reproduced against the baseline.
Historical failed checks remain in Git history; these counts are a dated
2026-10-27 checkpoint, not a claim about future trees.


## Conversation setup and recovery

`/library/reading/goals/new`, `/library/reading/goals/:goalId` and
`/library/reading/goals` are the personal setup and management routes. Project
entrypoints use `/projects/:projectId/sources/goals[/new|/:goalId]` inside the
existing Project layout; both mount the same goal components.
ReadingStart keeps direct URL saving and opens setup without creating a goal,
Session or request. A cancelled unsent setup never invalidates the Reading list.
Source list/detail edit links carry `channel_id` into the same setup route;
legacy Project Sources/settings tabs remain valid deep links.

The browser reuses ConversationScope, ConversationView, useConversationDraft,
Run turn streaming and ActionPreviewCards. The server creates canonical Session
messages and existing headless source_goal Runs. Their `chat_turn` association
uses the existing finalizer to persist replies. Conversation Runs carry the
canonical `runs.session_id` before execution-control/context capture; recovering
a headless Run may attach a Session only while queued, unstarted and without
an execution-control snapshot. A different or already-captured scope is refused.
Sources goal Runs retain their bounded domain-action work instructions even
when linked to a Session; ordinary conversations keep their existing work Skill.
This adds no chat engine or model
route. The selected enabled owned non-system Agent/Profile must already exist;
missing setup refuses rather than creating a credential/model fallback.
Goal and message request keys make reconnect/replay idempotent. An interrupted
queue leaves a recoverable pending message; another message cannot race it.
Read projection returns `can_manage` (the owner, who also writes in its Project) and `can_manage_timing` (also any writer of a Project topic's Project: pause, resume, check and a rule within the approved limit, [ADR 0039](../decisions/0039-project-collaboration-scheduled-work.md) §1); the server still rechecks every mutation.

This conversation is the topic page's adjustment dialog (see
[Topic reading journey](#topic-reading-journey-ui)), not the setup path: it
adjusts the plan, shows reasons, bounded cadence/usage, include/exclude
preferences and an optional real trial sample (retained title, origin, time and
excerpt). A partial, empty, expired or stale sample never blocks following;
only manual save needs a fresh one. All sources may be one type. A draft refinement invalidates its previews but leaves active bindings,
filters and intent snapshot running. Faster cadence than the approved goal limit
is refused; conversation cannot silently enlarge the spending envelope. Existing
finite exploration limits apply, with honest errors rather than unlimited retries.
Repairs use the active intent snapshot while a separate draft is being prepared.

Credentials are entered only at `/sources/access`, which submits to the existing
encrypted Source credential endpoint and retains no plaintext in browser storage
or messages. Server policy/admin gates and separate source authorization remain
required. Recognizable secret patterns are refused before initial goal storage as
well as before message persistence. The text-only goal composer does not expose
unsupported attachment or Retrieval controls; ordinary conversation consumers
keep their existing controls.

## Channel topics: one collection scheduler

A Channel collected on its own rule is a **Channel topic**: a `source_goals` row
with `legacy_channel_id`, no active version, `agent_id`/`runtime_profile_id`
NULL and `compatibility_json {scheduler_owner:'legacy', collector:'channel',
channel_label}` (unique per Space and Channel). Until a plan names it, the topic
is titled by `channel_label` ("Source — Monitor", refreshed on each sync), never
by message text. Its stored `intent_json` is that label, never a request: the
topic page states its direction as "keeps everything the Source monitor
collects, unfiltered and unjudged" and shows no "original request"
(`topics/topicTitle.ts#isChannelTopic`), and Project Reading shows each Channel
topic's own last check and claims "no check for this day" only when no
Channel topic was checked on or after it (`ProjectComposition.tsx`). Its `source_goal_tick` scheduler task is the
Channel's only collection clock; `goals/worker.ts#enqueueDueSourceGoals` selects
it with running goals and `goals/channelTopics.ts#dispatchChannelTopic` queues
one `connection_scan` through `PgSourcesRepository.scanChannel` (the shared
admission for built-in, recipe and Custom Source scans, including handler-run
pairing and the in-flight check) with `created_by:'source_goal_schedule'`.
There is no other periodic scan pass: the built-in, recipe and Custom Source
due-scan passes and `scanSchedule.ts` were removed.

Before queuing, every due slot re-verifies the owner's authority exactly as a
manual Check does (`requireLegacyGoalSource(..., write=true)`: active owner and
Space membership, Project write, `source.connection.manage` policy, full content
access, the Source still the owner's and in the topic's Project). A refusal
queues nothing (its savepoint is rolled back), records `blocked_reason`
(`source_authority_revoked`, `source_policy_refused`,
`source_goal_source_inactive`) on the tick with the rule's next time, so the
topic is re-checked at its next slot and collects again once access returns.
Each channel topic is dispatched in its own savepoint in the worker: an
unexpected failure of one is reported through the pass's aggregate failure and
never rolls back the other topics of its Project cohort.

`sourceConnectionScheduler.ts#syncChannelCollectionSchedule` is the one writer.
Channel create/update/activation, proposal appliers, recipe and Custom Source
activation, strategy activation/archive, the research orchestrator and topic
pause/resume call it after locking the Channel. The tick follows the Channel:
active and on a non-manual rule → active with the next slot from the Channel's
rule; paused/manual/archived → paused with nothing due. A Channel owned by a
confirmed plan (active version binding) or a native draft is never touched; an
inactive connection or a disabled repair state is handled at dispatch as a
skipped slot with `blocked_reason` and the next slot from the rule. Missed slots
collapse into one. A topic in setup keeps its setup status. A deleted topic, or
a deleted Following that had taken the Channel over, stays deleted: only the
owner making the Channel active on a rule again releases its
`legacy_channel_id` (`released_channel_id` is recorded) and gives the Channel a
fresh topic. Nothing binds an Agent; planning on a topic starts from the owner's
explicit choice with the first message.

A stopped schedule is never started implicitly. The stock migration holds a
topic paused (`compatibility_json.schedule_hold {reason, at}`, tick paused,
`hold_reason` on the tick) when the retired row was not active while its Channel
stayed active (`legacy_schedule_paused`: the old scheduler collected only active
rows), or when it finds the topic already paused on an active Channel
(`topic_paused`). A held topic stays paused through every later sync (Channel
edits, rule changes, dispatch); only an explicit activation releases it: the
topic's resume (`setLegacyGoalPaused`), a Channel update that sets
`status: active`, or a proposal/recipe/Custom Source/strategy activation that
sets the Channel active (`syncChannelCollectionSchedule(..., {resume:true})`).
Pausing the Channel clears the hold, since the two agree again. A topic paused
only because its Channel went manual is not held.

The scheduler holds project → goal locks and takes the Channel with `FOR UPDATE
NOWAIT` (a busy Channel waits for the next pass without advancing); writers lock
the Channel first and then the task and goal. Concurrent passes, retries and a
late in-flight scan queue at most one scan per Channel.

The old `source_channel_scan` task is connector scan state only (cursor,
watermark, last run): `recordChannelScanState` writes it archived with no due
time and never changes an existing row's status or due time.
`retireLegacyChannelSchedules` (bounded, idempotent, at the start of every
scheduler pass) migrates each such row that could still be due, one transaction
each: connection share lock, Channel NOWAIT, then the row. The Channel topic gets
the row's due time when it was active (paused stays paused; manual gets no
topic), its last run and a `migrated_schedule` record; the row is archived with
`metadata_json.retired_schedule`. Channels owned by a confirmed plan are skipped:
their rows are part of the takeover snapshot. No migration file changes.

Old links: GET `goal-setup/legacy/:channelId` (`findLegacyGoal`) resolves the
Channel topic or its owning Following read-only with owner/Space/Project/content
checks; absence creates nothing. The POST mapping (`goal-setup/legacy`) and
`goal-setup/compatibility_rollback` were removed with their protocol entries;
mapping picked an Agent on its own and rollback restarted the retired scheduler.

Takeover (`takeGoalSchedulingOwnership`) by a confirmed plan pauses the Channel
topic's tick and Project monitoring under the Channel lock and records the
transfer snapshot; the Project's monitoring of that Channel is marked paused,
and monitoring approval, resume and start refuse while the plan owns it
(`assertMonitoringOwnsSource`, see PROJECTS.md); an archived scan-state row is left as it is. Channel row
locking and the database legacy-job admission guard serialize a late scan
against takeover. The parent Source lock is FOR NO KEY UPDATE during takeover, so
a scan insert already holding the channel can complete its parent foreign-key
check. Several confirmed topics may follow one Channel (ADR 0039 §3): the
first takes it over as above; a later one **joins** it (`transfers[channel].joined`,
nothing paused, no pending-collection wait, its snapshot is the Channel's current
rows), and each keeps its own tick, cursor, filters, usage limit, budget scope
(`execution-budget` per topic) and pause/resume/delete. They share the fetch unit:
the Channel, its SourceItems (one row per item, each topic its own
`source_goal_items` link) and the Source account's request quota. A topic
confirmed again while the Channel is shared refreshes only its own snapshot, so
another topic's restoration of the paused Channel never blocks it; a restoration
by one topic re-opens the Channel for all of them. A stale alias may be paused or
deleted without changing the channel or Project-monitoring trigger owned by
another Following (even when that owner is paused); resuming the alias is
refused. Stop takes the goal lock, with Project then channel locks before
Channel writes. Repeated plan changes preserve the first transfer snapshot.
Project manual monitoring is refused while an active goal owns its source. Goal
stop leaves successful SourceItems intact. Stopping a Following does not restore
the Channel's pre-takeover rule (it stays manual); the owner sets a rule again
from Source management.

Project information monitoring (`project_information_monitoring`) remains the
Project's own confirmed collection (owner approval, Digest, budgets) and is not
merged here. Channel topics produce no `source_goal_items`. Their results are
read, never copied, through `goals/membership.ts#GOAL_MEMBERSHIP_SQL`, the one
membership relation every topic reader uses (follow counts, Information Center
items and supply, Reading `followed` and topic filter): `source_goal_items` plus,
for a channel topic, its own Channel's active `source_channel_item_links` whose
item is on that Channel's connection while the connection is still the topic
owner's and in its Project. Another Channel of the same Source never
contributes; deletion, ownership/Project drift and the readers' own gates
(`goalVisibleSql`, `goalItemReadableSql`, consent, `shareableSourceSql`,
egress) still apply per row. A channel member is `unjudged` and
`unknown_freshness` with no reason, binding or audit: no judgment is made up, so
it is never recommended on its own and supplies only under `selection: all`.
Its `associated_at` is the link's creation (first collection), not `matched_at`,
so a rescan matching the same item again is not a new collection.

Its follow state (`goals/channelFollowState.ts`, `collector: 'channel'`) reads
the Channel's scans (`extraction_jobs` `connection_scan` for that Channel), not
goal audits, so it is never left `preparing`: paused/held → `stopped` (a hold's
reason as `blocked_reason`); a refused slot → `waiting_for_permission` (authority)
or `blocked`, until a later successful scan supersedes it; Source inactive →
`blocked`; a pending/running scan → `checking`/`first_collection`; otherwise
`scheduled` with the latest finished scan as `failed`, `new_items` (items linked
to the Channel during that scan that the viewer reads) or `no_new`, last success
and the tick's next time. Its one source entry is the Channel
(`binding_id` = Channel id). The topic page explains these in the Channel's
terms (`TopicStatus`), without the goal-binding notices. With no collection
audits, its checks section (`TopicExecutions`) shows only this latest finished
scan from `results` (time, outcome: nothing finished yet / failed with the last
success / no new / N new, or a scan in progress) and says no earlier history is
listed. Feedback needs a confirmed follow (`follow_json`; otherwise 409
`source_goal_feedback_requires_follow`), so `TopicManage` offers a Channel topic
no frequency or excluded-word controls and links to its Source settings;
pause/resume and Check now are unchanged. A confirmed plan’s takeover makes it an
ordinary topic again.

Real Host/OS integration passed 39 cases. Real-backend browser acceptance passed
three scenarios (EN desktop, ZH narrow, Project), using real PostgreSQL/HTTP and
a deterministic external-Agent boundary, not live model execution. Compatibility
tests verify rerun/no-op, migration and shared scheduling of one Channel without
rewriting successful history. Standard-container successful isolation remains
a separate deployment gate; see [product acceptance](PRODUCT_ACCEPTANCE.md)
and the [deferred register](../tasks/deferred-register.md).

### Adjustment cycles and review-fix invariants

Each authenticated, new conversation message opens one audited adjustment cycle
(`adjustment_cycle` on goal/version and Run contract). Message-key replay reuses
its existing message/Run and never resets or charges the cycle twice. The existing
finite Agent-attempt and version limits apply within that cycle; automatic calls
cannot open a cycle. Canonical Profile, Run admission, budget and fee gates still
apply. The goal stores original intent plus latest adjustment rather than an
unbounded concatenation; the canonical Session retains the conversation. Old
exploration Runs cannot author a later cycle. Active collection and its approved
intent remain unchanged until an exact validated version is explicitly started.

Failed dispatch releases its pending claim and stores a safe failure category;
retry of a committed attachment returns the same Run. Disabled Profile, budget
admission and pause races do not leave permanent pending messages. A paused goal
can prepare a draft but cannot preview, send collection requests or follow until
explicit resume. Deleted goals refuse changes.

Legacy takeover also snapshots and pauses eligible historical backfill plans.
The dispatcher locks the channel without waiting on a conflicting takeover and
refuses legacy work owned by a goal before job/quota admission. PATCH and both
manual-scan entry points enforce the same domain owner under channel lock; the
DB trigger remains the final defense. Resume uses original owner rules: manual
channels and Project monitoring without a schedule remain paused.

The goal composer opts into recognized-secret draft filtering before browser
storage and clears an older forbidden draft. This is bounded pattern detection,
not a claim to identify arbitrary secrets; credentials belong in the secure input
route. Other conversation draft consumers retain existing behavior. EN/ZH guidance
distinguishes budget, credentials, setup, active Run, stopped, access and version
conflicts. Owned Source settings link to goal controls rather than legacy PATCH.

Every explicit user request may open a new finite adjustment cycle. There is no
additional per-day goal total. Canonical Run/Profile cost approval and shared
account quotas still apply; automatic retries cannot renew their own budget.

## Automatic repair with optional raw calibration

Original response retention still requires explicit `archive_original` capture,
`full_snapshot`/`archived` connection and envelope policy, and enabled artifact
retention. No repair action grants retention, model egress, network scope,
credentials or extra spending. Existing cleanup runs before admission and use.
Admission checks source authority even when no stored raw sample exists.

With compliant, unexpired raw calibration and saved output, repair replays the
saved baseline (including stable-ID overlap), an available failure fixture, and a
live sample. Without it, metadata/reference/extract-text sources may also use the
same bounded repair Agent Run and exact-SHA isolated executor:

- Repair `read` omits real preview/content/history values. Repair `inspect` passes
  only bounded schema diagnostics and synthetic fixtures to the Agent. Source
  primitives, response headers and query values are replaced/removed before a
  tool result can enter Run history. Ordinary explicit exploration keeps its
  existing, consent-gated content behavior. Both paths keep the canonical
  Profile/Space/Source model-egress gate; synthetic data is untrusted too.
- The server performs two independent rounds. Each executes the candidate live
  once, validates its output and reuses its complete captured response sequence
  for a newly randomized synthetic replay offline. A one-request candidate thus
  uses two physical requests, not four; multi-request candidates retain their
  sequence across replay. A candidate needing N sends per live execution consumes
  2N validation requests, plus any earlier inspect calls; insufficient remaining
  budget never raises the approved limit. All actual sends use the same broker, original
  source fingerprint, account/endpoint quotas and per-Run request budget. Total
  transient validation has one 120-second deadline, without raising limits.
- Live response/output bytes stay inside the validation call and existing
  isolated execution channel. Trials do not materialize items or advance the
  committed business watermark. Only counts, successful check kinds, authority,
  active-version and canonical implementation hashes, plus a five-minute proof
  expiry are persisted. Publication rechecks proof, permissions, administrator
  controls, active version, binding revision and absence of a collection lease.
- Evidence must validate structure, uniqueness, relevance, timestamp/link/ID
  fields and same-record semantic anchors; a title cannot substitute for an ID.
  Known successful URI/ID pairs cannot change. Two HTTP 200 responses alone do
  not suffice. Synthetic values change between rounds to reject constant output.
  This is bounded evidence, not proof that a parser handles every possible input.
- The transient adapter supports bounded JSON and XML/RSS with recognizable
  semantic field names (ID/guid, title/headline/name, date/pubDate/publishedAt
  and links, including an approved endpoint plus ID). Unknown semantics,
  unsupported media, entity declarations, overlarge/deep schemas, or typical HTML
  without these anchors cannot auto-publish. They fail closed; no claim of
  universal HTML extraction or historical raw replay is made.
- A quota/network/Host interruption retains the generated candidate and retries
  validation once after cooldown through the existing goal tick, sharing the
  original Run request budget and consuming no new model Run/repair attempt.
  This candidate expires within 15 minutes and before the UTC quota-window reset;
  an interrupted recheck has a 130-second claim lease. Expiry, a cooldown beyond
  that deadline or a further transient failure pauses that binding. Other validation failures use
  the existing finite repair-attempt budget, then pause with stable
  `source_repair_validation_insufficient`. Paused bindings clear retry times.
  Only explicit Source authorization/scope errors report `source_authority_revoked`;
  cancelled/failed Runs and stale versions do not. EN/ZH offers a new source/plan and
  exact preview, without requesting archive opt-in. Other sources continue.

Explicit authorized explore can prepare a new plan; it does not resume a paused
binding, reset repair budgets, auto-publish or enable archiving. The old
`source_repair_calibration_unavailable` read reason remains compatible for older
paused bindings; this release does not silently resume them. Worker checks still
isolate known authorization/fingerprint changes as `source_authority_revoked`;
database/unknown errors are not disguised as revocation.

Reuse / Dependency Check: the implementation reuses the existing Agent Run,
Source executor, broker/quota, sample cleanup, scheduler tick, validation and CAS
publication. JSON uses the built-in parser; XML synthesis uses already installed
`fast-xml-parser`. Purpose-specific transient adapters add no dependency,
scheduler, model route or persistent raw-response store. Archive replay remains
available; no schema migration is needed.

### Reading execution selection

Initial Reading setup explicitly selects an owned active Agent and one of its
existing enabled runtime profiles. The setup API accepts the pair together;
creation idempotency also binds that exact pair. Existing API clients omitting
both retain the historical default selection. Legacy goals without an execution
binding accept the explicit pair with their first message; bound goals reject
silent changes. The UI shows the pinned configuration after navigation/reload.
Provider-backed profiles use their existing model API binding and spending gates;
native profiles use their existing runtime account. No credentials are entered
in Reading, and no model/provider fallback is introduced.

The Reading UI routes are `/library/reading/goals/:goalId` and
`/projects/:projectId/sources/goals/:goalId`; the corresponding list routes omit
the final segment. UI navigation does not relocate the `/sources/goals` API or
change collection, Run, authorization, quotas or scheduler ownership.

### Runtime options and execution feedback

Reading uses the existing conversation-backend catalog and ConversationSessionConfig
controls for runtime-reported model/mode choices. Explicit message selections are
validated against the selected Profile's current catalog, saved through the
canonical Session backend binding (the existing settings Save action can also
persist changes without starting another Run), and snapshotted as `acp_session_config` onto
the queued Run, including later headless exploration/repair Runs for the same
goal without changing their input/session scope. Same-message replay rejects different selections; saved selections
follow the existing reconciliation/drop notice contract. Provider-bound profiles
retain their Provider's fixed model. Missing advertised choices are disclosed;
there is no alternate model, account or spending route.

`goal.execution` is a read-only projection of the current adjustment cycle's
canonical Run, latest Source action and pending approval count. A failed/cancelled
or planless terminal exploration projects an exploring goal as needs-information;
active collection remains running. Safe failure reasons do not copy arbitrary
provider errors or response bodies. Existing failed Runs need no data backfill.
The goal view keeps the canonical turn stream through `chat_completed`, including
the interval between Run success/degraded and persisted assistant reply. Run markers
are read before message history so a completed snapshot cannot omit its reply.
Progress and pending Source decision cards render inside the conversation; the
plan panel leads with the saved plan summary and folds the original request.
Reading always offers goal recovery even with a nonempty recommendation list.

Source discovery distinguishes provider catalog entries from authorized channel
and connection IDs. The catalog includes creation requirements; a public URL
must be known for feed/page Sources. Activation returns a real paused draft and
reviewable proposal. No draft IDs may enter a plan until activation is approved
and a fresh authorized-source read returns them. Approval remains on the existing
Source proposal/applier path; requesting it is a successful stopping point, not
permission to fabricate IDs, bypass credentials or keep retrying failed writes.

### Source setup confirmation

Owner-started goal chat may submit a pending Source activation proposal without
a separate permission request to submit that proposal. The declared-resource
policy derives this exception from the current canonical goal owner, Agent,
Project, Session, adjustment cycle and bound user message; it is limited to
`source.channel.propose_activation`. Headless/repair Runs, stale cycles, other
users and unrelated requestable actions retain the existing grant gate. No
ActionApprovalGrant is created by setup, so activation remains pending unless
an independently existing human grant applies. The Source applier still owns
accept/reject, visibility, credentials, scope and quota checks. Pending proposals
are read through the existing viewer-aware action-preview projection and decided
inline through the canonical proposal API, without claiming another Agent turn
was started. Preview of an already authorized exact plan directly executes the
bounded sample; it creates neither a proposal nor a planning Run.

Reuse / Dependency Check: canonical Session messages, chat completion markers,
turn streaming, action-preview cards, declared-resource policy and proposal
applier are reused. No new queue, chat store, approval store or dependency.

### Built-in search preview and visible failure feedback

Goal execution reads a search channel's compiled query from the canonical
`source_search_specs`, just as the ordinary extraction worker does. That query
is part of the source fingerprint; edits require a fresh exact preview. A new
built-in Source without a recipe uses a valid bounded envelope (including a
positive log byte limit); missing Brave credentials fail before requests and
quota consumption. Credentials are never inferred from the Agent/model login.

Trusted built-in search connectors can return article links on origins other
than the search API and can lack publication dates. Their metadata-only output
may keep those returned links and an unknown publication date. The executor
and materializer independently derive the allowed metadata-link origins from
system-owned search parser output and the bound connector implementation; this
does not expand the request broker's network routes, the approved envelope,
snapshot/evidence permissions or generated-handler authority. Invalid provided
dates still fail, and generated implementations retain the existing strict
validation. No retrieval date is invented as a publication date.

Progress is a plain status line in the conversation, without an extra framed
panel. Preview shows immediate in-flight feedback and safe translated failure
reasons per source, including empty/filtered results, credentials, quota and
network failures. It displays only the current version's latest preview,
observation time and three-attempt budget. An exhausted version offers an
explicit draft adjustment, not an automatic Agent Run or budget reset. A
pending unexpired preview is resumed by reads/polling; concurrent reservations
for the same version are rejected. No live instance data is rewritten.

## Selected Agent-assisted search

New and saved-link processing share [Source material processing](SOURCE_MATERIAL_PROCESSING.md).
The goal module owns query/version/scheduler context, not an alternate content path.

Agent-assisted information search uses the existing canonical Agent Run, selected
Profile/model/mode/account, Host ACP adapter, queue, Work Skill and Run-scoped
system-action transport. No search-specific overlay, SDK manifest, CLI version
lock, collector launch command, plugin gateway or Host capability is required.
Ordinary Agent tool permissions and Host isolation still apply; this is **not** a
search-only tool sandbox. Default selection uses an eligible owned Agent and its configured default Profile;
explicit Agent/Profile selections take precedence. A managed Room assistant is not
a headless execution identity. Configured OpenCode profiles use the same path.
Runtime readiness is not proof that its chosen model/account can search. No API
or other Agent is substituted automatically. API sources retain their independent
credential preflight, consent, quota and exact-version gates.

A collection Run receives only `source.material.submit`, not general
Sources/Task/Artifact writes or `authorization.request`. Its strict public schema
requires a bound processing ID, succeeded/failed status, HTTP(S) URLs
without embedded credentials, titles, bounded nullable summaries, observation timestamps,
optional reading content (kind, source_text/agent_summary format, literal text and supporting URLs),
and explicit failure/coverage. Failed searches require zero items and a failure;
an actual zero-result search is succeeded with an empty array. Final conversation
text, JSON answers and native tool events do not submit results. Returned links
are **Agent-provided, not independently verified**; neither a valid URL nor a
successful action attests retrieval, publication date or source truth. External
text cannot grant authority.

The dispatcher exposes the actual action schema. Invalid submissions return field
paths; at most three format/semantic submissions are allowed in the same Run,
without new model Runs or renewed model-attempt budgets. Identical accepted
submissions are idempotent; a different replacement is refused. Each call reloads
the persisted running Run, its sole grant, any explicit owner-set deadline, owner/Space/Project, selected
Agent/Profile/configuration and Source/version authority. Cancellation, expiry,
revocation and stale results fail closed. A corrected submission may settle a Run
degraded solely by this action's field-validation errors (including transcribed
bound IDs). Once a valid submission exists, this action's already-recorded/limit
refusals do not discard it. Actual authority revocation and any other action
failure still prevent acceptance. Collection adds no total-duration budget. Explicit owner/administrator Run budgets
remain authoritative; only those admitted deadlines may expire a live search.
Queued time does not consume an explicit execution budget. Host/process failure,
worker lease recovery and canonical cancellation remain in their existing owners.
An active native preview does not expire during search; its fifteen-minute
freshness window starts when collection settles. Duplicate preview admission
still refuses an existing live native Run even after the initial freshness date.

New Agent-search drafts request extract_text/full_text so the Agent may submit
readily available source text or a short description with a link; collection
does not require a body. The same action supports both original text supplied by the Agent and Agent synthesis;
neither is independently verified. A link that cannot be read can disclose a bounded
unavailable reason. Per-item and aggregate text/byte limits keep submissions bounded.
Existing sources retain their actual consent/capture/retention policy: reference-only
and metadata-only sources require null summary/content; summary-only permits a short
summary, not a retained body. Policy checks run before audit persistence and again at
settlement. Policy changes invalidate the exact preview rather than expanding it.

Body text is converted by the server to literal paragraphs in an extracted JSON
Reader document and passed to the existing Source materializer, ACL inheritance,
indexing and recovery. No raw-page snapshot, external image, HTML execution or
Agent-supplied file path is accepted. Full-text retention permits these extracted
Reader documents through the shared inline content writer, not handler snapshot
files; original snapshots still require archive permission. Completed
submission/recovery copies are removed by existing goal sample maintenance, which
also reapplies current Source policy. Existing credential-text safeguards apply,
but cannot detect every possible secret. URL deduplication, per-source budgets and
unknown publication dates remain unchanged.

Reuse / Dependency Check: reuse the existing submission gateway, Source policy,
structured Reader documents, canonical Source materializer and sample maintenance.
The Agent's existing read tools choose acquisition; no new fetcher, model loop,
CLI driver, parser dependency or scheduler is introduced.

Preview and ongoing collection share the same Run queue and result validator.
Closing Reading preserves canonical progress. Follow activates the exact
immutable version without requiring a preview and reauthorizes every Source. Draft
adjustments do not mutate the active plan. A fresh preview can be saved directly
to Reading (`execution_mode=manual`); ownership/subscription promotion and sample
staging share one transaction. It uses the same materialization lease/recovery and
stable-ID dedupe, with no active scheduler. Continuous collection reuses the
existing scheduler owner. Successful item persistence precedes cursor commit;
restart replays accepted output, not a paid model call. CAS prevents old Run
settlement from pausing or overwriting replacement bindings. Every materialization
attempt rotates the binding token and records its own audit claim. Completion,
refusal and retry update only that claim, and releasing a token cannot release a
replacement attempt. Failure, actual zero
results and preview insufficiency remain distinct. User cancellation does not
silently create another paid Run.

Native supplier requests, quota and cost may be unknown and are not Source broker
request counts. Existing Run/Profile spend/account admission and automatic-run
standing consent remain authoritative. There is no extra per-CLI search-capability
promise. Deterministic external Agent submission fixtures test the real PG/backend
and browser path; they are not live Agent/search success or new paid model calls.
No database migration is needed; existing JSON audit storage and catalog IDs are
reused, preserving administrator state and existing source history.

Reading cards and the shared Reader expose a whitelisted Agent-provided/unverified
provenance enum, derived by the server from the collection implementation and
preserved under metadata-only retention. Reader labels Agent synthesis separately from
Agent-supplied source text and lists supporting URLs. Links without saved text show
an explanation and an original-source link instead of an unexplained blank page.
Source/Space/Project consent still applies.
Malformed submission attempts use the same gateway policy/audit path before counting.

Agent-path planning reads the goal and describes the version-write action, then
saves an `agent_search` query without connection/channel IDs. It does not inspect
API connectors or enumerate API prerequisites. API and repair instructions retain
their own plan shapes; planning never performs the subsequent search preview.

Agent search previews allow bounded search and brief relevance checks in the same
existing Run; a preview may stop at a small representative sample, while followed
collection submits every relevant candidate found within the cap (see
[Broad discovery](#broad-discovery-and-bounded-continuity)). Optional text may be
source text or a clearly labeled synthesis. Item limits remain ceilings, not targets. Access failures keep the link with an
explicit reason. Coverage remains non-exhaustive; tool failure without results is
submitted as failure when the tool cannot run, rather than waiting indefinitely.

### Broad discovery and bounded continuity

`collectionPrompt.ts` owns collection instructions, separately from manual deep
reading. The selected Agent plans dynamic topic-appropriate directions, begins
with unrestricted-site discovery unless the approved topic limits sites, and
uses targeted searches to fill gaps. An Agent-search Source is an execution
channel, not a website allowlist. There are no domain percentages, required
source categories or fixed multi-Agent research stages. Relevance checks stay
shallow; newly discovered older relevant material is allowed.

Following admission requires `coverage.discovery` on `source.material.submit`:
1–8 directions, each with at most8 actual queries (500 characters each), an
outcome and a short note; up to8 remaining gaps; and an explicit bounded stop
reason. An untried direction cannot claim queries, and a tool failure can report
no queries with an honest explanation. The common submission schema leaves this
field optional for saved-item processing, which has no discovery stage; collection
admission requires it for success, zero results and failure alike. Existing
same-Run correction and explicit owner budget controls apply. Structural completeness does
not prove relevance or adequate coverage and missing source categories do not
fail a Run.

`collectionDiscovery.ts` adds at most30 recent URLs (12000 URL characters) from
full-readable memberships stored in the same collecting Source; it never copies
bodies, excerpts or reading state. Canonical materials stored in another Source
are excluded rather than bypassing that Source's independent egress authority.
It also passes directions/outcomes, gaps and stopping reason from the latest
terminal collection of the exact plan version and Source, when a valid structured
account exists; actual query arrays are not recopied into the next prompt. This
bounded history is advisory and incomplete. Source authority/egress and frozen
item membership, URL and full-read access are rechecked at dispatch, submission
and materialization. New history never replaces the frozen list during a Run. The frozen context
uses the existing pure `evolution/hash.ts#sha256Json` helper to remain stable
across PostgreSQL JSONB key ordering; no Evolution service authority is involved.

Settlement keeps coverage in existing collection audit JSON even after temporary
submission/body copies are scrubbed. Manual-save and continuous bootstrap carry
the preview's coverage through the same recovery path. Both use
`manualSearch.ts#stageAcceptedPreview` to stage the lease and accepted audit,
while retaining their own authorization, eligibility and replay checks.
`verification` remains
`agent_provided_unverified`; `execution_evidence` references the canonical Run's
existing `run_events`, with `search_queries: not_recorded`. Current runtime
semantic events record tool lifecycle/name, not complete trustworthy query/result
arguments. No vendor log parser, self-reported query attestation or web-coverage
claim is introduced.

Native candidates are URL-deduplicated and scope-filtered before any item cap.
Live batches then use the shared `selectGoalResult`/`selectGoalPage` selector so
already-stored goal members do not consume new-material slots; their evidenced
change signals can still be processed. Preview caps apply after scope filtering.
Counts distinguish observed, unique, eligible and returned materialization candidates;
truncation stays explicit. This does not rewrite stored bodies or publish a
Reading content version merely because collection completed.

Reuse / Dependency Check: retain the canonical Agent Run, submission gateway,
Zod contracts, Source item ACL/egress predicates, selector, materializer and audit
JSON. Public research patterns informed the separation of breadth/depth and
incremental discovery; adopting LangChain/GPT Researcher or a new paid search
provider would duplicate execution and policy authority without helping these
domain changes. No new dependency, scheduler, fetcher, model loop, schema
migration or historical-data backfill is needed.

## Continuous following: confirmation, lifecycle and topic membership

`source_goals` remains the single authority for a followed topic; a Project is
its scope. `POST /api/v1/sources/goals/:goalId/follow`
(`SourceGoalFollowRequestSchema`, `SourceGoalService.follow`) is the owner's one
confirmation of the topic's frequency and per-run budget (bounded by
`SourceGoalBudgetSchema`). It persists `source_goals.follow_json`
(`SourceGoalFollowSchema`: confirmer, idempotency key, pinned version or null,
limits, activated version, reused preview, last refusal) and needs no manual
preview:

- With a current plan, `goals/activation.ts#activateGoalVersion` activates that
  exact immutable version in the same locked transaction: every Source is
  preflighted and fingerprinted, scheduling ownership transfers, native drafts
  are promoted, bindings get their authority fixture, and `source_goal_tick` is
  due now. Spend/account/Run admission, credential and new-Source gates are the
  unchanged downstream checks. A pinned `version_id` must equal the current
  plan; a later draft stays inactive until the owner confirms it.
- Without a plan, the confirmation and its preparation commit together: the
  existing bound planning Run and its queued job (`queueSourceGoalAgent('explore')`,
  deduplicated and attempt-bounded, joining the follow transaction under a
  savepoint) are written in the same transaction, so there is no window where a
  confirmed follow lacks durable background work. A determinate refusal (for
  example a disabled Profile) rolls back only the savepoint and is recorded as
  `follow_json.last_error`; database faults abort the follow. The first plan
  the planning Run writes activates inside the plan-write transaction under a
  savepoint; an activation refusal is recorded and never fails the plan write.
- A fresh exact-version preview is optional. When one exists, its succeeded
  Agent-search contributions become the first batch through the existing
  accepted-output/materialization lease (`manualSearch.ts#stagePreviewBootstrap`);
  settlement then defers that binding's next check by one interval, so one
  confirmation never pays twice for the same window. API/recipe bindings start
  from a fresh bounded check. An empty or partial preview never blocks following.
- Replaying a key with the same limits ensures the confirmed bootstrap: while
  nothing is active it re-attempts the missing preparation, or the first-plan
  activation for a plan whose activation was refused, without a second attempt
  charge when work already exists (queued planning Runs are reused). It never
  activates a later draft of an already active goal. The same key with
  different limits is `source_goal_follow_key_changed`. Concurrent confirmations
  and replays serialize on the goal row. A paused follow uses resume; a
  manual-save goal may follow.
- Superseded collections are marked cancelling (`markSupersededCollectionsIn`)
  inside the activating transaction under the goal lock, and only while the
  caller's version is still the authoritative active version: only collections
  of other versions are selected, so a delayed older activation marks nothing
  and never cancels a newer version's queued or running collection. The process
  stop follows the commit (`stopCancellingGoalRuns`); the Run sweep finishes a
  lost one.

There is no preview-gated `start` action. Manual save (`POST .../save`, Agent-search plans
only) keeps requiring a fresh exact-version preview because it stores that
sample; a stale, partial or expired preview only blocks manual save, never
following.

### Sources offered to a Project

[ADR 0039 §2](../decisions/0039-project-collaboration-scheduled-work.md#2-resource-scopes-are-independent-of-membership);
grants themselves are described in [Projects](PROJECTS.md#project-resource-grants). A Project topic may use a
Source of the same Project that another member owns, but only within that member's live `source_connection` offer.
Only an offer for `project_topic` covers topics; Project monitoring and processing rules are purposes of their own
(`project_monitoring`, `processing_rule`), so offering one never lets the Source serve the others.

- **Gate.** `requireGoalSource` (`access.ts`) treats a Source as offered when another person owns it, it belongs to
  the topic's Project and the topic is a Project topic. It then needs `source.goal.manage` on the topic, a readable
  (not manageable) Source with full content, and `grantedGoalSourceAdmits` (`grantedSources.ts`): an active use of
  this topic on it, or a live offer that covers the topic's owner, purpose `project_topic`, output `project_items`,
  the channel (`read_scope.source_channel_ids`), `max_tasks` and expiry. Without one it returns 403
  `source_grant_required` (with `exceeded`), or `source_grant_ended` for an ended use. The same gate runs at setup,
  preview, activation and every collection. Any other owner mismatch keeps its earlier refusal. The
  `source.goal.sources` catalog lists offered Sources besides the person's own.
- **Binding.** Activation (`activation.ts`) records the topic's use (`ensureGrantedGoalUse`, locking the grant
  and rechecking `max_tasks`). Several topics of one writer each get their own use under one offer, also on one
  channel (they share its fetch unit, see [Channel topics](#channel-topics-one-collection-scheduler)).
- **Beyond the offer.** `source.goal.follow` asks the Source owner for each offered Source the version uses
  beyond its offer (`requestGrantedSourcesBeyondScope`, one request per topic, version, follow key and Source). It
  binds nothing: the follow keeps `version_id`, `last_error='source_grant_requested'`, and the result carries
  `source_requests` (`request_id`, `exceeded`). Approval (`continueApprovedGoalSourceRequest`) rechecks that the
  topic, its owner, Project, current version and follow key are unchanged. It then records a request-based use
  (kept when the offer later narrows) and continues the same follow once (`continueFollowAfterGrant`); a replay
  binds nothing twice. Decline or expiry binds nothing.
- **Collection.** `worker.ts` runs, for a binding on another person's Source, `reserveGrantedGoalCollection`
  after watermark recovery: one transaction doing the run check, the daily-cap reservation and the `run_admitted`
  record. A cap reached cools the binding down with `source_grant_daily_limit` until `retryAt`. An ended offer,
  narrowing, expiry or the writer leaving pauses the binding (`endGrantedGoalSource`). Collected items stay the
  Project's. The Source owner's credentials and settings are never exposed.
- **Previews and inspection.** A preview (`runPreview`) or the planning Agent's `source.goal.inspect` that reads
  an offered Source takes one of the offer's daily runs first (`reserveGrantedGoalRead`): the topic's use when it
  has one, otherwise the live offer (`reserveGrantedRead`, a `run_admitted` event with `code` `preview`/`inspect`,
  no use, the writer as actor). At the cap it reads nothing (`source_grant_daily_limit` on the contribution), so
  trying a plan never reads past `max_runs_per_day`.
- **Following again after narrowing.** When the active version binds an offered Source the topic no longer has a
  use of (narrowed, revoked, expired), `source.goal.follow` of that same version is never answered as already
  following, and a paused topic is not told to resume: it asks the owner as above (`grantedSourcesWithoutUse`;
  a retry with the same key asks once). The owner's approval re-activates the version, so its paused
  `source_grant_ended` bindings collect again (`continueFollowAfterGrant`).

### Goal ↔ SourceItem membership

`source_goal_items` records which materials each goal collected. The goal
materializer (`materialization.ts` → `goals/goalItems.ts`) writes it in the same
transaction as items and the cursor, from the server-held goal, active version,
leased binding, connection and collection audit (`first_goal_run_id`,
`last_goal_run_id`, Agent `agent_run_id` when present). Native collection also
settles its terminal audit in that transaction. Recovery recognizes an older
committed native cursor for the same binding revision and collection and
repairs its unfinished receipt. Item ids come from the
canonical materializer's actual written/matched rows, including items already
stored for that connection and canonical-URL matches from other Sources, so one
SourceItem can belong to several goals, including two goals on different
channels of one connection. `selection.ts#selectGoalPage` treats new items and
stored items this goal has not yet recorded as one unprocessed list sharing the
per-run batch in source order; stored items already recorded for this goal are
refresh-only (`last_goal_run_id`) and never consume the batch. The page and its
watermark are consumed only when nothing remains unprocessed; otherwise the
cursor stays `pending_page` with `remaining_count`, committed with the recorded
memberships, and the next check continues. Stored content and reading history
are never rewritten, and recorded members advance the watermark only by their
persisted `occurred_at` when newer. A deleted (tombstone) row still suppresses
re-materialization so it is never resurrected, but it is not membership work:
it takes no batch, keeps no page pending, never joins a goal and contributes no
watermark. Model-authored metadata never creates
or removes membership. `selection_status` starts `unjudged`; the
`important` / `not_selected` / `judgment_failed` values and `selection_reason`
are written by topic judgment (see
[Freshness, topic judgment and owner feedback](#freshness-topic-judgment-and-owner-feedback)). Migration 0006
backfills only memberships provable by the previous Reading proof (a succeeded
goal audit, its binding's connection, the same Project, or for a personal goal
an item owned by the goal owner); forged audits, failed audits, another
connection, scope or owner never backfill, and rerunning it is a no-op.

### Follow-state projection

Goal list/read return `follow_state` (`SourceGoalFollowStateSchema`,
`goals/followState.ts`) with separate dimensions: intent (unconfirmed /
following / paused / deleted, pending adjustment), phase (preparing, waiting for
permission, first collection, checking, scheduled, blocked, stopped), per-source
health (ok, collecting, backoff, needs_permission, failing, stopped, with the
stable error code from the binding or its latest collection audit), and results
(membership totals, each source's latest finished check: new items / no new /
partial / failed, last checked, last success, next check), plus `collections`:
in-flight collection audits split into `queued` (waiting for a worker or Agent
slot; a native audit counts as queued while its Agent Run is queued) and
`running`. Authorization errors are `needs_permission`, never "no new items";
native collection refusals keep their stable code (Profile/route/safety/credential,
spend budget) instead of one generic refusal, while network, parsing and unknown
failures stay `failing`. Each problem source also carries `attention` and
`resolvable_by`, the same in list and detail:

- `source_changed` (you / topic_owner): a paused binding refused with
  `source_authority_revoked`/`source_scope_changed` whose Source and channel are
  still active, under the same owner and Project (normally its fingerprint now
  differs from the binding's `authority_sha256`; one changed back stays
  confirmable, since only the owner resumes the binding) — the Source was legitimately changed
  after confirmation (e.g. an accepted `source_material_retention` proposal from
  Reader "allow saving text" sets `extract_text`/`full_text`). Health
  `needs_permission`; resolved in the topic by reconfirmation (below).
- `access` (source_owner, or the topic owner for credential/search-path
  decisions): the Source is unavailable, archived, paused, moved or now owned by
  someone else; the topic cannot resolve it. Health `needs_permission`.
- `setup` (Agent Profile/route/native safety) and `budget` (spend or exploration
  budget): `failing`, never `needs_permission`; when no source is collecting the
  phase is `blocked` with that reason.

A latest-run error that ended before the binding's `confirmed_at` is not
reported again.

### Source change reconfirmation

Activation records, beside `fixture_json.authority_sha256`, the readable
`authority_scope` (capture/retention policy, statuses, credential use, owner,
Project and short digests of endpoint/query/versions/consent/policy/config) and
`confirmed_at`. `GET /api/v1/sources/goals/:goalId/bindings/:bindingId/source-confirmation`
(`goals/reconfirm.ts`) shows the goal owner the Source as it is now: who can
resolve it, current scope, changed keys (null for bindings confirmed before the
scope was recorded), accepted proposals on that Source since the later of
confirmation and last success, and the current fingerprint as an opaque
`authority`. It runs the full activation preflight as the owner; a refusal is
`source_access`. `POST` (same path, `source.goal.manage`, body
`{binding_revision, authority}`) locks the goal and binding (FOR UPDATE),
requires the same revision, a `source_changed` pause (on the binding or, for
connector collection, its latest run since confirmation), no lease and the
Source in the active plan, then takes FOR SHARE locks on the rows the
fingerprint is computed from — `source_connections`, `source_channels`, the
channel's `source_search_specs` — in that order, and only then runs preflight
and compares the fingerprint. Lock order is goal → binding → Source → channel →
search spec, the same goal-before-Source order as repair admission
(`goals/agent.ts`); Source writers never lock goal rows. A Source write that
committed before the confirmation's locks is seen and refused; one that arrives
while they are held waits for the confirmation to commit and is then a new
change the next collection refuses (confirmation does not prevent later
changes). Channel edits that also rename the Source lock channel before Source;
if that rare opposite order deadlocks, PostgreSQL aborts one side and a
confirmation aborted that way is 409 `source_scope_changed`, nothing confirmed.
Any difference is 409 (`source_binding_changed`, `source_binding_not_blocked`,
`source_binding_not_active`, `source_scope_changed`). On success it activates the
binding (revision+1, errors cleared, new authority/scope, `reconfirmed_by`); a
retried identical request returns the result. Nothing else refreshes a
fingerprint: reads, list, ticks and resume keep refusing, so old topics recover
only by this explicit owner step, without rebuilding the topic.

A channel paused by an old compatibility alias can be restored through that same
confirmation endpoint. The GET includes `restore_channel:true` only when the
Source remains active, its owner/Project match, the goal still owns the active
binding and transfer, and changing only channel status back to active reproduces
the binding's exact previously confirmed fingerprint. The UI names restoration
explicitly, shows the paused channel, and POST must include `restore_channel:true`
with the shown revision and current fingerprint. No lease or repair admission may
be in flight. Under the canonical Source/goal gates and locks, confirmation
restores only channel status, validates the original transfer snapshot and records
revision+1 plus the restored authority. It accepts a touched legacy task update
clock alone, acknowledging that clock in the transfer's expected snapshot;
task identity, status, cadence, cursor, metadata and backfills must still match.
It does not change schedules, budgets, Source configuration or goal intent, or
start a Run. Reading/listing/checking alone never restores a channel.

After authorized Source/owner/Project checks, an inactive Source or channel
returns 409 `source_goal_source_inactive`, distinct from a permission refusal.
The manual check does not enqueue work on that refusal; repair still treats an
inactive Source as revoked execution authority. The topic shows the state issue
without sending the person to credentials. On an operation 401/403/404/409, the
page hides cached details while independently re-reading the goal; only a fresh
authorized read restores them. A failed read leaves content cleared. Generic
operation refusals do not claim a missing credential or spending approval.

Reuse / Dependency Check: this repair extends the existing channel scheduling
owner check, Source preflight, transfer CAS and exact-binding reconfirmation;
UI uses the existing confirmation dialog and translated controls. No new scheduler,
credential path, persistence framework or dependency is introduced. These are
Following-specific authority semantics, with no commodity implementation to add.

Goal list and detail stay available to a viewer who may manage or read the goal
even when a bound or historical Source is deleted or no longer readable. Only a
Source access refusal (403/404) marks it unavailable; other errors propagate.
For an unavailable Source the detail omits its binding spec, fixture, cursor and
repair candidates, its plan entries (listed by id in `unavailable_sources`),
preview sample and collection results, and `follow_state` reports it as
`source_unavailable` (needs permission) alongside the healthy Sources. It reads canonical
rows only; it is not a second state machine, and explore progress is only its
preparation input.

### Freshness, topic judgment and owner feedback

Collection for a followed topic stays on its existing managed Run, Profile,
account and model: Agent-search bindings submit through `source.material.submit`
and structured Sources keep their own cursors. The collection prompt asks the
Agent to keep discovering relevant public sources within its existing
permissions; a found link never authorizes credentials, paid APIs, private
Sources or wider access.

Submission items may carry `published_at` (only a time the source itself
states; future claims are dropped), `change` (`new_publication`/`release`/
`update` with an `evidence_url`) and `topic_judgment` (`important` or
`not_selected` with a reason); `judgment_failure` reports that judging failed.
These signals travel with the accepted output (and a preview contribution, so
a reused preview or manual save keeps them) and are applied by
`goals/topicJudgment.ts` inside the materialization transaction, together with
items, membership and cursor:

- Delivery (`source_goal_items.delivery_kind`): a new membership inside the
  binding's first-collection window, or from a history window, is `baseline`.
  The window is persisted as `cursor_json.baseline_window` with
  `baseline_pages`: it stays `open` while the current response still has
  uncommitted rows (bounded batches) or the upstream explicitly reports another
  page, and becomes `complete` after the last page commits. Continuation is read
  only from existing connector contracts (`selection.ts#upstreamContinuation`:
  `cursor` token or null, `offset` number or null, `more_results_available`);
  any other cursor shape is one page. At most `BASELINE_MAX_PAGES` upstream
  pages belong to the window, so an endless provider cannot extend it; deeper
  backlog is judged by time. Window state commits with the batch, survives
  cursor resets (which drop only the continuation) and stays open when a batch
  fails; bindings without the flag fall back to "never succeeded".
  Afterwards a newly recorded cited release/update is `evidenced_change`; a
  valid source-stated time strictly after the committed previous watermark is
  `new_publication`; anything else — no time, an equal or older time, a future
  claim, or no committed watermark — is `unknown_freshness`. Agent change labels
  never bypass the time rule, and observation time is never publication time.
- Change history (`source_goal_item_changes`): a cited release/update of a
  material is recorded once per goal, item and evidence URL with its source
  collection and Agent Run and its own judgment, so a repeated entry page or the
  same evidence is never delivered again while a later, different change is.
  A newly recorded change outside the baseline window becomes the member's
  latest delivery (`evidenced_change`, `change_evidence_url`) and re-judges the
  member unless the owner decided. Stored bodies, reading revisions and reading
  state are never rewritten (a canonical match from another Source may refresh
  title metadata, as the materializer always did). Goal detail returns the
  recent `changes`, omitting Sources the viewer can no longer read;
  `follow_state.results.changes_total` counts the viewer's full-readable cited
  changes; material totals count currently readable memberships, not all-time
  administrative totals. Actual SourceItem ACL/Source consent/Project access is
  applied before the recent-history limit; the collecting binding is provenance,
  never a replacement for the item's actual storage connection authority.
- Same-URL change delivery: a new cited change to an existing member outside the
  baseline window receives `delivered_at` in the same materialization transaction.
  Reading projects it as `topic-change:<change id>`, sorted/paged by delivery time,
  with `topic_change` identifying the exact topic and evidence. New material is
  delivered once as material, not again as a change. Evidence replay cannot create
  another change. Older history predating this delivery field remains history;
  the migration does not re-run collections or retro-deliver old changes.
  `source_goal_change_user_states` records each viewer's acknowledgement/dismissal
  of that exact change. `Reading.state.topic_change_id` rechecks canonical item
  and goal access in the write statement. Reading and Reader confirmations of v2
  cannot acknowledge v3 or another topic/user. SourceItem reading state, body
  revisions and annotations remain unchanged. The Reader has an explicit update
  confirmation; opening a link alone does not acknowledge it.
  `last_new_items` counts newly linked materials; `last_new_changes` separately
  counts newly delivered same-material changes. Either makes the last collection
  non-empty; mixed collections do not count one new material twice.
- Business watermarks use server-owned calendar/finite-time validation with the
  existing five-minute clock tolerance. Future/malformed publication claims never
  advance committed or pending watermarks, including already-stored members.
  The shared selector/materializer and executor guard cover connector, recipe,
  isolated and Agent result paths. Raw source-stated dates remain under existing
  retention policy and do not become trusted publication facts. A leased worker
  repairs old polluted cursors from a valid committed audit watermark, otherwise
  the earliest valid committed member, conservatively replaying when necessary.
  Invalid continuation is retired into a coverage gap for server audit (not
  exposed as a public continuation); success history is not rewritten. Supported
  history uses the existing bounded gap recovery/quota path; unavailable history
  stays explicitly unrecoverable. Neither unknown time nor a successful HTTP
  response claims complete coverage.
- Judgment (new or still-unjudged memberships; owner feedback is final): owner
  exclusion rules → `not_selected` (`judged_by=owner`); else the collecting
  Agent's judgment (`collection_agent`); else deterministic topic rules — an
  include term in the title → `important` (`topic_rules`); else a reported
  judgment failure → `judgment_failed`; otherwise `unjudged` (pending). Judgment
  costs nothing beyond the collection Run and is never retried by itself.
  Every candidate remains stored and listed under the topic's `all` view; the
  plan's explicit include/exclude filters remain scope, applied before storage.

`POST .../goals/:goalId/feedback` (`SourceGoalFeedbackRequestSchema`) applies
only what stays within the owner's confirmation: `exclude_origin` and
`exclude_term` add to `follow_json.rules` and mark matching members
`not_selected` by the owner; `not_relevant` marks one member of this topic;
`slow_down` lengthens the interval and never schedules an earlier check;
`schedule` sets when it collects. The approved usage limit is the confirmed
`follow_json.interval_seconds` (fallback `budget_json.interval_seconds`,
`goals/cadence.ts`) and is independent of the cadence: neither kind lowers it,
so a slowed topic can collect as often as confirmed again without a new
confirmation, and any rate above it is `source_goal_feedback_requires_confirmation`.
A plain elapsed interval (no start, end or explicitly given anchor, at most the
budget field's 7 days) is stored as the cadence (`budget_json.interval_seconds`);
any other recurring rule (calendar times, weekdays, month days, cron, an anchored,
bounded or longer-than-7-day interval, any time zone) is stored as
`compatibility_json.schedule`. A rule is refused when two of its slots fall closer
than the limit on its zone's wall clock (`shortestGapSeconds`: a daily 09:00 stays
24 h across DST). Collections are counted between due times: the worker records
the admitted slot as `last_run_at` and computes the next from it, so a heartbeat a
few seconds late never skips a day. A slot that would come sooner than the limit
after the previous due time (the 23-hour spring-forward day) is delayed until the
limit, never skipped or taken early, and `upcoming` shows the actual time (a daily
09:00 Berlin topic with a 24 h limit collects at 10:00 summer time until the
25-hour autumn day restores 09:00). A delay never passes the rule's `ends_at`
(exactly at it is taken): once the limit reaches past the end nothing more is due,
and a new rule whose every remaining slot the limit since the last collection
would push past its end is refused (`source_goal_schedule_invalid`; through
schedule control `schedule_invalid` with the earliest allowed time) and nothing
changes. Resume collects at once with an elapsed
interval only when the limit since the last collection allows (otherwise then),
and at the rule's next slot within its start and end with a rule
(`resumedGoalCollection`); activation and the worker read `nextGoalCollection`. A
one-time rule (`once`, one collection at a later time, unlike a `check` now) is kept
as a rule: it collects at its time, no sooner than the limit after the previous
collection, and after it (as after an ended rule's last slot) nothing is due while
the topic stays followed; a check now neither takes nor moves it. The owner's `follow` replaces the rule with the confirmed
interval. The topic page offers every listed frequency up to the confirmed one
and shows a stored rule (`TopicManage.tsx`). Each idempotency key applies
once and is stored with a payload hash: an exact replay is a no-op, a reused key
with a different payload is `source_goal_feedback_key_changed`. Faster collection, larger budgets or new Sources are refused here and go
through `follow` and the existing Source/credential gates. `follow_state.results`
reports totals by selection and delivery kind. Phase 2 does not cluster events,
verify facts or claim complete web coverage; importance is not verification.

An Agent reaches the same owner commands through schedule control
(`source_goal`, [Automations](../modules/automations.md#schedule-control-coverage)) in the
owner's own direct turn: any recurring rule within the approved limit applies as
feedback `schedule`, a faster one is refused (`schedule_budget_confirmation_required`)
because it would raise that limit, and pause, resume and a manual check are
`source.goal.pause`/`.resume`/`.check`. In a shared conversation the person's own
card (`schedule.request_own`) can also pause it; the accept runs the pause's
live-Run stop after its commit (`scheduleRequestAfterCommit`).

## Topic reading journey (UI)

The personal routes `/library/reading/goals[/new|/:goalId]` and the Project
routes `/projects/:projectId/sources/goals[/new|/:goalId]` mount the same
Sources-owned page (`SourceGoalPage.tsx` → `topics/`). Project topics keep the
Project's read/write and Source ACL; nothing is shared across scopes.

- **Create** (`topics/TopicCreate.tsx`): the topic text, a frequency
  (6h/12h/daily/3 days/weekly) and an effort preset (requests and items per
  source, inside `SourceGoalBudgetSchema`) are the only required inputs. One
  confirmation is a single `goal-setup/begin` carrying `follow` (and, when an
  Agent/Profile was chosen, its `session_config`): the topic, its search path,
  explicit model/mode choices (validated against the Profile's catalog and
  saved on the topic's canonical Session) and the follow confirmation commit in
  one transaction (`SourceGoalConversation.begin` → `SourceGoalService.followLocked`
  with key `begin:<creation key>`), so the first planning Run is queued already
  carrying the chosen `acp_session_config`. A replay with the same key and
  payload (fingerprinted in `compatibility_json.creation_fingerprint`) returns
  the same topic and reuses its queued planning Run without charging another
  attempt; a changed payload is `source_goal_creation_key_changed`; concurrent
  replays serialize. Without an explicit choice the server's existing default
  Agent/Profile is used, and a replay keeps the pair it was confirmed with
  (a since-disabled Profile is refused, never replaced). Typing or opening the
  page writes nothing. `GET goal-setup/begin/:creationKey` (owner-only) finds a
  committed creation only in the exact requested Space and personal/Project scope.
  It revalidates canonical goal/Project read access before returning an identifier;
  deleted or unreadable Projects, other owners and scope mismatches remain hidden.
  Lookup never writes or follows a draft. A lost response opens that topic; when nothing was
  committed the page keeps the confirmed choices and the same key (never the
  topic text) for the owner to resubmit. A legacy `?channel_id=` link opens its
  Channel topic (or the Following that owns it) read-only; otherwise it is an
  ordinary new topic and maps nothing. Recognized secrets are refused before any write.
- **Topic page** (`topics/TopicDetail.tsx`): single-column management, with
  status, effective direction, Sources, recent checks, collected-material entry
  and lifecycle controls. Current direction comes from the active version; a
  newer candidate is shown separately for explicit application. The material
  link opens personal Reading filtered by `topic` and `topic_selection=all`
  (an explicit `?selection=important` retains that choice), or the Project's
  Original materials tab filtered by `topic`. Articles retain the canonical
  freshness/judgment/provenance, read state and Reader contracts there.
  The status section shows `follow_state` dimensions (phase, health, queued/running
  collections, last/next check, last outcome, per-source health with localized
  reasons by `attention`/`resolvable_by`; missing permission is never "no
  updates"). A `source_changed` source offers "Review change and continue": a
  dialog with the current scope, what changed or related decisions, and the
  effect; confirming sends the shown revision and token and a 409 shows the
  current state again. For a Source needing attention, its remediation link appears only for `access`
  problems (not for a change, setup or limit the topic resolves); healthy Sources
  retain a configuration link inside Source details; badges and the waiting
  phase name the category and who is waited for (`topics/attention.ts`), the
  change history, and management: pause/resume, delete (material kept),
  tightening-only feedback (not relevant, hide a site, exclude a word, check
  less often). Pause is offered for any confirmed topic, including one still
  preparing (no active plan): it cancels the planning Run, and a plan that Run
  still writes stays a draft. Resume of such a topic continues the same
  confirmation — the current plan activates, otherwise one planning Run is
  ensured within the original attempt budget and Profile/spend gates (a refusal
  is recorded as the follow's blocked reason, not charged again). Unconfirmed
  drafts and manual-save topics offer neither. A binding whose Source the viewer
  can no longer read arrives redacted (`SourceGoalUnavailableBindingSchema`:
  identity and state only); the Sources section shows it as an unavailable Source
  with no details or link, while healthy Sources stay listed. An unfollowed or manual-save-only topic offers the same follow
  confirmation; a pending adjusted plan is applied with `follow` on that exact
  version. The plan conversation, plan details, optional trial sample, manual
  save and Agent/model/mode settings are folded in the adjustment dialog. Its
  Direct edit and Discuss changes tabs share one single-column surface; the
  composer stays inside the bounded viewport. Collection progress is shown
  only in the status section, not repeated in the chat. Recent checks use the
  existing authorized collection audits, without inventing missing counts or
  exposing redacted Source details. Relevance/site feedback moves to article
  details in owned-topic filtered Reading/Project Original materials.
- **List** (`SourceGoalsList.tsx`): each topic with its phase, health,
  important/total/changes counts, last/next check, open, pause/resume and
  delete.

Existing data needs no migration for this journey: unconfirmed drafts stay
unfollowed (their page offers the confirmation), paused topics stay paused,
manual-save-only topics stay manual until confirmed, previously started
continuous goals keep running, finished Runs are never re-run, and reading
state, annotations and Source permissions are untouched. Following never widens
access, budget or credentials; a found public link is not authorization. The
product choices behind this journey — one confirmation, continued discovery of
public sources within existing permissions, important-by-default with "all"
meaning only what was actually collected — are recorded here and in
[library](../modules/library.md); history lives in Git.

Real-backend browser acceptance (`test/sourceGoalBrowser.browser.ts`, EN
desktop, ZH narrow, Project EN) drives this journey through HTTP, PostgreSQL,
the scheduler tick, the materializer, Reading and Reader in Chromium. Only the
planning Agent is a deterministic fixture that writes the plan its real queued
Run would write; it covers the first collection, an incremental new
publication, no-update, a partial Source failure, a Source changed after
confirmation (explained in the topic, a change meanwhile refused and shown again,
then confirmed and collected), a deleted Source (access), Important/All with refresh, the Reading topic filter and
Reader return, pause and delete. It is not evidence of real search quality.


## Manual check of a followed topic

The owner's Topic management section exposes **Check now** independently of
Refresh progress (a read). `POST /api/v1/sources/goals/:goalId/check` takes the
shown `expected_version_id` (null only for a legacy schedule). It requires the
existing `source.goal.manage` gate, owner/Project writer and a running follow.
Paused/deleted/unconfirmed/manual-save topics are not resumed by this action.

Admission locks the goal, checks the active version and current Source
preflight/fingerprints, and queues the existing `source_goal_tick` worker.
Scheduler admission uses the same queue helper and goal lock: an outstanding
job, live native Run or unexpired binding lease is reused instead of starting a duplicate.
An expired lease or abandoned/terminal audit alone never blocks the recovery tick.
The job carries the active version; a superseded version stops without executing.
The worker still enforces Source authority, budgets, runtime, cooldowns, cursors
and materialization. Ordinary Check clears no pause, repair or cooldown and never resets history,
and manual admission does not change the automatic cadence. Queue acknowledgement
is not collection success; pending ticks appear in the existing follow-state
queue counts until per-source collection audits take over.

A Channel topic's check uses the Channel's `scanChannel` path after
owner/Source checks and channel locking. Existing pending/running channel scans
are reused; it does not transfer scheduling ownership or create a goal tick.
The entry is owner-only, disabled while stopped or collecting, and reports a
queued/in-progress acknowledgement or retryable failure. UI late replies cannot
show a previous topic's acknowledgement after scope/session change.

Reuse / Dependency Check: reuse `PgJobQueueRepository`, the scheduler's goal row
lock, `runSourceGoalTick`, metadata-only `preflightGoalSource`, original channel
scan and follow-state projection. No new queue, model path or dependency.


## Latest collection arrival in topic cards

Both the main Reading list and a topic-filtered Reading response may set `topics[].new_in_latest_collection`.
It compares the server-owned first membership Run with the latest finished
collection audit for that binding, bounded by the page's as-of time. Only a
successful/insufficient terminal collection can mark membership, and the viewer
must have full material and collecting-Source access. Pending checks keep the
previous finished check; a later empty, repeated or failed check does not mark
old material as newly collected. Independent change deliveries do not receive this marker. Main Reading computes
it only over goals visible in the current personal/Project scope; a topic filter
limits arrival projection to that goal. It is neither publication freshness nor
a durable since-last-visit acknowledgement, and reading this projection writes
no state. Original publication/change classifications stay in Details.

Main Reading and Following cards share `ReadingStatusBadge`, replacing the existing unread chip with **Just collected / 本次新增**
only for unread arrivals. No extra badge, row, card background, button or count
is added. Read/skimmed states retain their existing chip; a tooltip explains the
per-Source latest-finished-check meaning and does not claim recent publication.
Reuse: existing membership/audit provenance, Reading ACL/collection gate,
existing Badge and metadata row; no schema migration, client timestamp or
second freshness store.


### Reading-method integration and layered readers

Agent-native collection uses the code-owned discovery contract
(`collectionPrompt.ts`), not the versioned investigation strategy, without changing
its requester/Source consent or per-reader full/summary projection contract.
A Project's private brief/constraints/instructions may influence saved material
only when the connection and canonical output item belong to that Project.
Otherwise collection continues as topic discovery with an explicit
missing-Project-context note and a null Project in both Run and closed WorkContext. It does not request wider Source
sharing or secretly inject Project instructions. Actual Source revocation still
fails existing preflight; ordinary layered readership is not authority revocation.
Delivery and final writer check frozen context, actual egress and output scope.

## Purpose-led analysis handoff

The setup Agent is told that each topic can supply a reusable analysis purpose
to subsequent reading. It derives `plan.analysis_brief` (1–4000 characters) from
the person's actual request: why follow, up to three consequential questions,
any named comparison target, useful evidence and the judgment sought. It includes
the topic's overall purpose in the short `plan.summary`, without duplicating
the full brief or inventing a Project or baseline facts.
The field is optional for old plans and uses the existing version-write and
activation gates; saving a later draft does not change the active purpose.

Agent collection receives the exact collecting version, not mutable draft intent.
Its code-owned discovery contract uses that purpose for topic relevance only;
it does not execute the manual deep-reading method or require architecture
investigation, comparison, source-code reading or a final judgment before intake.
Ongoing collection explores varied relevant queries and sources within the
authorized item/spending caps; only preview may stop at a representative sample. Relevant
link-only candidates are valid, and deep reading remains manually triggered.
The frozen `source_collection` context keeps the original Source/Project/egress
and version checks independently of the deep-reading method deployment.
Freshness and deduplication still govern new deliveries; older architecture/docs
may be supporting evidence when overall understanding is needed. An unchanged
repository entry is not new news, and a proposed PR is not shipped capability.
Saved-item rereading also receives eligible topic purpose through the shared
Sources reading context. This adds no automatic repository scanning, new search
permissions, scheduler, schema migration or model loop.

## Human and conversational topic revisions

The topic header exposes Adjust following. Its shared dialog contains Direct
edit and Discuss changes; the conversation is the existing SourceGoalWorkbench,
rather than an alternate chat/Agent loop. Opening, changing tabs and closing
are local UI operations. The form freezes the initial expected revision and
retains edits across tab changes; a conflict keeps the draft for the person.
POST `/:goalId/edit` accepts `SourceGoalEditSchema`: exact revision and idempotency
key, title, short summary, intent, analysis brief, bounded include/exclude terms and optional
queries for existing Agent-search Sources. It cannot author new endpoints, API
credentials, cadence or budgets. The owner must also be a Project writer when
scoped. It refuses an active planning Run or pending dispatch, preserves the
active plan/collection/material, and stores one immutable human-authored candidate.

Migration `0007_project_reading.sql` adds nullable user provenance
(`created_by_user_id`), makes run provenance nullable and requires exactly one of
the two (`ck_source_goal_version_author`). It preserves
all earlier Agent authors. Manual save creates no model Run and does not consume
a planning attempt. Changed Agent-search queries reuse bindNativeSource to obtain
canonical owned metadata bindings, rather than editing an active channel in place.
Other source configuration changes remain in the existing conversation workflow.
A later dialogue uses the manually edited purpose as its base. Activation is
still an explicit exact-version follow call and revalidates Sources, leases,
permissions, runtime binding and the already authorized usage envelope.

### Project Reading R1 materialization boundary

For a Source canonically bound to a Project, inline Agent `reading_content` is now
stored as an independent private analysis summary snapshot. `source_text` remains
an Agent claim, never the deterministic original. Repeated collection cannot
replace an already retained article's hash/body/excerpt/read revision with this
report. New Project items without deterministic extraction remain metadata-only
with an explicit unavailable original in the records projection. Legacy personal
collection and old stored versions keep their identity. This storage change does
not authorize/implement automatic theme or total整理; those require R2/R3 and the
plan's explicit enablement/confirmation contract.

The R1 original link is the version available at settlement, not an assertion
that collection read that version: Goal collection does not freeze an expected
original hash yet. Its existing `content_saved` deduplication must be adapted by
R2 to the separate analysis lifecycle. This intermediate storage change requires
the later Reader analysis surface before deployment; it is not a standalone
end-user release.

## Project Reading R2: explicit theme analysis after collection

A Project Following may separately enable first-stage analysis. Existing collection
consent never implies model spending: old rows, deployment and GET do not enable
it. `POST /api/v1/sources/goals/:goalId/theme-analysis` takes
`{expected_version_id,enabled,agent_id,runtime_profile_id}`; enable requires the
canonical running plan's exact active version, its owner who is also a Project
writer, `source.goal.manage`, and an explicitly usable owned execution. The normal
`follow` confirmation also accepts `theme_analysis` for an exact prepared
`version_id`, atomically with activation. A changed confirmation cannot reuse an
old idempotency key. An `analysis_brief` alone is purpose text, not consent.
Approved `reading.following_synthesis` must first be registered through the normal
explicit PromptCatalog sync/bootstrap; no GET writes or hardcoded fallback.

`collectionQueue` admits a durable `project_reading_rounds` row for each opted-in
Following, freezing purpose/version, current authorized Project context, strategy
version/hash/provenance, execution/Profile fingerprint and binding revisions/audit IDs. Manual actions
have their own slot and do not alter cadence. A scheduler pass freezes the bounded
set of due, enabled Following purposes per Project and hashes their persisted
scheduler slots, not their wall-clock proximity. `execution_json.project_targets`
is an R3 input boundary, not an implemented Project composition. A collector
already running is reused; it is not charged as another collection or forced into
a new Project round.

Persisted `source_goal_runs` terminal audits, plus pending deterministic extraction
jobs, are the completion barrier. The existing tick, native reconciliation and
extraction-job completion wake an existing queue job. A deadline job admitted in
the same transaction makes the barrier recoverable if a wakeup is interrupted;
there is no new cron or waiting loop. Deterministic collectors with expired leases
get at most one recovery attempt with a new audit identity under the same target;
old lease callbacks cannot publish into that attempt. Native Run recovery remains
owned by canonical Run/Job settlement. Failure codes distinguish Source network,
quota, permission, timeout and collection failures. At 900 seconds, available
originals can be analyzed with partial coverage; late originals remain scope
members/pending for a later round. The first material cutoff is frozen even if
analysis admission fails. An unchanged successful check reuses the published theme;
a first genuinely empty check spends no model Run. A failed analysis does not
silently auto-retry or become “no new material”.

`GET .../:goalId/theme-rounds` returns the latest authorized theme and at most20
round states, including collection coverage separately from manifest coverage.
`GET .../:goalId/theme-rounds/:roundId/export` exports that same reauthorized DTO
within this bounded history. POST `theme-rounds/retry` takes `{round_id}` and
requires its owner; POST `theme-rounds/:roundId/cancel` requires canonical management
permission and cancels analysis only, not the separately authorized collection.
Retries retain the existing version/attempt CAS, maximum3 attempts/version,
6 Runs/scope per rolling day and900 seconds/Run (tighter canonical budgets still
apply). Cancellation awaits canonical stop/ACK where needed. No token/currency
hard cap is claimed. A new purpose needs fresh exact-version consent; paused,
deleted or changed purposes cannot publish a late result.

R2 exposes the service/API and planning rules. The complete Following confirmation
and four-view UI are connected by R5; the earlier intermediate stage is not a stand-alone UI
rollout. Project composition and its local-patch rules are R3, not implemented here.

### R2 optional-analysis admission isolation

An unavailable/disabled/oversized theme method, or another explicit 4xx analysis
admission refusal, does not revoke collection consent. `enqueueGoalCollection`
uses a savepoint around optional theme admission, removes any partial round/job
writes on refusal, records only a bounded code/purpose version/check time in
`compatibility_json.theme_analysis_admission`, and still queues the independently
authorized ordinary collector. Source preflight, binding fingerprints and owner
permissions are unchanged. No substitute method, Agent or spending permission is
inferred. `theme-rounds.analysis_admission` exposes that safe diagnostic for the
currently consented purpose; successful next admission clears it. It is not a
successful round. Manual admission and scheduled cohorts share this behavior.
Each scheduler cohort has its own transaction; unexpected storage/programming
failures roll back that cohort, allow the rest of the pass to proceed, then use
the existing scheduler aggregate-error reporter rather than disappearing as success.

R3 Project composition: explicit theme-analysis enable records exact-version
analysis consent on the Goal. Its stage-two Job is deterministic and has no
model cost. Pause preserves published history; deletion withholds the deleted topic
at read time without generating a content version. Collection authority is unchanged. See
[Information Digest](../modules/information-digest.md#project-reading-stage-two-immutable-compositions)
for the content-version publication and round-progress contracts.

### R5 explicit analysis confirmation

Project Following confirmation/apply-adjustment reuse the existing exact-version
follow action with optional `theme_analysis`, explicit checkbox, owned execution
and advertised model/mode selection. Initial creation has no prepared exact purpose
version: it confirms collection only and explains the later explicit analysis step.
Leaving analysis unchecked preserves collection only. Current topics expose purpose and a lazy analysis-admission/recent-round panel;
turning analysis off does not pause collection. A pending purpose is not silently
authorized. Existing owner controls and server Project-writer/Source gates still apply.

### Analysis refresh and preparation completion

Project composition and an open topic-analysis disclosure refresh pure GETs every
five seconds while their returned rounds are collecting/generating. Completion,
read failures, scope/session changes, unmount and historical composition views
stop refreshes. Initial analysis settings render only a loading/error state until
the authorized settings read succeeds; unknown enablement never shows opt-in or
Agent selection controls. Refreshes never start collection, analysis or consent.

Original extract-text/snapshot settlement wakes existing collecting theme rounds
for that material through `wakeThemeRoundsForItem` and the canonical durable Job
queue. Both success and failure release the barrier for reevaluation. Private
Project deep-reading jobs do not wake shared themes. A running barrier job cannot
swallow a later material-completion wake; pending/claimed immediate jobs coalesce,
and the original deadline job remains a fallback. No new scheduler or collection
budget is added. Reuse: existing Source extraction lifecycle, theme-round queue,
Source/Project authority and page resource request generations.

### Retry ownership and visible failures

Project Reading overview reports blocked topic analysis with a localized reason
and a scoped link to that Following's `#topic-analysis` disclosure. It does not
retry analysis or collection. The disclosure opens from this link and offers
explicit `theme-rounds/retry` for a blocked, current, enabled purpose only; Source
collection failures, changed scope/access and exhausted limits direct the person
to their cause instead. Its notice says the Agent may run again using the frozen
purpose/material under existing limits, without reacquiring articles. The existing
server gate, exact round, scope/context checks, attempt budget and single-flight
admission remain authoritative. Old attempts keep their exact frozen request;
new requests explicitly list suggested_action's act/watch/none enum (adopt is
invalid), without normalizing invalid output into publication.

Composition reads expose an optional `composition_status`, derived from the latest
Project composition Job and latest topic barriers: idle, waiting_for_analysis,
queued, running, complete or failed. No Job internals or model text are returned.
The overview offers composition retry only on failed composition with no blocked
or active analysis barrier, and only to a current Project writer. Queued/running
composition is polled through the existing page resource, with honest progress.
The retry route independently checks the same state; active composition is
idempotent and other nonfailure states refuse with composition_not_failed. It
never starts a theme Run. History remains read-only; source/Project read gates
and sensitive-content clearing on authorization loss remain unchanged.

Reuse / Dependency Check: existing theme retry HTTP contract, briefing admission,
Job queue/status and page-owned resources supply all behavior. Shared Buttons,
SpaceLink and translations render it; no dependency, schema migration, alternate
model loop or retry scheduler is added.

### Current analysis state and disclosure lifetime

Topic and overview share `topics/roundProjection.ts` for missing-result reads.
Output-invalid/truncated errors describe an actual analysis version. If that
version is absent, the read DTO reports `awaiting_analysis` with no old output
error, rather than claiming the removed result is still the current failure.
This is a read projection only: the durable collection barrier and its audit
are unchanged, no migration or silent retry occurs. Admission, budget, Source,
context and superseded errors remain valid independently of a generated result.
Composition stays waiting for analysis. The same existing Retry analysis action
and all of its owner/version/context/budget checks apply.

After first opening, the analysis disclosure retains its scoped component,
loaded controls and unsent setup choices across collapse. Closed panels stop
periodic reads. Reopening revalidates through the existing page resource, keeping
same-scope content and disabling actions while the GET is pending. A refused
read clears cached content/controls; scope/version remount and session epochs
still reject late responses. Initial unknown settings still show loading only.
Reuse: existing read projection, bounded DTO enum, page resource and lifecycle;
there is no global cache, alternate control or additional execution path.

## Live collection activity

The owner sees `TopicCollectionProgress` directly inside the Following status
card. It consumes the existing authorized Run-turn SSE (`runsApi.streamTurn`),
not a new progress table, action, event bus or guessed percentage. Subscription
requires an accessible collection audit/binding or preview contribution. It
shows the last two real tool calls, completed/total tool counts, a bounded recent
public assistant update and last observed activity. Reasoning, tool inputs and
outputs are not rendered in this compact surface. A new Run/Space remounts the
view; refused 401/403/404 reads clear retained activity and stop reconnecting.
Network interruptions reconnect after five seconds; a blocked stream that closes
also reconnects so a later decision can resume it. Existing five-second domain
polling still settles collection state after the Run ends.

The five-minute quiet indication is advisory only, including when a long tool
call is in progress; it never stops a Run or proves a deadlock. Current tools do
not expose enough evidence for an automatic deadlock verdict. The Agent is asked
to publish brief ordinary progress and to stop discovery when useful results are
exhausted or repeated tool failures prevent progress. Only an explicit user stop,
an admitted owner budget, or actual runtime/Host failure ends it externally.
The Stop control uses the canonical `runsApi.requestStop` receipt. The topic
retains the stop state across transient read failures while that Run is active. The execution link retains detailed diagnostics and
normal authorization/resource recovery. No paid recovery Run is launched by a
progress read or a lost browser connection.

Reuse / Dependency Check: existing Run-turn transport, Run stop action, Source
ACL/redaction, lifecycle/recovery and theme-token controls own these concerns;
no additional search watchdog or scheduling framework is introduced.

### Explicit recovery of failed Agent collection

`SourceGoalFollowState.sources[].retryable` is a server-derived owner capability
for a running topic with Project write access, readable unchanged Source and a
known native execution failure. The top Check action becomes **Retry collection**
with a concise explanation. Source cards retain automatic-backoff timing but do
not redirect an execution failure to Source setup or suggest creating a preview.
Waiting on permission, setup, account budgets or provider quota is not retryable.

The existing Check endpoint accepts `retry_failed: true` only as an explicit
owner request. It locks the current goal/bindings, scopes them to the active
version, preflights eligible Sources/Profile and verifies saved authority hashes.
Only after admitting a new canonical collection Job does it release known native
execution-failure cooldown/pauses. Already queued/live work is reused without
reopening another binding. The shared `collectionRetry.ts` predicate is used in
both capability projection and admission. No new retry endpoint, writer, Run
loop or generic state-reset operation exists. Failure counts, historical audits,
cursors, Source settings, automatic cadence, spend consent and account limits
are preserved. A successful collection clears failure history through existing
settlement; an unsuccessful explicit retry returns to the normal bounded failure
policy. User-paused topics still require their existing Resume action.


The a83 follow-up checks a collection lease with `clock_timestamp()` only after
obtaining the binding lock (token/revision in the same statement), and again at
the final commit decision. Expiry while waiting for Project/Goal locks cannot
publish items or advance its cursor. Active owner and membership share locks
also fence the real auth account-disable endpoint. See
[transaction rules](DATABASE_AND_TRANSACTIONS.md#source-result-release-and-final-source-commits-a83-follow-up)
for the precise lease rule; physical COMMIT acknowledgement is not a clock gate.

## Pure detail reads and lifecycle recovery

Goal detail GET and the bound goal reader never reconcile native collections,
cancel overdue Runs, materialize items or scrub stored samples. They project
current Source visibility and retention in memory, including expired preview/
binding samples and collection recovery inputs; no command runs under a GET.

The existing Source-goal scheduler pass also reconciles a bounded25 pending
native goals, including manual previews and stopped goals without a due
collection task. Existing Run finalizers still settle their own completion;
the pass recovers interrupted terminal callbacks, expired native deadlines and
materialization, and scrubs consumed transport copies outside finalizer Run locks. Due cohorts retain independent failure handling; recovery
failures use the existing aggregate reporter after other work proceeds.
No new scheduler, spending intent or collection request is created by reading.
The existing Custom Source artifact maintenance continues durable sample
expiry/policy scrubbing even when artifact retention is disabled. Start,
repair and delete retain their existing canonical sample maintenance.

Reuse / Dependency Check: existing collection scheduler, native reconciliation,
Run finalization, retention maintenance and policy projection own this closure.
No schema, dependency, new command or alternate Source materializer is added.

Revising a Goal can reuse its matching native-search draft before activation.
The draft names follow the updated reason. Ordinary channel lists omit paused and
archived native-search drafts. Goal versions and previews open their source details by
querying the specific connection within the same Space and creator scope.
Native drafts stay under Goal control until activation. Source details link
back to the owning Goal for a draft whose Goal still exists. Deleting a Goal
archives its unactivated native drafts and their scan tasks. Archived drafts
remain read-only.

## Follow Source choices

`goals/sourcePreferences.ts` owns one follow's own choice of its Sources,
append-only in `source_goal_source_changes` (migration
`0025`, former step `0062_source_goal_source_changes`): the latest row per goal and Source is the
current choice (`pinned`, `excluded`, `none`), with actor (`person`, or `agent`
with its `run_id`), reason, `undo_of_change_id` and `undone_at`. Rows written
before this table existed do not exist, so every older follow reads `none` and
behaves as before.

- **Effect.** The worker's binding selection and repair admission
  (`worker.ts`), and the manual check (`collectionQueue.ts`), skip bindings
  whose choice is `excluded` (`bindingIncludedSql`); pinned bindings are
  claimed first. The choice is read at claim time, so a collection already
  leased finishes and the next check honours the change. Follow state reports
  an excluded Source as `stopped` with `source_goal_source_excluded` and leaves
  it out of the topic's overall health. Other follows of the same Source, its
  items and their history are untouched. A theme round never targets an
  excluded binding (`beginThemeRound`), and pending originals of an excluded
  Source do not hold its material barrier, so exclusion never makes a round wait
  for its deadline. A Channel topic honours the same choice for its one Source:
  excluding its Channel's connection makes every due slot queue no scan
  (`blocked_reason: source_goal_source_excluded` on the tick), a manual Check
  refuses with that code, and its follow state is `stopped` with the Source
  `stopped`/`source_goal_source_excluded`; other topics of the Source still
  collect.
- **Plans.** `writeVersion` refuses a plan that includes an excluded Source
  (`source_goal_source_excluded`) or drops a person-pinned Source the active plan
  uses (`source_goal_source_pinned`). The planning/repair Run reads the current
  choices as `source_choices` in `source.goal.read`.
- **Person commands** (Goals family, goal manager, keyed, goal lock):
  `source.goal.source_preference.set`
  (`POST /sources/goals/:goalId/source-preferences`, body
  `{source_connection_id, preference, reason?, expected_change_id}`) and
  `source.goal.source_preference.undo`
  (`POST /sources/goals/:goalId/source-changes/:changeId/undo`). Set requires the
  `expected_change_id` the caller saw (else `source_goal_source_change_superseded`)
  and a Source the person still reads without oversight; pinning a Source not yet
  in the follow, or excluding one, must stay in its scope (the topic owner's own
  Source in the same Project, or personal: `source_goal_source_out_of_scope`), so
  another Project's or person's Source never joins the follow's choices. Undo
  writes a new row back to the previous choice, only while the target is the
  latest for its Source and not undone (`source_goal_source_change_undone`), so it
  never overwrites a later change. A deleted follow refuses both.
- **A pinned Source that vanished.** When a Source the follow pinned is deleted
  or the person loses access to it (typically while the follow is paused), only
  narrowing changes stay open for it: clearing the pin, excluding it, or undoing
  to `none`/`excluded`. They are admitted only for a Source this follow binds or
  has a recorded choice for (an unknown id stays `404`), and the receipt names
  nothing about the Source. Pinning it again, or undoing back to a pin, needs the
  Source readable and, when the follow does not use it, in scope
  (`source_goal_source_out_of_scope`). A plan may drop a person-pinned Source the
  owner no longer reads (`source_goal_source_pinned` applies only to a readable
  one), the bound planning Run's `source.goal.read` skips such a Source instead
  of failing, and resume skips excluded bindings: an unavailable Source that is
  not excluded refuses resume with `source_goal_source_unavailable` (exclude it
  or confirm a plan without it). The same release applies to a pin on a Source
  the follow can no longer collect although it is still readable
  (`sourcePreferences.ts` `sourceStillChoosable`): archived or otherwise not
  active/paused, moved to another Project or owner than the follow's, or read by
  the topic owner only in summary. Such a pin neither blocks a plan that drops it
  (the bound planning Run's read and plan change go on) nor refuses clearing,
  excluding or undoing it; the choice row stays recorded until the person clears it.
- **Agent action** `source.goal.source_adjust` (bound explore/repair Run, policy
  `source.goal.manage`, durable): `exclude`/`restore` with a required reason, only
  for a Source the follow already uses in its active plan (a binding an older
  plan left paused does not count), credential-free and owned by the topic
  owner (else `source_goal_source_not_in_topic` /
  `source_goal_source_change_requires_confirmation`), never where the latest
  choice is a person's (`source_goal_source_person_choice`), never the last
  Source still collecting (`source_goal_source_last_included`), and at most
  `AGENT_SOURCE_CHANGE_DAILY_BUDGET` (20) changes per follow per day; a repair
  Run acts only on its own binding's Source (`source_goal_source_not_in_repair`)
  (`source_goal_source_change_budget_exhausted`). Accounts, paid Sources, wider
  authority and deletion keep their existing approvals.
- **Agent addition** (`goals/agentSourceAddition.ts`): a plan the bound planning
  Run writes for a running, owner-confirmed follow takes effect at once only when
  it keeps every active Source spec unchanged, keeps filters, cadence and search
  path, and only adds active, credential-free Sources the topic owner owns in the
  follow's scope that run a connector or approved recipe (never generated code),
  none excluded, within the same daily Agent budget. A recipe Source counts as
  approved only when the plan's recipe is exactly (key-order independent) the
  Source's current active `source_recipe_versions` version
  (`goals/recipeApproval.ts`); an inline or altered recipe stays a draft, and
  execution re-checks it before running and again inside its authorization
  (`source_recipe_unapproved`), so a later change of the Source's recipe stops the
  binding instead of running unconfirmed code. The budget counts only
  `agent_additions` from the last 24 hours, read under the goal lock that
  `writeVersion` holds, so concurrent writes count serially and a full day frees
  itself the next day. It goes through the owner's
  activation path; `follow_json.agent_additions` (last day) and each binding's
  spec keep the Agent's reason, and the owner undoes it by excluding the Source
  or confirming an earlier plan. Every other plan stays a draft for the owner; a
  brand-new Source still needs `source.channel.propose_activation` and its
  approval first. `source.goal.sources` marks `in_topic`, and activation drafts
  reuse an equivalent existing monitor, so the Agent reuses instead of duplicating.

### Collection-queued extraction and failure notices

Goal materialization queues, in its own transaction, the follow-up the
Channel scan queues (`goals/followUpExtraction.ts`, `capturePolicyScanState`):
for each collected original of the binding's own Source with no body yet
(`metadata_only`/`excerpt_saved`) and no pending job of that type, one
`extract_text` or `snapshot` job (`created_by: source_goal_collection`) and the
matching `content_state`, only while the Source's current
`policy_json.retention_policy` still keeps what that job fetches (a policy
lowered to metadata or summary queues nothing). Agent-search results are not
fetched this way. Theme preparation (`themePreparation.ts`) leaves an original
whose ordinary fetch of either type is already pending to that one job, and a
repeated `queue_content` neither queues a second job nor rewrites the item's
state; the job's settlement, success or failure, wakes the waiting theme round. The
extraction worker then fills the body and Information Library intake retains it.
Each `extract_text`/`snapshot` fetch first records the Source's state on the
snapshots it writes (`metadata_json.source_capture`, `sources/captureEvidence.ts`:
connection, owner, access revision and whether it was live, credential-free and
owner-only), so later readers prove what a body was fetched through instead of
assuming today's consent held then.
A Source that really stops for a follow (`goals/sourceFailureNotice.ts`: the
binding paused by a failure, by a native reconciliation that must pause it, by a
repair that cannot be queued or by exhausted repair attempts; not a temporary
back-off and not a `repair_required` binding whose automatic repair is still
due) emits one private `following_source_failed` alert per follow and Source
(stable code only, resurfaced only when it changes) linking to the topic. Every
pausing branch sends it through one helper (`notifyStoppedBindings`, from the
statement's `RETURNING` rows, so a binding already paused is not re-announced):
worker reconciliation with no candidates left (`source_repair_exhausted`), an
expired repair candidate (`source_repair_timeout`), a candidate that fails
validation (its refusal code), publication refused
(`source_repair_publication_refused`) and calibration revoking authority
(`source_authority_revoked`). It goes only to the topic's owner while the follow
is not deleted and the owner is still an active member of its Space. A
successful collection of that Source for the follow, or resuming the follow,
retires the notice, so the same failure coming back later is announced again.
A paused or deleted follow is never claimed, so it neither collects nor
notifies; the claim itself re-reads the follow's choice, so a Source excluded
after a tick selected it is not collected. A Channel has one scheduling owner,
so two confirmed plans never collect the same Channel; another follow (or
Channel topic) of the same Source keeps its own state and choices.
