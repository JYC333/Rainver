# Module: Information Digest

## Status

Implemented. `server/src/modules/informationDigest/` owns the persisted daily
personal and Project information digests, interest-profile HTTP surface, and
the system-managed Automation target. Source annotation and the private
interest-profile fact model remain separate support packages.

## Ownership and routes

- `GET /api/v1/spaces/:spaceId/information-digests/personal[?date=]` reads the
  owner-private snapshot of one day. It never generates: a day without a
  snapshot answers `{status: "missing", …}` with the day's timezone, interval,
  whether a backfill is possible, and an explanation. Without `date` it reads
  the latest complete day of the digest's timezone.
- `GET /api/v1/spaces/:spaceId/projects/:projectId/information-digests[?date=]`
  reads the shared Project snapshot of one day the same way, hydrated with only
  the current reader's private state.
- `POST /api/v1/spaces/:spaceId/information-digests/personal/backfill` and
  `POST /api/v1/spaces/:spaceId/projects/:projectId/information-digests/backfill`
  (`{date}`, protocol `InformationDigestBackfillRequestSchema`) build a missing
  complete day explicitly. Personal backfill is the owner's own; Project
  backfill requires Project read and write. `201` answers a new snapshot, `200`
  an existing one; a day still in progress answers `422
  digest_day_not_complete`.
- Snapshots are made by the hidden daily `information_digest` Automation of
  each scope, or by an explicit backfill. Nothing else writes them.
- `/api/v1/spaces/:spaceId/interest-profile*` is the authenticated owner-only
  surface for the profile snapshot, settings, topic candidate decisions,
  direct topic create/edit/archive, optional starter packs, and explicit
  bounded history backfill (the most recent subscribed items first).
- The digest-item route owns explicit serendipity feedback. Filing an item into
  an active Project Corpus is not a digest route: the Library page calls the
  existing Project corpus-add route (`metadata_json.origin =
  'information_digest'`), so the Project writer gate applies.

## Interest Profile operation boundary

The eight retained Interest Profile mutation URLs are formal keyed core adapters:
candidate accept/dismiss, settings update, topic create/update/archive,
starter-pack apply and history-backfill. They require an explicit idempotency
key and strict protocol inputs (`interestOperations.ts`); the typed client
supplies one and unwraps the operation receipt. Topic creation retains HTTP 201.
Only the authenticated person can invoke them: owner identity is host-resolved,
never an input, and existing topic `origin` remains unchanged by an edit/revival.
No Agent topic activation or Memory approval mapping is added.

`InterestProfileService` joins a caller transaction and serializes explicit
profile mutations by Space/person, including an absent profile. Candidate
activation and removal, settings read/merge/write, starter topics, pending Source
recommendations/activities, and bounded annotation intents commit with the core
policy audit and receipt. Direct Pool callers use a short canonical transaction.
The existing Source annotation Job is mandatory when history inserts work;
Job failure and deferred audit failure roll back the entire command.

Starter-pack and history discovery pins the selected items, channels,
connections, Project audiences, people, roots, grants, subscriptions and windows
through the existing Reading/release lock order, followed by links and annotation
rows. Changed selection/lineage refuses admission; it never extends the lock set
out of order. Cached successes recheck the recorded Source references against
current access (and current subscription for history). A starter pack only
creates pending suggestions; it never subscribes. History accepts 1–500 items
(default 500), newest first; it never reopens an existing annotation row. This
transaction queues intent only: the existing trusted annotation Job/Run performs
provider/LLM work outside the command, with current claim, input, consent and
release checks. Unknown effects are not automatically replayed.

Reuse / Dependency Check: existing operation executor/adapters, Zod protocol,
profile repository/service, Reading/release locks, recommendation writer,
annotation service/queue, and shared real-PG fixtures are extended. No dependency,
execution engine, generic lock manager, or approval table is introduced.

## Briefing cancellation operation boundary

Both retained personal/Project cancellation URLs are strict keyed core commands.
Their receipts contain only the exact attempt/Run stop intent, never briefing
text or a claimed Host acknowledgement. Scope authority is locked and rechecked
on replay; withdrawn input consent does not prevent an authorized writer's stop.
Run/attempt intent, audit and receipt commit together. The post-commit notification
targets only that attempt; canonical Run settlement alone makes it terminal.
The historical Project request URL is also keyed/core and preserves its 410
after read/writer authorization. Personal generation is also a strict keyed
command: frozen version, canonical Run/Job intent, audit and receipt share the
core transaction. Existing Run dispatch performs model I/O outside it. Current
scope, Source dependencies, revisions, egress and execution selection gate replay.

Both digest backfill URLs queue a single-attempt native Job (HTTP 202), deduplicated
by scope/day and input revision. The existing digest service performs deterministic
ranking and fact updates under a current claim; snapshot, execution audit and Job
settlement share one transaction. Changed inputs or authority refuse execution.
The typed client polls only, then hydrates through the original current-access
history read. Generic Job views expose no input closure or failure detail. No
provider work or alternate ranking engine is added.

Personal request and adoption admission lock every selected Reading Project as
an optional discovery scope, then reselect the current readable opt-ins through
`ReadingPreferences.readableEnabled`, also used by the personal scope owner.
An unrelated revoked/deleted opt-in does not block legitimate work. Selection
or audience drift while waiting refuses admission with a conflict; retry and
replay both use current authority. Optional scopes grant no content access:
actual inputs, comparison/carry history, context and provenance retain their
Source/Project closure locks and canonical read/consent checks.

All six personal/historical Project highlight URLs use strict core contracts.
Follow-up and adoption previews remain read-only, unkeyed queries with a separate
mandatory B11 audit before content release. Private audit references never enter
the DTO. Confirmations require a key; the canonical Task writer, work event,
operation audit and receipt join one transaction. The exact frozen Source/context
closure and destination Project are locked in global order before confirmation;
competing confirmations serialize without upgrading a shared Project lock.
Replay rechecks the highlight and the resulting Task's current readability.

## Personal pipeline

The daily transaction takes a scope/day advisory lock, returns the day's
snapshot when one exists, and otherwise runs the deterministic interest-profile fact layer before selecting. The
fact layer consumes successful shared annotations of the items this reader
may read (the Source item content gate; another member's private item never
counts toward this reader's candidates) joined to this reader's private state.
Read material contributes recency-weighted domain coverage and
recurring topic phrases only when the read is interest evidence: the reader
reached it themselves (not through the serendipity section,
`source_item_user_states.read_origin`) and still follows or owns its source
(`modules/library.md`, "Interest evidence"). Leaving a source
resets the derived facts so the next pass rebuilds them from current sources. The Source subscription core command commits the subscription/window change and this cleanup together; the canonical service also joins cleanup for direct transaction/Pool callers. An observation ledger makes repeated passes
idempotent.

Fine-grained topics are owner data. Recurring normalized phrases become
deterministic candidates after configurable occurrence/read thresholds; no
model call invents or activates a topic. Only owner acceptance or direct owner
creation activates one. Do not let an Agent activate a topic.

Profile maturity is explicit (`cold`, `warming`, `warm`). Cold readers still
receive a digest using recency and source-diversity fairness. The profile is
maintained automatically even in the cold branch; cold means insufficient
evidence, not an absent row. `interest_profiles.settings_json` configures
coverage decay, maturity and candidate thresholds, interest/serendipity slot
counts, cooldowns, and weekly probe budget. Defaults and validation live in
`interestProfile/settings.ts`.

Starter packs are optional and idempotent: they add only missing topics and
feed existing shared-source suggestions through the normal pending
subscription decision state machine. They never rewrite an existing topic or
require a matching source. Historical annotation is also opt-in; the route
queues at most the requested bounded number of subscribed items without an
annotation row, then wakes the existing annotation job. Failed rows follow the
annotation retry policy in [sources](sources.md#annotation-failure-and-recovery)
instead of being silently reset.

## Days, history and backfill

A digest covers one complete calendar day of its scope's configured timezone:
the `timezone` of the scope's daily `information_digest` Automation
(`config_json.timezone`, an IANA name; `UTC` when absent). The day is the
half-open UTC interval `[period_start_utc, period_end_utc)` computed with
`Intl` (`digestPeriod`), so a DST day is 23 or 25 hours and every instant
belongs to exactly one day. Where the clock jumps forward at midnight
(America/Santiago, America/Havana) the day starts at the end of the gap, the
first instant whose local date is that day. Candidates are chosen by that interval.

A scheduled pass reports the local day before its schedule slot, decided from
the slot the Automation was due at (`next_run_at`), not from when a worker gets
to it: a fire delayed past midnight, or replayed after a restart, still names
the slot's day and finds the same snapshot.

The browser's timezone never shifts a snapshot's stored calendar date. In
personal Reading, **Daily editions** (**每日版**) opens `/library/digests`.
The date arrows set `?date=` to the adjacent calendar day, including days
without a snapshot. The next-day arrow stops at the latest complete day.

Every snapshot persists `digest_date`, `timezone`, `period_start_utc`,
`period_end_utc`, `generation_kind` (`scheduled` or `backfill`) and
`generated_at`, and is write-once: one row per scope, owner and day, never
rewritten. Concurrent passes for the same day serialize on the scope/day lock;
one creates and the others return it.

A backfill is only for a complete day and is idempotent per scope, owner and
day. It uses only the material retained now, reports that in
`settings.history_note` and the `backfill` kind with its real `generated_at`,
and never spends the serendipity standby pool, so its serendipity section is
empty. A failed backfill writes nothing and can be requested again.

## Serendipity

Weekly personal probe Automations rotate through uncovered code-owned domains
with the configured hard request budget. Existing shared-source suggestions
and optional credentialed Brave results fill an owner-private standby pool.
Daily delivery performs no external call and uses a separately configured
quota, reserving a distant slot when possible and otherwise applying adjacent,
depth/genre, and same-target opposing-stance preferences.

Each delivered item accepts one explicit `interesting`, `neutral`, or `never`
response. The first two set configured domain cooldowns; `never` creates the
owner's permanent domain block and closes only still-pending source
recommendations. This state never changes interest-profile facts or topics
(B54).

## Project pipeline and privacy

Collection workers read the admitted theme round’s edition from the read-only day
projection. Direct collection without an admitted round resolves the Project’s
configured local day through the same module.

Project selection reads annotated Source items entering the Project Corpus
during the digest day's interval and ranks by Project triage/confidence, not personal interests. It
has no serendipity quota. Raw member reading state never enters the shared
snapshot. Item read counts require at least three readers, and zero-reader
domain blind spots require at least three active Project members (B56).

Digest Source reads use the canonical SourceItem ACL and connection-consent
gate. Personal snapshots preserve summary-only access by withholding full
fields such as excerpts and Source URLs. A shared Project snapshot admits a
Source item only when every current Project reader has full access without
relying on Space oversight; hydration rechecks the current reader so revoked
consent or later membership changes fail closed.

Following display labels in the briefing scopes use Sources' public
`goalPresentationTitleSql`, matching the active/current version precedence of
`goalPresentation`. Topic synthesis passes its frozen version explicitly. Raw
intent and mutable compatibility titles are not label fallbacks; purpose text
remains analysis context. Signal revision reads use the same label resolution.

## Briefings (shared kernel; Project scope)

`briefing/` synthesizes one evidence-backed briefing across a scope's sources.
It is separate from the per-channel `batch_digest` and from monitoring limits,
which stay as they are. The original shared-briefing implementation plan has
been retired and deleted; the sections below describe the implemented contract.
Project Reading R1–R6 are implemented, reviewed and committed; its implementation
plan was retired by the user after a basic trial on 2026-11-02. Storage and the
two-stage collection flow are described below; the Project reading consumer is
documented in [Library](library.md). The
[acceptance record](../../docs/PROJECT_READING_ACCEPTANCE.md) retains the automated
evidence map and the limits of real-model, remote-Host and cost verification.

- **Kernel and adapters.** `contract.ts` defines `BriefingScopeAdapter`
  (scope, audience, `canRead`/`canGenerate`, candidates, context,
  `allowedItems`, `signalState`, `contextState`). `projectScope.ts` reads
  Project Following goal items, Project monitoring decisions and the active
  Corpus, plus the active brief version and at most 8 open Tasks. Every item
  and Task must be fully readable by every current Project reader
  (`everyReader` + `sourceItemFullContentReadClause`/`goalCollectionReadableSql`/content
  access), so no member's private reading enters. Each scope signal carries
  its collecting Source (Following binding, decision channel, Corpus entry).
  `personalScope.ts` is the reader's own briefing in one Space; its audience
  is the owner alone. It draws on what their Reading already uses:
  - their personal Following;
  - items their subscribed channels delivered (lens `subscription`; an
    existing annotation makes them ready);
  - the Following, deliverable monitoring and Corpus of each Project they opted
    into Reading (`ReadingPreferences`) and may still read. Project lenses are
    labelled `Project "<name>": …`; a readable Project is never included
    without that opt-in.

  It reads nothing about other members, and no other Space. Its only context
  is their own Following topics (`personal_focus`, goal sources), so cold
  start works; Memory and the interest profile are neither read nor written.
  `signalState` admits a Project-derived signal only while that Project is
  still opted in and readable. Opting out, losing access or deleting the
  Project therefore withdraws, through the one authorization rule, every
  version and later comparison resting on it, at dispatch, publication and
  read.
- **Dependencies.** Every text that can reach the model is a dependency with a
  revision and a Source connection: each family member item
  (`content_hash:body_revision`), its annotation (hash of the summary, so an
  in-place rewrite is a new revision), and each scope signal (hash of label
  and text). They are frozen in `information_briefing_inputs.analysis_json.deps`.
  `authorization.ts` is the one rule used before dispatch, at publication and
  on every read. A ref stands only while every dependency is readable by the
  whole current audience. Each annotation and scope signal is also gated on
  its own collecting Source (`readableCollecting`: the canonical Source reader
  gate plus full `source_connection` access, without oversight), at
  preparation and in that same rule; a readable item never carries an analysis
  or reason from a Source the audience cannot read. At dispatch, every
  connection behind it must also still consent to the Run's model, and every
  revision must be unchanged. `everyReader` treats a clause that evaluates to
  NULL for a member as "may not read".
- **Manifest.** `manifest.ts` freezes one version:
  - Families merge by `readingFamilySql`: one capture, not one event. Different
    URLs about one event stay separate inputs, and the model groups them.
  - A member, annotation or signal whose own Source refuses the model
    contributes nothing.
  - Delta classes: `baseline`, `new_publication`, `newly_found`, `revised`
    (body or analysis revision), `evidenced_change`, `unknown_time`, and
    `background` (comparison material that is never news).
  - Pending inputs are carried to the next version: not analysed, truncated,
    egress-refused, and not shared with the whole audience. What is compared
    and what is carried are kept apart:
    - comparison follows the published chain alone;
    - carry takes what is still unresolved in the scope's settled (`ready`)
      versions up to the cutoff (`PgBriefingRepository.pendingSince`). Each
      item counts by its latest state there, whatever that version's cutoff,
      so a publication never erases an item still pending:
      - an attempt that admitted it (`included`) but failed, was cancelled
        or is still running has not processed it. The next identical request
        is that version's frozen retry, within 3 attempts, then an explicit
        `briefing_attempts_exhausted`;
      - a published version that sent it resolved it;
      - an item that left the scope is withdrawn: a version that carried it
        and found it no longer a member recorded `analysis_json.withdrawn`,
        not counted in coverage, which resolves it.

      Being left out of `candidates` does not mean leaving the scope, because
      candidates are already filtered by what the whole audience may read. So
      a carried item `candidates` did not return is classified by
      `adapter.scopeMembers` (ids only, the adapter's own signal query with
      its reader gate off, and an empty window, so only pins match):
      - still a member, i.e. the scope's selection stands but a Source or
        item is not readable by the whole audience now: `not_shared`.
        Pending, never read or sent, `complete` false, and re-authorized
        whenever it is carried again;
      - no longer a member: withdrawn. Project: the Goal deleted or no longer
        selecting it, the Corpus entry archived or excluded, the monitoring
        decision dismissed or its Project link gone. Personal: the same,
        plus a Reading opt-out, an unsubscribe, or a deleted Project. Either
        scope: the item deleted, or every Source behind it deleted.

      Losing read access to an opted-in Project is not an opt-out: the
      personal scope answers membership from the opt-in itself, not from
      "opted in and readable now".
    - Oldest first, at most 200 per version. Each is re-offered as a pin
      through the scope's own candidate gates, which re-authorize it. What a
      version carries and leaves pending again (e.g. beyond the 40 sent) is
      re-recorded with a newer state and goes to the back, so a backlog larger
      than one carry is worked through in turn rather than dropped. The rest
      is counted in `coverage.truncated` (`complete` false). Only ids are
      read for this, never text.
  - The candidate window includes body and analysis changes of in-scope items,
    so a revision is found without new membership activity.
  - The previous published version's still-readable highlights, and their
    material re-gated now, are sent as `<previous_briefing>` plus `background`
    inputs. Each comparison text is frozen in `comparison_json` with its full
    dependency closure: the dependencies of every S it cited there, the context
    source of every C it cited (a done Task still shared with the Project is a
    valid one), and the closure that version inherited, so it is transitive
    across generations. If anything in a version's closure no longer stands,
    nothing of that version stands: dispatch is refused, publication fails, and
    reads withhold it. They are sent only when there is news, or when the Project context
    changed: then impact is reassessed and the version is marked
    `context_changed`. Overview prose is never replayed.
  - The whole request (prompt + instruction) is held to 48,000 characters:
    blocks are shortened over three levels, then the lowest-priority inputs are
    truncated (and carried), and the total is asserted before the Run exists.
- **Storage.** `information_briefings` holds versions per `scope_key`:
  - one queued version per scope and a unique `request_key`;
  - one live (queued/ready/blocked) version per sealed `period_date`, with
    failed or cancelled days kept as history beside their replacement;
  - `request_hash` of the exact frozen request, and a `checked_at` bookkeeping
    time;
  - a day's `(digest_id, space_id)` reference to its sealed digest uses NO
    ACTION. A referenced digest is not deleted on its own (SET NULL would also
    null the tenant column), and deleting the Project removes both through
    their Project cascades.

  `information_briefing_inputs` holds the frozen refs, revisions, delta classes
  and dependencies. Both tables are created by migration `0007_project_reading.sql`.
- **Versions and reuse.** The comparison chain runs through the latest
  published version only. The request key is the substantive state: the
  published predecessor, input and context hashes, protocol and execution.
  - The same state returns the same version. A "nothing new" check is reused
    (`checked_at` is updated) instead of piling up empty versions, and the
    overview keeps the last published briefing readable as `latest_briefing`.
  - A failed version is retried only with its exact frozen request, read back
    from its last Run and verified by `request_hash`. Otherwise it is
    `409 briefing_version_stale`.
  - Changed state is a new version.
- **Execution.** `service.ts` locks the scope, reuses as above, and writes
  `no_material`/`no_new_material` without a Run. Otherwise it creates a
  canonical private Run (`createQueuedRunWithBudgetAdmission`) on the
  requester's own usable Agent and profile:
  - no tools, `max_attempts 1`, 900 s;
  - scheduled runs also count against the Automation budget;
  - managed policy `information_briefing` is fail-fast for both `manual` and
    `job`; only `job` carries the credential pre-authorization.

  The Run gets its own Work Context setup (scope = the Run) with retrieval off
  and nothing pinned, so no requester Memory, Library or private material
  joins a shared result. Then the attempt is CAS-started and `agent_run` is
  enqueued. Limits: 40 news inputs + 12 background families, 3 attempts per
  version, 6 Runs per scope per day. There is no token or currency cap during
  a Run.
- **Dispatch and settlement.** `orchestrationService` calls
  `assertBriefingDispatch` at three points: before running, after runtime
  preparation, and before the adapter. Each call checks:
  - the current attempt and its `request_hash`;
  - that the requester can still write;
  - the closed Work Context (`briefing_context_widened`);
  - the dependency authorization with egress (`briefing_access_changed`).
    Egress is judged on where the Run will actually send it. Once the Run is
    bound to its adapter (`runtime_key`, and a ModelProvider when it calls
    one), that binding fixes the destination
    (`runtimeContext/runDestination.ts`, the classification the Delivery's
    egress authority uses). The live runtime Profile no longer counts: a
    canonical edit may have changed it since. Only before binding is the
    candidate Profile checked;
  - unchanged revisions and context (`briefing_inputs_changed`). A Project
    Brief version counts as context only when the whole audience may read it
    (`briefReadableByAll`) and, once the egress is known, its Source lineage
    is released to each audience member for the briefing's Agent and that
    destination (`briefReachesExecution`, `lineageRelease`); the version
    manifest keeps a Brief entry only when every lineage connection passes the
    same egress check. Project research question refinement drops the Brief
    goal unless it reaches the refinement's model provider, and a Reading run
    with a Project refuses 403 when the active Brief's lineage does not reach
    the run's destination for every audience member.

  The last check is the Delivery of the Run's request. The Invocation gateway
  locks the version's whole closure, the same closure as a briefing
  reference's (`lockBriefingVersionClosure`). It then re-runs these checks
  (`assertBriefingVersionDispatchable`) on the destination that Delivery is
  authorized for, so a Source that refuses that destination leaves no
  accepted Delivery.

  A refusal is a `RunPreparationError` with that code.

  The model's reply is read from the Run's canonical output, in this order:
  `result.output_text`; then `result.structured_output`, the reply's
  `information_briefing.v1` object, which the canonical writer kept because
  the briefing Run's contract declares that schema (see `RUNS_AND_OUTPUTS.md`);
  then `result` itself when it is a briefing; then the envelope's `summary`.
  The structured channel is what keeps a long valid reply whole, since the
  summary is capped at 32,000 characters. A summary the redactor cut, with no
  structured briefing, is refused as `briefing_output_truncated`, not taken
  for the reply. The Supervisor's
  managed fail-fast rule leaves the Run terminal, never `waiting_for_review`,
  and the reconciler `information_briefing` (canonical `runSettlement`,
  replayed by recovery) fails the version, releasing the scope. Settlement
  settles only the current attempt and validates the output against the
  manifest:
  - refs exist; facts cite material; `affects` needs context;
  - `new` must cite new inputs, and `update` must cite revised or
    evidenced-change inputs;
  - background supports `ongoing` only.

  It also refuses publication when the overview's dependencies are no longer
  readable.
- **Reads.** `projection.ts` re-authorizes on every GET (which never
  generates). An overview whose dependencies are not readable withholds the
  whole briefing; other dependent units are hidden and counted. Outdated
  Project context is flagged. `source_domains` counts distinct domains, not
  independent confirmation.
- **Held sealed days.** A sealed day that cannot start now is held: a
  `blocked` day row with its reason, its own date and cut-off, and its
  deferred request (`request_json`: origin, Automation, execution, label).
  Reasons are another version of the scope in flight
  (`briefing_scope_busy`), an earlier day still held
  (`briefing_earlier_day_pending`), or a blocking refusal. The in-flight
  version is never taken as that day's result. Held days start earliest
  first: when a version of the scope settles (the briefing projection calls
  `resumeHeldDays` after its own transaction), on the next daily fire, or on
  an explicit `POST {date}`. A day is held only if it passes the history
  rule at that moment: no version of the scope, published or in flight, may
  have a later cut-off, with the in-flight version excepted because it is
  only a temporary wait. The blocking-refusal hold path makes the same check.
  An out-of-order backfill is therefore `422 briefing_history_before_latest`
  whether the scope is idle or busy, and leaves nothing to resume. Once held,
  a day is ordered only against later sealed days, so a manual version
  published while it waits cannot strand it. One Run per scope still holds.
- **Current consumers and routes.** Personal Reading keeps `BriefingPanel` /
  `PersonalBriefingPanel` and its bounded GET polling, explicit generation,
  cancellation and daily setting. Project Reading uses the dated composition
  surface described below. The old Project briefing panel and separate daily
  page are retired; the unified archive reads exact old briefings through the
  same permission projection. Project `POST information-briefings` and
  `PUT information-briefings/settings` refuse with410
  `project_daily_briefing_replaced` after authorization; Project overview reports
  `can_generate:false` and `daily_enabled:false`. Historical GET/cancel/adoption
  and already-admitted canonical settlement remain. Personal routes are unchanged.
- **Shared web display.** `library/briefing/BriefingView.tsx` renders both retained
  Project analyses and personal briefings, including exact evidence links and
  current withholding. Archived Project bodies never mix with a latest briefing.
  Evidence can include an optional source-text `excerpt` of at most400 characters
  for the citation card. Only currently authorized, included material is projected.
  Retained references re-read the exact snapshot via `sharedOriginalVersions` under
  the whole current audience and match item/artifact/hash; they never substitute a
  newer body or the mutable item excerpt. Other references use the readable item's
  source excerpt. Private analysis/annotations are not a preview fallback. Withheld
  results do not load or expose preview text; unavailable text remains absent. This
  reuses the existing bounded original projection without new generation or storage.
- **Change notices** (`notifications.ts`): built in the settlement
  transaction that publishes the current attempt; a replay, a failed attempt
  or a late attempt never reaches it. A notice is sent only for a delta with
  a highlight the whole audience may read now whose validated novelty is
  `new` or `update`. A baseline, a "nothing new" check, an `ongoing`-only
  version or a withheld change sends nothing.

  Each current audience member (Project readers; a personal briefing's owner)
  gets one private Inbox pointer through `OperationalAlertService` (kind
  `briefing_changes`). It is keyed `briefing:<scope_key>:<user>`, so a later
  meaningful version updates the same notice: at most one live notice per
  scope per person.

  The title and message are generic. The Project, briefing and version live
  only in the pointer payload, never the notice's `project_id`, so a person
  who loses access sees no name or text. The Inbox links to the briefing
  surface, which re-authorizes on open (B24A).
- **Follow-up** (`followUp.ts`, `highlight.ts`): `POST …/:briefingId/highlights/:index/follow-up`
  returns the exact text and writes nothing. The web panel holds a
  `briefing_highlight` Thread Reference and opens a draft:
  - a Project highlight goes to that Project's mainline Room;
  - a personal highlight goes to a new private Room (`personal: true`) in a
    Project the reader picks.

  At the explicit send, `RoomReferenceService.attach` resolves the reference
  again under the attacher, with these gates:
  - the whole briefing (comparison closure included) and every dependency of
    the highlight must still stand;
  - its Sources must consent to every enabled runtime Profile of the Room's
    active Agents. An active Agent with no enabled Profile has no execution to
    check, so the attach fails closed (`briefing_reference_execution_unresolved`,
    409). A Room with no Agent takes it as a draft only people read;
  - a Project highlight is accepted only into a Room of the same Project;
  - a personal highlight is accepted only into a Room whose audience is its
    owner alone;
  - the content is non-disclosable: a wider target is refused
    (`briefing_reference_scope_mismatch`) even with a disclosure
    confirmation.

  The copy is a system-role `reference` message fenced as untrusted, with
  provenance (briefing, highlight index, evidence item ids). For people it is
  then that conversation's own content, as every reference is: copied once,
  not re-read (the contract of protocol `threadReferences.ts` and
  [Rooms](rooms.md) "Thread References"; ADR 0018 governs Room audience and
  visibility, not model egress).

  Model egress is a separate gate, applied at every Delivery that carries the
  copy (`referenceDelivery.ts`). Attach time cannot know where the text will
  go: an Agent or Profile may be added, enabled, switched or edited before
  the send. The Runtime Context planner (`PgDirectProvider`, and
  `PgCheckpointContinuityProvider` for provider-backed continuity) and the
  Invocation gateway re-authorize each briefing reference the Delivery would
  carry, as its attacher reads it.
  - **Against what.** The model destination the Delivery is authorized for,
    never the live, editable runtime Profile. It is derived from the Run's own
    persisted adapter and ModelProvider (`runtimeContext/runDestination.ts`).
    The gateway uses the destination its own `authorizeEgress` computed under
    its locks. The planner uses the same classifier without locks.
  - **Through what.** The one Source consent gate, entered with that
    destination (`assertSourceEgressAllowedForDestination`; the Profile-based
    `assertSourcePromptEgressAllowed` resolves a destination and calls it).
  - **Locks.** Inside the Delivery transaction the gateway first locks the
    reference messages, then the whole authorization closure of the copy
    (`lockBriefingReferenceClosure`). The closure is what `authorizedHighlight`
    reads for the overview, the highlight's refs and the comparison closure of
    earlier versions. Everything is locked `FOR SHARE` or on the shared side of
    an advisory lock, in this order:
    1. the briefing rows;
    2. the audience. For a Project briefing, the whole Project audience
       (`projects/access.ts`, `lockProjectAudience`): the Project row, every
       `project_members` row, then the `users` and `space_memberships` rows of
       its owner and members. For a personal briefing, the owner's Reading
       opt-ins (`lockReadingPreferencesShared`, the shared side of the lock
       `ReadingPreferences.set` takes), the audience of each opted-in Project,
       and the owner's `users` and Space membership rows;
    3. context roots: the cited Tasks and personal Following Goals. A Brief
       version is held through the Project row;
    4. scope signals: Following goal items with their Goal and binding,
       monitoring decisions with their Project links, Corpus entries, channel
       item links with their channel;
    5. `content_access_grants` on those Tasks, Source items and Source
       connections, and every user's subscriptions to those connections;
    6. then, through the gateway's canonical Source locks (as for a retrieved
       Source item), each Source item with its connection and the attacher's
       subscriptions, then every other Source connection.

    Only then does it re-verify. The locks are held until the Delivery and its
    Snapshot commit. A revocation through any canonical writer either commits
    first and the Delivery is refused, or waits for the Delivery's commit.
  - **Membership fence.** A new Project member is an insert, which no row lock
    on existing members would see. Every Project membership writer
    (`PgProjectRepository.addMember` / `removeMember`) therefore takes
    `lockProjectAudienceForChange` (`FOR NO KEY UPDATE` on the Project row) in
    the same transaction as its write. That lock conflicts with the Delivery's
    Project share lock, so a membership change and a Delivery resting on the
    whole audience are serialized either way.
  - **Refusal.** A refusal throws before an envelope is planned or a Delivery
    accepted. A turn with no known destination carries none
    (`briefing_reference_execution_unresolved`).
  - Which references a vendor CLI turn carries: those attached after the
    Agent's last reply, before the current message.
  - A resumed session reads them in the Room increment of its recipient
    instruction.
  - A fresh session is sent no transcript, so each copy is its own required
    `room_briefing_reference` item (reference data, `external_untrusted`).
    The gateway checks that item equals the stored copy.
  - The transcript is never replayed, and nothing relies on the Agent calling
    `conversation.read`.
- **Adoption** (`adoption.ts`):
  - `POST …/highlights/:index/adoption/preview` drafts the Task and writes
    nothing. It needs write access: a Project writer, or for a personal
    briefing its owner.
  - `POST …/highlights/:index/adoption {preview_hash}` re-authorizes and
    re-drafts the highlight in one transaction and refuses
    (`briefing_adoption_changed`, 409) when anything changed since the
    preview. The Task is created through `PgTaskRepository.createTask`, which
    writes the Task and its `task.created` event, with the Project lock and
    writer check.
  - A Project highlight becomes a shared Task of that Project. A personal one
    becomes its owner's private Task with no Project, never a shared one.
  - Scope first: preview and confirm verify that the briefing belongs to the
    route's scope (Space, Project or owner) and that the caller may write
    there, with the Project lock, before anything is looked up by its id.
    Someone outside the scope gets 404 at both.
  - Idempotent per (briefing, highlight) under an advisory lock and
    `metadata_json.briefing_adoption.key`. An existing Task is returned, and
    named in the preview's `existing_task_id`, only through the canonical Task
    read gate (`PgTaskRepository.findReadableTask`, the gate `getTask` uses).
    If one exists that the caller cannot read, confirm answers 409
    `briefing_adoption_exists` and creates no second Task. Provenance records the briefing,
    version, highlight, refs, evidence item ids and context sources. No
    Memory or Knowledge is written; afterwards the Task follows ordinary Task
    sharing.
- **Limits shown before generating.** The overview DTO carries `limits`
  (`BriefingLimitsSchema`), filled from the server's own `BRIEFING_LIMITS`
  and, for this scope, the Runs it started in the last 24 hours as of that
  read:
  - Runs per rolling 24 hours, retries included;
  - attempts per version;
  - the time limit of one Run;
  - news inputs, background families and carried items per version;
  - request characters.

  `token_cap` and `cost_cap` are always null: there is no token or currency
  cap during a Run, and the cost depends on the runtime. The shared
  `BriefingPanel` shows them to those who may generate (Project and personal
  alike); no number is copied into the web app. Counts are never presented as
  money.
- **Web actions** (`library/briefing/HighlightActions.tsx`): each set of
  actions belongs to one highlight: scope, briefing id and the highlight's
  stable `index` (never its position among the highlights this reader
  sees). The Panel keys the actions and the View keys the cards by it. A
  change of owner drops open previews, results and the busy state, and
  invalidates pending replies. A preview acts only for the highlight it was
  made for. The busy state belongs to the request that set it: closing a
  dialog releases it, and an earlier request finishing late does not release
  a newer one.
- **Not verified.** Output quality with real models (event grouping,
  contradiction handling, false merges) and real instances are unverified.
  A synthetic published Project Instruction was checked with the production
  planner in two setups: the briefing Run's closed setup, and a legitimately
  re-bound Project setup with retrieval off and no pins. It was not injected
  in either; other policies or explicit controls were not tested.

## Related files

- `server/src/modules/informationDigest/`
- `server/src/modules/interestProfile/`
- `server/src/modules/sourceAnnotation/`
- `apps/web/src/modules/library/InformationDigestView.tsx`
- `apps/web/src/modules/library/InterestProfileControls.tsx`
- `apps/web/src/modules/projects/reading/{ProjectComposition,TopicAnalysisArchive,ReadingHistory}.tsx`
- `server/test/informationDigestDb.test.ts`
- `server/test/informationBriefingDb.test.ts`, `informationBriefingAccessDb.test.ts`, `informationBriefingDependencyDb.test.ts`, `informationBriefingPersonalDb.test.ts`, `informationBriefingActionsDb.test.ts` (fixture `server/test/support/briefingFixture.ts`)
- `server/test/interestProfileDb.test.ts`

## Related docs

- [library.md](library.md)
- [sources.md](sources.md)
- [automations.md](automations.md)
- [../architecture/PROJECTS.md](../architecture/PROJECTS.md)
- [../BOUNDARIES.md](../BOUNDARIES.md) — B54/B55/B56

## Confirmed Project monitoring (P2)

A Project with an active monitoring version uses the Sources-owned
`monitoring/delivery.ts` selector. Initial sealing and every Project Digest date
first take `monitoring-delivery:<space>:<project>`, then Digest takes its existing
scope/day lock. Selection and writing occur inside that transaction, with no IO.
The selector excludes both sealed initial membership and all Project Digest
membership, uses all current Project readers' full Source access, excludes shared
Corpus triage exclusions and dismissed decisions, and preserves private feedback.

Candidates must have a successful objective annotation and scoped relevance
decision. The decision's post-processing Run joins its actual monitoring
operation/version; changing presentation configuration cannot relabel an old Run.
`ready_at = greatest(project Source link creation, annotation time, decision update)`
must precede the complete day's end. Ready backlog is eligible regardless of the
old material's publication/Corpus date; this admits late annotation on a later
day. Current-day ready items rank ahead of older ready backlog. Preview reads and
`check`/daily operations do not reserve recommendation membership.

`information_digest_items.provenance_json` freezes bounded summary, evidence
depth, actual version/hash, decision/Run references and ready time; membership,
order and rationale are already immutable item rows. Hydration uses the frozen
summary and rechecks the complete current Project audience, not just the viewer.
Monitoring snapshots suppress team aggregates rather than exposing stale counts
about newly inaccessible rows. Older Project and personal snapshots retain their
original selection, hydration and history semantics.

An existing date remains idempotent. Missing monitoring dates may only be built
later than the latest sealed Project date. A backward request returns 422
`monitoring_history_before_latest`; lookup disables that backfill and explains it.
A stale scheduled slot is audited as skipped and advanced, never backfilled behind
newer snapshots. Generation still performs no Source/model calls and never waits
for all pages/analysis. Frozen coarse coverage distinguishes not_run, no_new,
analysis_pending, quota_paused, partial coverage and source failure.

The accepted monitoring schedule coordinates the existing single hidden Project
Digest Automation. `monitoringSchedule.ts` uses the provisioning scope lock,
refuses another owner's row or ambiguous duplicates, and changes only the accepted
owner's cadence/timezone and resumes that same owner's paused daily row when
the accepted configuration explicitly enables daily delivery. It never creates a second concurrent daily Digest.
Manual initial results remain separate from complete-day snapshots, and GET
never generates either.

Monitoring coverage belongs to the snapshot's local period. Generation selects
operations created in `[period_start, period_end)`, preferring a daily operation
whose frozen local_date and scheduled slot also belong to that period, then the
latest scheduled rule `slot` operation, then the latest manual/check operation in
the interval. However often a rule collects, the snapshot stays one complete day. Earlier quota/no-new outcomes and
future operations do not stand in for a missing day: no match freezes `not_run`.
A settlement after the day cutoff is represented as analysis pending, not copied
back as a completed historical state. Matching operations supply their frozen
configuration version and recommendation limit; with no run, the current confirmed
configuration only supplies selection settings. Existing snapshots never change.

## Unified reading projection

`ReadingService` / `ReadingRepository` own the read-only, Space-local reading
projection. `GET /api/v1/spaces/:spaceId/reading` accepts `view=pending|read|all`,
`limit` (1–100, default 30), optional `q`, optional `topic` (one visible followed
goal) with `topic_selection=important|all` (default `all`; requires `topic`),
optional `favorite=only`, `sort=newest|oldest` (default
newest; part of the cursor, so a cursor of the other order is refused with 422;
cursors issued before sorting read as newest) and an opaque `cursor`. Each item
carries the viewer's own `reading_progress` ({current, furthest} or null) from
their private Reader position (see [Reader](../architecture/READER.md)); it is
never read state. `deletion` says that the viewer may
[delete the item](sources.md#deleting-a-persons-own-material). It is null on a row that stands for several copies
or a topic change, and on one that does not belong to the list's own scope. The same path
under `/projects/:projectId/reading` scopes it to a readable Project without
requiring the personal opt-in. Neither GET generates, fetches, ranks, writes a
snapshot or runs a model. `pending` is the default: unread/skimmed recommendations
across all retained days, excluding personal dismissals. `read` includes
read/discussed recommendations. `all` adds personal Library material, or the
Project's legitimately associated Source material, with no age cutoff.

The personal projection includes only the caller's persisted daily slots and
formal daily/initial Project recommendations from Projects they opted into.
Initial membership is the completed monitoring Operation's sealed
`recommendation_ids` plus saved `recommendations`, never relevance candidates.
All Project contributions recheck the viewer and complete current Project
audience. Withdrawing membership, Source consent or a preference removes that
contribution's name, reason and count; another authorized contribution survives.
Summary-only personal delivery withholds Source URLs. Each contribution retains
its original position, section, reason, frozen summary when available, edition
date/timezone (null for initial delivery), and actual availability time.
`occurred_at` remains article time. Existing edition routes/snapshots are unchanged.

All eligible deliveries are authorized before grouping, filtering and keyset
pagination. The statement works in two steps. First the whole list is authorized,
grouped, filtered, counted and paged as narrow rows: each group's facts (time,
state, search or topic match) come from one aggregation by reading key, without a
per-group scan of the authorized rows. Then titles, summaries, reasons, topics and
material references are composed for the page's rows alone; do not add a shown
field to the first step. A `scoped` row has passed the item's access and its
connection's consent, so later gates use its `effective_level` and ask only what
they add. Branches that a read does not need (another scope's, search, topic,
supply without a live grant) are not written into the statement. Search reuses
`escapeLikePattern` with an explicit SQL escape character, so percent,
underscore and backslash match literally. A group sorts by its first eligible delivery time plus its stable
Sources revision key; an additional recommendation adds a reason without moving
or duplicating it. A cursor binds the Space, caller, view, search and Project,
and freezes delivery arrival time. New arrivals appear on a fresh read. A changed
permission/preference/content-membership fingerprint returns 409 and requires
restarting pagination, rather than using stale authorization or a shifted group.
Reading over all Spaces (`GET /me/reading`) continues a Space from the end of the
merged page (`ReadingService.listFrom`), which can lie past that Space's own last
shown row. Only there the fingerprint also covers what could bring a row in between
(`bindEntries`): the keys and times of all rows the filters take, for `view=pending`
whatever their reading state, plus the pending items set to unread since the list
began or with a dismissal undone. A change is 409. Taking an ordinary pending item
out does not change it; one given back since the list began and then opened or read does. A Space with
no shown row is read from its start, so a row that came into it is shown. A material
that becomes unread because its retained text changed is not covered. One Space's
cursor is unchanged.
Counts are computed only after current authorization and grouping.

`GET/PUT .../projects/:projectId/reading-preference` reads/sets
`{show_in_my_reading:boolean}`. The typed `reading.projects` ScopedSettingsStore
descriptor uses `space_user`, defaults off, and serializes concurrent edits with
a transaction lock. A Project viewer can change only their own preference; it
never mutates shared monitoring configuration, subscriptions or schedules. The
`GET` is shared with the personal Assistant as `reading.preference`
(`informationDigest/personReads.ts`): the same body and refusals, attributed to
the Project its path names.

`PATCH .../reading/items/:itemId/state` accepts `read_status` and/or `dismissed`
and returns `{updated}`. Sources resolves the current authorized equivalent
revision members and writes their private state atomically through `SourceItemUserStateStore`. No caller-supplied member list is accepted. Opening Reader remains
skimmed, not completed. Explicit read/restore actions outrank later incidental
opens on a new duplicate; only a changed retained body revision invalidates completion.
Metadata/raw hash changes and the first extracted body do not invalidate it.
Dismissal changes only `progress_json.reading_dismissed`, without changing
Project relevance or interest feedback. The authenticated context resolves the anchor's origin: personal interest
recommendation/Library material is `library`, a personal serendipity slot is
`serendipity`, and a Project context is `project`. Copied members have no new
interest evidence and retain existing origins, including NULL. A non-reading
change leaves a new origin NULL. The Project-scoped state path is
`PATCH .../projects/:projectId/reading/items/:itemId/state`, with the same strict
request schema and current Project gate; the client cannot supply an origin. Digest maturity uses the Interest Profile service’s canonical
evidence inputs; Project-origin state is also excluded from exploration reading
shape. Cards expose `reader_origin` for the Reader request.

The protocol schemas are in `packages/protocol/src/reading.ts`; typed client
methods live alongside `informationDigestsApi`. The shared `ReadingWorkspace` and bounded Home preview consume this contract;
UI pages do not reproduce grouping, permission, pagination or state semantics.
Edition reads remain separate fixed scope/date history.

### Reading workflow verification

Cross-scope acceptance uses `readingDb.test.ts` with real PostgreSQL and the
explicit `readingBrowserAcceptance.browser.ts` Chromium harness. It covers
personal + Project A/B contribution withdrawal, retained personal saves,
version separation and current-ACL counts, Corpus lookup with one Reader body,
old backlog/keyset arrivals, private read/restore and frozen daily history.
`informationDigestDb.test.ts` exercises missing/backfilled history and delayed
scheduled snapshots across Shanghai and New York's 23/25-hour DST days;
`projectInformationMonitoringDb.test.ts` protects sealed initial versus daily
membership and late-settlement coverage. The browser uses real reading,
preference, edition and Reader routes; shell metadata is fixture-backed.

## Project Reading first-stage theme versions (R2)

`topics/` adapts the existing briefing kernel to `following:<goalId>`: one
Project Following per scope, immutable version/manifest, existing Run/Job and
canonical terminal projection. `project_reading_rounds` (append-only, migration
`0007_project_reading.sql`) records the collection barrier and links its actual version. `rounds.ts` owns
admission/wakeup/audit recovery; `service.ts` owns explicit analysis consent,
barrier decisions/cancel/retry/read; `scope.ts` supplies only this Following's
shared originals, approved strategy and exact purpose. Sources remains the
original writer through its facade. R3 Project composition is described in
[Project Reading stage two](#project-reading-stage-two-immutable-compositions).

Inputs are deterministic extracted Snapshot/Artifact/hash references, never an
Agent's `source_text` assertion, private annotation, private analysis, collection
excerpt or personal read/favorite state. Only chosen originals' bounded text is
loaded: up to40 news families, existing bounded comparison/background,6000
characters per original (lower levels3000/1500), and48000 total prompt+instruction.
Existing carry bound200 and overflow accounting remain; metadata selection may
scan the scope's retained membership and is not a claim of constant SQL work.
Strategy prose is bounded4000. Truncated original blocks make coverage incomplete;
no clipping is presented as exhaustive reading. The canonical structured output
channel preserves valid long replies. Theme output adds required `topic.quick_line`
(240), `topic.summary` (1200) and `topic.stop_reason` (600), alongside existing
findings/impact/context refs; optional evidence roles are support/challenge/
supplement/risk, not four compulsory buckets. The overview names every supplied
reference (bounded64, enough for40 originals plus Project/strategy/coverage
context). This makes the whole theme's quick line, summary and other prose share
one conservative authorization closure.

The adapter freezes Project context and approved PromptCatalog method/provenance
and the selected Profile configuration fingerprint at collection admission, then exact retained originals at material terminal or
the900-second deadline. Coverage of failed/pending Sources is code-owned context,
not a model-invented completeness claim. Historical originals remain exact across
new extraction versions. Dispatch/Delivery/settlement revalidate freshness,
current consent and whole-audience access; delivery uses the frozen actual Run
destination and canonical Source locks. Generic Run detail/list additionally use the whole version authority through the Information Digest facade; they cannot copy raw prompt/output around the theme projection. Every read/export rechecks Source
retention/capture/full read/egress and every context/comparison dependency, with
no oversight grants. A later public context version is stale history rather than
secret, but cannot be used to dispatch a stale frozen request. Actual withdrawal
withholds the whole dependent theme, including its summary/labels/evidence.

A queued attempt uses the existing closed Work Context (retrieval off, no pins,
no tools); there is no extra search/model loop. A Profile configuration change refuses future admission/dispatch against that frozen round, but is not a historical read-permission withdrawal. Admission refusal rolls back the
kernel's partial writes before recording a blocked round. Canonical worker death,
stop ACK, terminal replay and late attempt CAS remain in Runs; completing a Run
alone is never the collection barrier. R2 intentionally adds no shared-briefing
notifications, Task adoption, Memory or private reading-state writes. Personal
briefings, existing Project briefings and sealed daily editions keep their scopes
and consumers. R3 will consume theme version references, not resend all original
bodies or relabel an old purpose's output.

Theme admission serializes decisions for one Following and locks its linked
briefing before its round. This matches the row order used by composition and
cancellation. Terminal reconciliation for a Following finishes its rounds
without entering the sealed-day queue used by the personal and Project scopes.

R2 collection coverage (`following_coverage`) remains in the frozen prompt,
manifest and authorization dependencies, and each round exposes its current
coverage. It is operational metadata, excluded only from the Following adapter's
semantic context hash: a failure/pending count changing alone does not re-run a
model or refresh the previously published body's timestamp. Original evidence,
purpose, approved method and Project fact changes still change semantic input
and may require reassessment. Ordinary Project/personal briefing hash semantics
are unchanged. Optional theme-admission refusals are exposed as bounded
`analysis_admission` metadata without pretending a theme was created; authorized
collection continues. See Source Goals for the savepoint/cohort failure boundary.

## Project Reading stage two: immutable compositions

`composition/` deterministically references first-stage Following briefings; it
never resubmits originals to a model, creates no Run, and adds no spending consent.
`project_reading_compositions` stores immutable ordered references (at most100)
without copying theme text: goal/purpose version, round/sequence, briefing id and
its original publication time. Migration0008 adds the edition's local date,
IANA timezone, per-day revision, frozen safe check states and day indexes. The
existing global revision remains an internal uniqueness/order identity. Publication
and reads use the dated format only. Existing data must be normalized operationally;
runtime code does not infer historical dates or adapt undated records.
There are no generated cross-theme claims (`not_generated`).

The existing Project daily digest Automation retains its sealed complete-day
selection for Inbox/delivery consumers; it does not publish Reading content versions.
Personal digest/briefing behavior is unchanged. Collection admission freezes the
Project timezone and slot-local date in the Job, theme round and collection audit.

Existing theme rounds are the preparation lifecycle, including their frozen input
snapshot, collection/analysis progress, failures and retry identity. Date reads
project that day's round/audit progress even before a body exists; no draft edition
store or copied previous-day report stands in for unfinished analysis. An exact
published-version read retains its immutable check snapshot.

Only admitted analysis rounds can queue the composition writer. Under the existing
Project lock, publication waits for every frozen cohort target to complete, resolves
new authorized analysis bodies, and adds at most one content version for that cohort.
The base contains only the same day's published sections. No-new, empty, failed,
cancelled or superseded checks do not increment versions. Replayed callbacks and
concurrent cohort completions reuse existing references. A later successful analysis
can publish the next day-local version; a new calendar day alone cannot. No-new
checks never relabel an earlier day's report as a new body. An unattached real report
retains its archive entry and its own original publication retry.

Pausing Following or disabling analysis preserves published history. Goal deletion
and Source/Project access withdrawal withhold content at read time without creating
a synthetic content version. GET never publishes, repairs or starts work. This
reuses the existing round store, JobQueue, Project lock and authorization projection;
no additional queue, lifecycle table, model invocation or dependency is introduced.

Routes (same Space identity and canonical Project ACL):
- GET `/api/v1/spaces/:spaceId/projects/:projectId/reading-compositions?date=…`
  reads the selected day's latest revision and up to20 day-local revisions; no
  date means today in the Project timezone. Date views follow that day's admitted
  work, including work delayed past midnight; exact revisions use saved check states.
  Missing analysis bodies remain missing.
- GET `.../reading-compositions/:compositionId/export` reads the exact immutable
  dated version with current per-section authorization. Its version directory
  still lists the selected edition's newest20 revisions, retaining the pinned
  revision within that bound if older. Selecting a body never narrows navigation
  to that body alone; metadata does not hydrate sibling report content.
- GET `.../reading-compositions/history?cursor=…&date=…` is the single archive:
  dated editions and unattached published topic analyses. Attached topic reports are read
  through their edition rather than duplicated as archive rows. It returns20 metadata rows and
  a keyset cursor retaining PostgreSQL timestamp precision, with no20-record expiry.
- GET `.../reading-compositions/analyses/:briefingId` reads an exact archived topic
  through its original scope and full permission closure, without generation consent.
- POST `.../reading-compositions/retry` is writer-gated and only retries failed
  publication of today's completed analysis bodies; it neither creates a version
  for a collection-only check nor starts another model Run. The overview shows
  queued, running and failed composition status; it reports `complete` only for a
  composition that same view watched while queued or running, so a retry ends
  with a visible outcome and an already-complete day shows no status line.

The composition read checks its source goals in one query and skips briefing
reads for missing or deleted goals. Eligible sections are resolved through
`projectBriefing` and its full current audience,
Source retention/capture, actual destination, original/context/comparison closure.
A withheld section has no briefing, summary or quick line. No copied Artifact or
Run is created as a read bypass. Ordinary configuration drift remains distinct
from withdrawal of access, as for the referenced historical theme itself.

The old Project-wide AI briefing schedule is retired for every Project, including
stored opt-ins, rather than selected by a sticky goal flag. No sticky cutover is
written/read. Existing preferences and in-flight Runs are not deleted or cancelled;
their terminal settlement and historical read contracts remain. Following analysis
still requires its exact-purpose execution consent, independent of daily publication.

A withdrawn section can rejoin after a successful no-new collection check without
another model Run. Only a missing section and an actual ready `no_new_material`
row with null result qualify: the writer resolves that check's frozen previous
published theme in the same scope (no later than its cutoff), then repeats the
normal Project/scope/ready/topic/purpose and full current authorization checks.
The published purpose must match the checked round; the section keeps the old
briefing id and original publication time. An unchanged section retains its identity; the new check may still create a
daily revision through its check snapshot. Empty/malformed/failed/queued outputs do not gain a fallback.

### R5 consumer projections

Authorized composition sections additionally expose bounded `purpose_text` from
the referenced briefing's frozen `following_purpose` context, never today's Goal
intent. Withheld sections return null. Theme analysis consent accepts optional
RuntimeSessionConfigSelection values; existing session validation checks the current
advertised profile choices, and admission freezes them into round execution and
canonical Run overrides. Unselected existing briefing consumers keep their contract.
The Reading query optionally accepts `favorite=only`; filtering precedes totals
and pagination, is private to the viewer, and is included in cursor scope.

When called by an Automation fire, digest generation, weekly probe materialization,
briefing request and target-result settlement join the Automation invocation's
current-admission/Job-claim checks in their own short transactions. External
probe I/O remains outside them. The same services serve direct callers without
an Automation invocation; no alternate digest or Run engine is introduced.

### Operation-core Reading preference

`PUT .../projects/:projectId/reading-preference` is a formal adapter for
`reading.preference.set`. The strict input carries the path Space/Project and
`show_in_my_reading`; the user is always the authenticated person. The typed
client sends one keyed command and never retries automatically. Readers,
including Project viewers, retain control of their own opt-in.

The canonical `ReadingPreferences.set` locks the Project and its audience before
the active person and Space membership, then rechecks Project read authority and
takes the existing per-reader
preferences advisory lock and scoped settings writer. Core calls join the
branded transaction: preference, fail-closed policy audit and replay receipt
commit together. Direct Pool callers keep the same canonical short transaction.
Same-key replay rechecks current account, Space and Project access and returns
the original preference receipt without overwriting a later choice. The receipt
contains only the requester's identity, Project and boolean; no material text.

### Operation-core private Reading items

The existing `POST .../projects/:projectId/reading/items/:itemId/favorite`
and `PATCH .../[projects/:projectId/]reading/items/:itemId/state` are formal
adapters for `reading.favorite.set`, `reading.project_state.set` and
`reading.personal_state.set`. They require an idempotency key and return the
operation receipt. The typed client unwraps `{item_id,favorite}` or `{updated}`;
its optional final key argument permits retrying the exact user intent.
All three commands are human-only and set only the authenticated reader's state.

`readingMutationAccess` discovers equivalent SourceItems, their connections and
collecting Sources, Project memberships, Following memberships and immutable
changes, saved links, Corpus bridges and digest/initial deliveries before locks.
It reuses `lockSourceRetrievalRelease` for sorted Project audiences, active
people, Source roots/grants, channels, subscriptions and historical windows;
then pins the discovered membership owners and the reader's opt-ins until commit.
Changed dependencies/audience or an expanded family cause a conflict, rather
than extending the lock set after admission. Canonical Reading context and Source
permissions are checked again under those locks, including on receipt replay.
The Source release helper pins subscription history for additional audience
members as well as the caller; its ordinary one-person behavior is unchanged.

`favoriteMaterial` and `ReadingService.state` join core transactions, and open a
short transaction for direct Pool callers. Favorites remain exact-item flags;
normal state updates still propagate through the Source owner's authorized
reading identity group without fabricating opens or overwriting other origins.
`topic_change_id` acknowledges only that immutable Following delivery through
`changeReadingState`, leaving material-global state untouched. The private state,
fail-closed policy audit and idempotency receipt commit or roll back together.
Replay rechecks the current account, Space, Project, Source and Reading admission,
returns the old receipt, and never overwrites a newer choice.

Reading Job controls use strict keyed core commands at their retained URLs:
composition retry queues only the failed day's complete cohort; deep-read start
joins the canonical private Run and agent_run intent; cancellation commits only
Run intent and awaits Host acknowledgement; annotation retry atomically reopens
only the responsible eligible episode and queues its existing worker. Source,
retained-original and context closures stay locked through commit, replay checks
current authority, and workers fence dispatch/result writes by current claims.

### Serendipity feedback operation

The retained feedback POST is a formal adapter for
`digest.serendipity.feedback`, with a required idempotency key and strict shared
input/output schemas. The typed client unwraps the existing feedback result.
The canonical feedback owner joins the core transaction: feedback, domain state,
pending recommendation changes, policy audit and operation receipt commit or
roll back together. Replay rechecks active person/Space membership and personal
digest ownership. Discovery gathers the domain pool's Source references and
recommendation Activities before the shared Project/person/Space/root lock
order; effects take exclusive root locks, and discovery is rechecked before the
item/domain feedback locks. No Source text is read or released here. This
operation changes no interest facts, active Memory, provider work or Job engine.

### Operation-core daily briefing settings

Both retained personal and Project settings PUTs are strict keyed core adapters
(`briefing.personal.settings.set`, `briefing.project.settings.set`). The canonical
`setDailyBriefing` owner joins the command transaction: its existing Automation
configuration, mandatory policy audit and receipt commit together. Enabling pins
the selected legal owned Agent/Profile; it creates no Run or Job and releases no
Source material. The existing trusted generation path still checks execution,
consent and current audience when it runs. Explicit Agent/Profile fields remain
valid. The typed personal client unwraps the existing boolean response.

Replay rechecks the active person and current scope authority and returns the
original setting result without overwriting a newer choice. Project settings
retain the conditional 410 `project_daily_briefing_replaced` after read/write
authorization (the formal envelope carries that reason in error metadata).
This is not a migration of generation, cancellation, adoption or backfill.


### Reviewed retry and authority-lock recovery

Native backfill and Activity summary perform only database work and atomically
commit the business result, mandatory audit and completed Job. Distinct keys
reuse pending/claimed/running Jobs and completed results; failed/cancelled Jobs
permit a fresh intent. This rule does not apply to external-effect Jobs.

Reading preference, annotation retry and the two Source-backed interest commands
opt into the core's `domainAuthorizationFirst` path. After nonlocking current
actor/grant checks and request-key reservation, the domain discovers and locks
its complete Project/audience/person/Source closure before core pins and rechecks
the actor. These registrations have no approval mapping, placement or terminal
Run owner. Replay locks the original result's closure before actor locking,
without rediscovering a new candidate set. Other core operations retain their
existing ordering. Annotation/history/recommendation owners pass their locked
selection plus a recheck into execution; drift refuses rather than acquiring a
new closure out of order. Direct service callers use the same preparation.

Real-PG barriers cover both legacy and operation preference/annotation entries
and both interest paths. An actual invitation acceptance writer supplies the
second edge: its user lock precedes its membership upsert, whereas the old core
JOIN held membership while waiting on the user. The bounded negative control
proves that cycle on the parent; the repaired reader allows the writer to reach
its business refusal and then completes normally. This is not a whole-system
deadlock-freedom claim.
