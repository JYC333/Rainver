# Module: Imported Sessions

Ambient CLI history: the sessions a person had with their own Claude Code,
Codex, or OpenCode inside a folder, outside Rainver, on a machine they paired
as an execution host ([ADR 0016](../decisions/0016-control-plane-execution-hosts.md)).
This module brings that history into the Project the folder is bound to, and
turns what it holds into proposals. **This document describes the
system as it stands.**

## Why it exists

Someone who has already worked in a folder with their own CLI has existing
context Rainver cannot see. Without it, the first Run dispatched to that folder
starts from nothing, and the reasoning behind decisions already made is
unrecoverable. The import is how that stops being true.

It is deliberately *not* a way to continue a vendor conversation. A vendor
session is never resumed, never treated as an authority, and never read as
state ([ADR 0004](../decisions/0004-context-wrapper.md),
[ADR 0014](../decisions/0014-unified-runtime-context-engine.md) decision 11).
What is imported becomes Rainver's own records.

## Where the history comes from

Codex uses its official App Server when the Host resolves a native Codex
executable. `thread/list` enumerates saved threads and `thread/turns/list`
reads saved turns without resuming the original thread. A writer can keep the
same thread open while this reader imports its saved history.

Other supported runtimes use Agent Client Protocol `session/list` and
`session/load`. Both capabilities are required for this path. Existing
imports that recorded an ACP writer-lock refusal retain that status until a
later successful import.

The Host uses one history reader interface for browsing, counting, and importing.
The import flow trims and redacts records before sending them. The
server never sees the raw replay. Both trimming
and redaction must happen before anything crosses the network:

| Update kind | Kept |
|---|---|
| user text | in full — intent is what a later reader needs |
| agent text | in full — decisions and their explanations live here |
| message images | bounded inline PNG, JPEG, GIF or WebP; unsupported, missing or oversized data is marked unavailable |
| `tool_call` | name, status, and truncated arguments — what files, what commands |
| `tool_call_update` | status and the first 512 bytes of the result |
| `plan` | the last version only |
| `agent_thought_chunk` | dropped |
| `usage_update` | forwarded to the usage ledger, not stored as a record |

Trim output, not conversation text. Output is most of a session's on-disk
bytes. It is also where a printed key would be.

Daemon-side modules: `ambientSessions.ts` (ACP client, enumeration, replay),
`ambientRecords.ts` (updates → records), `ambientRedaction.ts` (secret patterns
and byte budgets), `ambientCounts.ts` (the slow-refresh counts a heartbeat
reports).

## Sync is a set reconciliation, not a cursor

An ambient source is rewritten when a session resumes, split when it is
compacted, and forked when it is rewound. Any "everything after position N"
bookmark is wrong the first time someone uses their own CLI normally.

- **Identity** is `(host, installation, vendor session id, message or tool-call
  id)` plus a content hash. The session id is in the key because Codex numbers
  its message ids `item-1`, `item-2` … per session.
- **The incremental unit is the session.** Replaying costs an agent process, and
  `session/list` reports every session's `updatedAt` in one call, so the server
  sends the timestamps it holds and automatic sync reads only what moved.
  Explicitly selecting a session reads it again even when its timestamp matches.
- **Reconciliation is record-level and server-side.** Seen and identical is
  skipped; unseen is inserted; seen with a different hash is *not* overwritten —
  the first import stays authoritative and `conflict_hash` records that the
  source disagreed, because by then the import may be the only copy. A message
  with identical content and no stored images can gain images in place on reimport.
- **Gone is decided by what the host enumerated**, never by what the server
  holds. `held` (everything the runtime still has for the folder, before any
  window or cap) is kept separate from `selected` (what this sync will replay),
  and an enumeration that returned rows of which none matched the folder is
  reported inconclusive rather than as evidence the folder is empty.
- **Nothing is mirrored.** A vanished source sets `source_state = 'gone'`, and
  a host that lists that session again sets it back to `present` from the
  same enumeration (an unchanged session is never replayed, so nothing else
  would); unbinding a Location, unregistering a Folder, or unpairing a host sets the
  owning columns null and deletes nothing. Re-binding the same folder re-adopts
  the orphaned rows instead of importing a second copy.

## Consent

Binding a folder only counts what the machine holds. Importing is a separate
act, because a person's own terminal history becoming Project content is a
decision.

- The owner-only Project reminder compares the Host's bounded ACP discovery
  inventory (opaque session id and update timestamp only, no titles/content)
  with imported sessions. New, newer and incomplete sessions remain actionable;
  opening settings or changing import consent never means import completed.
  Managed Rainver sessions are excluded. Metadata is refreshed by the Host every
  ten minutes; disconnected, failed, older-than-thirty-minute or old-Host
  inventory is unknown, never proof of an empty or fully imported folder.
- Reminder preferences are independent of sync/visibility consent. “Remind
  tomorrow” snoozes the Location for 24 hours; “Don’t remind for this folder”
  suppresses future updates too, until re-enabled in Folder settings. Legacy
  `offered_at` is interaction history only. It cannot establish a permanent
  opt-out because earlier settings writes also set it.
- A compact manual Import history entry remains on the Project even after
  completion or opt-out. It opens an owner-gated folder list and links to the
  existing import settings. Counts cover up to 50 sessions in the last 30 days,
  not all historical sessions. Browser focus and minute refreshes read cached
  metadata only; they never trigger imports or increase the discovery window.
- **Browse local conversations** opens a dedicated history picker from
  Folder settings. The paginated list scrolls inside the picker, above a
  separate footer. The footer shows **Import selected** only when the list
  contains conversations. It shows **Retry** on error and **Load more** when a
  next-page cursor is present without an error. The empty message appears only
  when loading has finished and there are no conversations, no next-page cursor,
  and no error. The picker covers the full history the paired CLI exposes for that folder.
  Each response includes up to 50 redacted titles, timestamps and selection IDs,
  excludes managed sessions, and is never cached or stored. Preview calls ACP
  `session/list` only. The Host owner with Project write can check up to 200
  sessions across pages and import them with the existing sync command and
  selected visibility. Explicit selections are looked up without the recent
  cutoff. The separate **Import recent** action and standing sync retain their
  recent window. Older paired Hosts must be updated to browse full history.
- **The visibility picker is the only gate**, and it states the consequence at
  the point of choice: *Project shared* is readable by members and is what
  extraction reads; *only me* is a read-only archive that extraction never
  touches. There is no second confirmation later. The
  choice is persisted to the Location's policy rather than held in the page —
  a background sync reads the stored default.
- **Standing consent per (Location, runtime)** is what lets a later heartbeat
  import new conversations. Without it an import happens once. It is revocable,
  and revoking stops future syncs without deleting anything.
- Only the host's registered owner may import, change policy, or delete
  ([ADR 0016](../decisions/0016-control-plane-execution-hosts.md)'s hard rule).
  These are core operations: `host.location.ambient.policy.set` / `.reminder.set`,
  `imported_session.visibility.set` / `.delete` commit in their transaction
  (`importedSessions/operations.ts`); a person's import is the
  `host.location.ambient.sync` Host command, which reads the Host only in its
  Job and whose report is released by the command status read
  (`.agent/modules/hosts.md` "Host commands"): an import that wrote sessions
  and then failed is `needs_attention` with its real report, never "nothing
  happened", and the browser shows what was written. A written session whose
  replay stopped part way (`load_state: partial`) counts in the report's
  `partial_sessions` (optional; absent in older reports, read as 0) and sets
  its `error`, so that import is
  `needs_attention` too, never a clean success; its records are kept and the
  next sync retries it, reconciling by vendor identity. The heartbeat-scheduled
  sync under standing consent is unchanged. `imported_session.visibility.set`
  is authorized — for a new change and before a recorded one is replayed —
  by the service's own `authorizeSession`: the importer, or, while the
  session's Location exists, that Location's Host owner with Project write;
  a row merely existing in the Space is not enough. `imported_session.delete`
  checks each session through the same service authority when it runs; its
  replay returns only the recorded count (the sessions no longer exist to
  re-authorize against).
  Reading goes through the canonical content predicate instead: a shared session
  is ordinary Project content, a private one stays with its owner, and a
  transcript requires `full` access — `summary`, which oversight grants an admin
  over a colleague's private content, does not open one.

## Storage

`imported_sessions` is an independent root Entity
([ADR 0012](../decisions/0012-ontology-ownership-and-language-alignment.md)
decision 6), registered as a content resource so the one read gate filters it,
and not a `space_objects` row: it takes part in no cross-domain semantic
relation and is only ever cited as provenance.

`imported_session_records` holds the trimmed records. `extracted_in` carries
`claim:<id>` while an extraction holds a batch and the bare id once its
proposals exist — written in the proposals' own transaction, so a claim never
outlives committed proposals — the two are distinguishable so a batch left
behind by a process that died can be swept back, which the pending count does before
reporting, because that count is what decides whether the button that would
have swept it is shown at all.

Whole-session references direct the Agent to the permission-checked
original-history tools. Existing conversation messages retain the references
that were attached to them.

The four public read-side shapes — session, record, sync report, and
extraction outcome — come from `packages/protocol/src/ambientSessions.ts`.
Repository row types derive from the session and record DTOs, widening only
PostgreSQL timestamp columns to include `Date`. At the HTTP boundary,
the server converts those timestamps to ISO strings and validates the
strict protocol schemas before sending them.

Each sync writes one `ActivityRecord` pointer (B24A: the Inbox holds pointers,
never content) and forwards any reported token usage to the canonical ledger
under `source_type = ambient_host_history`, attributed to the host owner and
keyed by content so a re-sync cannot count it twice.

## Extraction

Reads a batch of unextracted records from **shared** sessions only — the Brief
has no per-object visibility, so a private session's content would reach every
Project member through it — and produces proposals, never writes
([ADR 0003](../decisions/0003-memory-proposal-flow.md)):

- a **Project Brief draft** carrying decisions and constraints, cited back to
  the records they came from through the Brief's `source_refs`. Decisions are
  strings because that is what `confirmed_decisions` is everywhere. A Project
  with no goal gets one proposed from what was read, cited; a placeholder would
  be worse than none, since the next Run reads the goal as the Project's
  purpose. When neither a goal nor a Brief can be formed, what was found goes
  into the packet below rather than being discarded.
- a **memory packet** whose acceptance creates one `memory_create` proposal per
  candidate, in the project layer. One packet rather than a dozen proposals,
  because a Project's attention list has to stay short enough to read
  ([ADR 0011](../decisions/0011-inquiry-domain-model.md) decision 6).

No Tasks are generated: a "next step" from finished history is usually already
done, and a list of them is work for the reader rather than for the Project.

The contract is the Runtime Context semantic checkpoint schema
(`SemanticCheckpointExtractionSchema`), one strict definition of what a
checkpoint of some work means. This is its only producer now: the live
ledger is audited, never extracted from (ADR 0014 §11), so the system prompt
lives here (`extraction.ts`).

A batch is claimed atomically before the model is called, so a scheduled
extraction and a pressed button take disjoint work instead of both paying for
the same records. A second extraction merges into a Brief proposal already
waiting rather than opening a second one — each proposal carries a complete
replacement for the decision list, so two pending ones would silently drop each
other's work, including across two people extracting into one Project.

Extraction runs unasked only where the person turned that switch on. A first
import extracts once, because someone who has just imported a folder and been
shown raw records has been given nothing to act on; a scheduled sync is nobody
being present, and attended consent does not stand in for unattended spending
([ADR 0010](../decisions/0010-agent-workbench-product-direction.md)).

## Surfaces

- **Folder settings** — the per-runtime import policy: counts, the visibility
  picker, "keep syncing", "extract automatically" (default off), "browse local conversations", "import recent",
  and batch delete of up to 200 imported sessions at once. Each consent switch
  updates only its own setting. Before a folder import, the worker checks that
  the saved visibility matches the choice shown when the import was requested.
  If they differ, the person must review the latest choice and retry. The confirmation names the selected count and keeps that
  batch fixed until the person confirms or cancels. Deleting warns first: the host's copy may already be gone,
  so this can be the only one, and anything already extracted keeps its text
  while its citations stop resolving.
- **Project conversations** — **Rainver conversations** is the default tab.
  Open **Imported conversations** to see imported sessions. Rows and transcripts
  are marked read-only and use the same localized status badges as Folder settings for
  private, partial, in-use and missing-on-host sessions. Only private sessions
  are marked "Only you". The in-use guidance stays beside the transcript and
  folder import controls, with user-facing text in place of raw vendor errors.
  The transcript links back to the imported tab. "Extract to Brief" is
  available when there is something unread.
- **An imported session** — a deterministic derived view (files touched,
  commands run) above the transcript, and a continuation that hands the Room's
  own composer a **reference** to the session rather than dispatching from a
  second path beside it.

  Where it lands follows the session's own audience, and the test is that
  everyone in the destination can already read *all* of it — `space_shared` at
  `full` access continues in the Project's mainline. Everything else continues
  in the person's **personal Room** in that Project — a Room whose audience is
  them alone, opened the first time it is needed and reused after
  ([ADR 0018](../decisions/0018-room-as-visibility-boundary.md)). That covers
  a private session, and equally `selected_users` or a `summary`-level share:
  both name a narrower audience than the Project's readers, so landing them in
  the mainline would be a disclosure the server refuses without a confirmation
  the UI does not show. A private session still gets the button. The
  destination protects it by construction. Do not withhold the button to
  protect it.

  What is held for the composer is the reference, keyed by Room and the
  explicitly opened Conversation draft, not seed text. The reference is
  attached through the Conversation endpoint before the addressed message.
  Abandoning the draft leaves no message or Run behind.

  The transcript keeps user and Agent messages in source order, in the same
  right/left color pattern as Rainver conversations. Raster attachments are
  retained separately from text within the existing record payload; valid
  inline encodings in older records render as images without re-import.
  Missing image bytes cannot be recovered from the saved record. Consecutive tool,
  plan and other activity records form a default-collapsed group; individual
  tool details reuse the normal conversation Tool disclosure. Files/commands
  are also folded by default. Expanding a group exposes the original per-record
  pick controls, and collapsing it retains picks and shows their count. Display
  grouping does not change stored records or reference identities.

  An imported session's records can also be **referenced** into a conversation:
  picked at the source and copied in as a `reference` message, once, with
  provenance and `external_untrusted` trust
  ([`rooms.md`](rooms.md) §Thread References).
  A *whole* session can be referenced for on-demand original-history lookup.
  The file and command overview opens from the transcript header.

  The read is `readImportedSessionForViewer`, the module's own, so the
  transcript gate has one definition. Two things about it. It requires `full`,
  not merely "not denied", because the gate also grants `summary` and a
  transcript is the content itself. And the reference path passes
  `includeOversight: false`: `full` alone does *not* exclude oversight — an
  admin in a Space with `oversight_mode` of `content` or `full` reaches it on a
  colleague's private session — which is right for a person opening the page
  and wrong for a caller that copies the transcript where other people read
  it. Oversight is audit, not a route to publish.

  An Agent follows a whole-session reference through `conversation.search`
  and `conversation.read`, which look up the imported original in bounded
  pages. The reference must be on
  the active branch, and the Run's instructor and every current conversation
  reader must still have full access to the same-Project source without
  oversight. An individual record reference carries only the copied excerpt.

  Carrying a session into a thread is what a thread reference is for. A Room
  conversation has its own Work Context scope (Conversation × recipient), so a
  pin there would stay in that conversation, but nothing pins an imported
  session automatically.

Server-host Locations show none of this: server-side CLIs run under managed
profiles and have no ambient history.

## Frozen Brief revision transaction

After extraction IO, the writer rechecks Project authority and, inside the
proposal transaction, that every record read is still held by this claim in a
session of this Project that is still shared; those sessions are share-locked so
a concurrent *only me* waits for the commit. Otherwise nothing is proposed (409)
and the claim is released. It then pre-admits every
pending Brief request key, then locks the Project and definition mutex. A waiting
unlinked Brief still merges in place. A linked Brief retains its frozen payload
and is superseded with its request while a fresh pending review carries the
merged evidence. Proposal creation, old request invalidation and record read
marks commit together; failure releases the claim for a later explicit attempt.
A newly observed pending draft outside admission conflicts rather than taking
late keys. No model/Host call runs in that transaction and no active Memory is
written by extraction.
