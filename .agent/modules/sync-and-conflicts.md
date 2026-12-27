# Personal Notes sync and conflicts

## Authority and recovery

Only an active owner in their own canonical personal Space can use the
[protocol](client-server-protocol.md#personal-notes-sync). Every request
rechecks the session, source, ownership, full personal read, Source lineage
and write access. Personal Project Notes and outgoing shares are eligible.
Server authorization never follows organizer entries or embedded pointers.
The client chooses a stable UUID before creation. This allows two new private
Notes to refer to each other before either upload. Pointer targets remain
subject to their own read gates. The endpoint cannot change permissions.

PostgreSQL holds the first binary Yjs snapshot for each Note version under
a unique key. Devices load that state and send changed map slots and length.
Each slot contains a whole top-level Tiptap subtree. The server validates
the payload and reconstructs the update on a copy of its own ancestor.
Disjoint edits and identical replacements can converge across versions. Inside
an existing list, disjoint item edits can converge when all participants keep
the same list topology. Different edits to a single paragraph, including text on one device and
formatting on another, and competing structural edits go to review. Devices use the same legacy item IDs when they download the same
body. New items receive random addresses so an old link cannot resolve to a
replacement at the same position. Numbering alone does not conflict with an edit to a different item or
slot.
Drafts and queued writes record the editor's document format version at creation.
Older stored jobs without a version are sent as version 1. Opening an older
browser draft over a Note with rich content requires a comparison before a new
write. An explicitly reviewed edit uses the current format version.
The trial merge must match the expected blocks. At the next authorized read, the server can advance an existing snapshot
through a complete chain of ordinary user revisions, including saves from
an authorized collaborator. Each revision must preserve the unique ordered
block IDs and types. A gap, rollback, other writer source or structural change
starts a new generation. Up to 32 versions of sync state are retained
separately from Note revision history. Status transitions and explicit
Project changes in the Note update path rotate the latest generation even
when the writer leaves the version unchanged.

Body edits can cross a rename, favorite, folder or file change while
visibility, owning Project and status match. Conversely, a rename, organizer
change or attachment can cross an independent body edit when the metadata
still matches. Status changes and reviewed replacements always require
the displayed head. Concurrent metadata edits still require review.
Body validation uses the editor's default link schemes and accepts relative
URLs, fragments and long links anywhere in the document. It rejects dangerous
schemes and control characters. Both editors normalize pasted HTML before it
enters the body. Offline validation compares edits to the same legacy item-ID
projection it uses for the merge. A document without a content field is an
empty document. The body limit still applies across all
links, text and structure. Duplicate block IDs can persist at their historical
positions but cannot support a stale merge. Pointer cleanup strips extra
attributes and reduces invalid pointers to unavailable placeholders. Body
schema 2 admits the Notes rich nodes. A schema 1 editor may read Notes but
cannot replace a body containing content it would omit. The display mode is
synced as metadata and has no body or history effect.

The existing writer maintains IDs, reference sanitization, plain text,
revision history and retrieval. The transaction also stores the operation
digest and optional attachment bytes. New receipts append a digest of the
resulting base after the file is visible in the same transaction. Replay
always reauthorizes and returns the current head. Only a matching digest
proves that the head is unchanged. Old receipts remain replayable without
that proof. Upload IDs double as file IDs.
Attachments are opaque, on demand, up to 6 MiB per request before base64.
Purging the Note cascades to its binary state, receipts and files. A digest of an offline creation ID survives until Space removal to prevent delayed retries from resurrecting purged Notes.

## Browser integration

The existing Notes workbench offers **Offline notes** in its header. Trust is
off by default and applies to the account and its canonical personal Space.
The same Notes workbench opens on a matching Notes URL after cold start.
Authentication still gates the other signed-in routes. The browser does not
cache authentication or application data responses. The trusted Notes account
pointer survives session expiry and is removed on account changes and explicit
sign-out. Sign in to that same account to resume uploads. Sign-out and account
changes check the durable queue and ask before leaving unconfirmed changes
behind. Network changes keep the signed-in Shell and its other routes mounted.

The service worker serves the offline bundle from a dedicated static cache.
Each worker carries the manifest for its own build. It pins the workbench, editor dependencies, worker bundles,
both signed-in dictionaries and SQLite WASM by SHA-256. Each worker checks
its own build's manifest and all required resources before finishing
installation on a trusted device. A failed installation leaves the old
worker and its offline shell available. These downloads carry this origin's
cookies, because a sign-in proxy in front of Rainver can protect `/assets/` too.
They refuse redirects, and only a file that matches its SHA-256 is stored, so a
302 or 403 from an expired proxy session leaves the pending flag set. Retry after
signing in to the proxy again finishes the download. A device that failed because
an older build left the cookies out recovers by installing the update. The route
for other hashed assets never stores or serves a redirected answer, which would be
the proxy's sign-in page. First-time trust records static
verification as pending until the page's build, the active worker and any
waiting worker have verified resources. Failure, closing the page or losing
network preserves the pending flag. An online reopen or Retry checks the
workers again even when the page's own resources are already cached. The offline route checks the build's
verified manifest and resource presence alongside the completed initial
inventory and body pass. This static check can run with an expired session. The SQLite
store requires a secure browser context with service workers, Web Locks and
OPFS, and has no fallback to volatile data. The cache and database belong to
this browser profile. A passphrase and inactivity timeout gate the app UI.
Signing out ends the current unlock.
The browser store is unencrypted. Removing trust fences the store generation,
clears its rows with SQLite secure deletion (including file copies and drafts),
and drops the dedicated static cache when no other trusted scope needs it.
Browser eviction or clearing site data removes access to the local copy.

The workbench projects personal results, folder placements, tags and the
graph from eligible local rows. Stored snapshots admit live pointers only.
Pinned versions require a separately authorized historical read and are
unavailable in the local editor. Team and incoming shared notes continue
through the existing online reader. The online editor remains available
once a local Note's queue settles. Project management, permission and sharing
controls continue to require the online surface.

One SQLite database holds scoped rows. Each Note row includes its baseline,
queued drafts, immutable attempted requests, downloads and conflicts. Use
the local revision returned by the same `get` that supplied the editor body
for compare-and-swap writes. Keep that revision with the loaded draft until
it is saved or the editor loads a new snapshot. Await
`enqueue` before acknowledging persistence. After a CAS race, retry only if the projected body, lifecycle and review
state still match the editor and its binary baseline is unchanged or a
receipt acknowledges an exact body operation in that editor's loaded row.
This includes the first upload, which assigns the initial server scope.
An unproven transition retains the input as a separate durable draft. Each
input reaches the recovery journal, and when input outruns storage, the
editor promotes the newest waiting body into the sync queue. Title and body
input reach the account's recovery store before an application lock or route
change can unmount the editor. Body and title have independent journal keys.
Continuous body input shares a key until review succeeds or the editor loads
a new body. Each submitted title edit keeps its own key while the next title
edit can start. A save clears only the recovery revision that it queued.
Review waits for this editor's pending saves before reading the snapshot.
Closing review or declining confirmation keeps the current journal intact.
A completed review reloads the local projection and leaves unrelated drafts
available under their original keys. Recovery review shows the original editor
snapshot, the current local projection (including queued edits), the
recovered draft, and the last-known server version. Direct adoption and
manual editing of a recovery require confirmation when they replace the
displayed local body or title. The SQLite worker compares both displayed
revisions before queuing the replacement and removing the selected recovery
in one transaction. Other recoveries remain available. Cloud conflict
review shows the original, the head operation and the current cloud
snapshot. This includes lifecycle and favorite changes, folder targets, and
attachment filenames. Missing versions are marked unavailable. On quota or OPFS failure keep unsaved input
and report the failure kind (see [Failure messages](#failure-messages)). No memory-only fallback exists. A worker holds a
Web Lock while SQLite owns the OPFS handles and pauses the pool on release.
A separate lock serializes network sync per scope. Each successful Note
checkpoints independently. Offline, auth and transport failures retain
pending work and replay the original operation. A definitive validation
rejection pauses the queue for review. A corrected edit gets a new operation
with the same base checks. Pending drafts can cite a recoverable abandoned
upload under the [same attachment rules](files.md#note-attachments) as an
online save. Missing Notes drop clean data and quarantine pending changes.

`sync()` and the optional result handler report `pending` Note IDs,
`incompleteBodies` for inventory entries without a verified current body, and
`readFailures` with the Note ID and failure kind. `ready` requires all three
lists to be empty. A list, session or storage failure rejects the pass.
A missing or unsupported body prevents readiness. The old empty-object
representation is materialized as editor paragraphs in the offline read and
Yjs state. A legacy empty Yjs baseline is replaced and its generation changes.
The Note head and revision history are left intact during this read.
Successful earlier checkpoints remain in the store. When an enqueue installs
a 300 ms timer during a poll, the poll leaves that timer in place.

### Failure messages

The worker posts one of three kinds with Rainver's own wording. Raw SQLite,
WebAssembly and OPFS errors stay on the device's console. The UI maps the kind
to `knowledge_ui.offline.*` in both languages.

- `quota`: the browser reported exhausted space. SQLite's VFS reduces that to
  `SQLITE_IOERR`, so the worker reads it from the file handle: a
  `QuotaExceededError`, a short write, or Chromium's no-space code. The service
  worker reports a full cache the same way, with the same function
  (`isQuotaError` in `storageFailure.ts`, which the build writes into it). Never
  infer it from message text.
- `startup`: the worker script, WebAssembly (including a refused CSP), OPFS file
  pool or service worker could not start.
- `failed`: anything else, including a download or a local revision race.

A failure is shown only for the trusted device it happened on, or for the account
that could not trust one. Switching account, signing out or removing trust drops
it, and one that arrives later is ignored.

In the editor and the review dialogs, only a revision or access change may say
that the note changed. `quota` and `startup` name the device as the reason. If such
a failure kept nothing on disk, the editor's Retry saves the input directly. If
the recovery draft was kept, it goes through review like any other draft.

Retry in the dialog first saves a marker row (`@check`) in the open store, then
resumes sync if this session started one. Offline or signed out the marker is the
only proof, so a full device stays reported. Mounted editors keep input that never
reached the disk. Retry builds a new store only if the previous one never opened
or belongs to an ended session. Offline, an unfinished download says that it waits
for the connection.

SQLite loads once per worker. After `startup` the store replaces the worker, so
the next command gets another one, and events from a replaced worker are ignored.
Space can run out while the file pool is being created. The same worker then
installs it again on the next command and tops the pool up on every start, because
a smaller one cannot hold the database and its journal.

The worker compiles WebAssembly under its own response's CSP. See
[security boundaries](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md) for the
single permitted response and for why its address follows the policy. A device
that failed under an older policy recovers by installing the update. The trusted
device, its rows and drafts stay in place.

After a rollback the older server also answers for the newer worker, from the
retained assets and with its own policy. Returning to the same image leaves the
address unchanged. `sqliteWorkerBlocked` (`workerPolicy.ts`) therefore reads the
policy on every copy of that script:

- A blocked copy does not count as ready, and preparation fetches it again.
- The service worker's asset route skips a blocked copy in either cache, fetches
  the script past the HTTP cache and never stores a blocked answer.
- Before opening the store, the page replaces a blocked copy in the HTTP cache.
  This covers a first visit, which no service worker controls yet.

Responses are passed on with the headers they came with, and nothing else in the
caches is removed. While the older server is still answering, the person sees
`startup`.

## Queue recovery

- A push freezes its operation and wire payload before transmission. Network
  errors, authentication failure and session switches leave them intact.
  A sync pass limits work to the pending count at each Note and skips stale
  compare-and-swap writes. Reload after a local revision race.
- After a transport error, timeout, rate limit or transient HTTP failure, the
  engine probes the inventory. A successful probe lets it defer the failed
  push and continue with the other Notes. Deferred heads keep their original
  operation and payload and carry a persistent backoff starting at 30 seconds,
  doubling up to eight minutes. An unsuccessful probe aborts the pass. Upload
  and download timeouts allow one extra second per 64 KiB of encoded data,
  up to 173 seconds for 6 MiB.
- Use `retryTransient(id, revision)` to clear the delay and resend the frozen
  request. Before discarding an unconfirmed head, explain that the server may
  already have applied it. Confirm removal of this Note's local copy,
  queue, downloaded files and all recovery drafts. A later inventory read
  can download any accepted server copy. If the row is gone after review,
  the open tab retires the old editor even while the directory still shows
  the Note. A storage read failure shows a retry. The editor remounts from a
  SQLite-verified snapshot when the downloaded row reaches the directory.
- Continue to enqueue body drafts during conflict or rejection. Resolve a
  conflict with `resolve(id, revision, replacement)`. Pass null to abandon
  only the head. A replacement or abandonment requires separate review of
  each dependent intent, including an intervening rename. No later whole
  draft silently inherits the reviewed base. An unchanged replay can proceed
  automatically, including carrying newly assigned IDs into same-shape drafts.
- A single push refused with a Note-scoped 403 or 404, or with 409, 413 or 422
  after excluding session failures, records the status in
  `rejection` and stops automatic retries for that Note. Use
  `retry(id, revision, correctedIntent)` to issue a new operation. Null drops
  a refused non-create head. For a refused local creation, including an ID
  reserved by a purged Note, `saveAs(id, revision, title)` queues the latest
  local body as a new private Note without a Project. It returns the new ID.
  Attachments and other queued actions stay with the original. Discarding a
  blocked local copy compares the Note revision and the complete set of
  recovery keys and revisions shown at confirmation. SQLite removes the
  Note and its recoveries atomically. A new or changed recovery requires
  reopening review. A downloaded replacement has a new editor access fence.
- Missing inventory entries are handled under the SQLite lock before pushing.
  A denied push on an existing Note hides its content until a separate detail
  read succeeds, because an invalid folder can yield the same HTTP status.
  An unavailable row exposes no body, drafts or downloads. A denied detail
  read or missing inventory entry atomically clears the snapshot, recovery
  drafts, queue and attachment bytes. Offline Notes shows content-free counts
  and a confirmation to discard the removal record. A grant that returns
  downloads a fresh head and fences editors from the old admission. Device
  trust removal clears the entire scope. Offline devices learn about
  revocation upon reconnect. The active device store remains plaintext.
- Folder operations keep their own persistent refusals and temporary backoff.
  A blocked folder or ancestor holds dependent folder changes and Note
  placements. Other folders and Notes can progress. The Offline Notes dialog
  lets the person inspect the last server folder, correct a refused change,
  retry a temporary failure with the same operation, or confirm discard.
  Updating or deleting an existing folder requires the displayed server
  timestamp. A same-folder continuation can advance only from its predecessor's
  exact receipt. Review dependent changes after a correction against a new
  server version, and review older queue entries that lack a baseline.
  A confirmed deletion can clear matching organizer place/remove operations
  that this store observed unsent when it queued the deletion, if inventory
  still shows the folder absent. The folder checkpoint and removal of those
  exact operations are atomic. Attempted or reviewed operations are retained.
  If an attempted placement's folder is absent, the workbench pauses replay.
  Retry checks the frozen request with its original operation key.
  Older deletions without captured operations keep their placements for
  review. An unattempted child continuation may advance from the exact old
  timestamp in the delete receipt to the timestamp assigned by reparenting.
  A different child timestamp, including a concurrent edit, still conflicts.

## Merge suggestions

A person can turn on a suggestion for one reviewed conflict in the online
editor and select a provider they own. The request names one overlapping
plain-text block and the two displayed baselines. The server checks the
account, current live Note access, exact head, historical sync state, Source
lineage, the selected provider and its actual send destination. Source-governed
Notes require manual merge. The provider receives only the three text values
for the paragraph. Reference targets and attachments are excluded. Provider
fallback is off. Accepted finish reasons are `stop`, `end_turn`,
`stop_sequence` and `completed`. Truncated, missing and other reasons are
refused. The suggested paragraph goes into the review editor only if
the person selects it. Applying a reviewed body is a separate exact-version
write through the normal conflict path.


## Reuse / Dependency Check

- Reuse personal Space locks, Note admission, organizer, writer and revision service.
- The workspace had no installed CRDT or browser SQLite runtime.
- Yjs supplies binary snapshots and updates. Official SQLite WASM provides OPFS transactions.
- Both libraries run as pinned dependencies. SQLite loads only in the worker.
- Domain conflict and source rules remain in Knowledge. No general replication or offline control-plane writes are enabled.


Phase two reuse extends the existing Notes workbench, Tiptap, graph renderer,
account transport, collection operation receipts, browser service worker,
SQLite/Yjs engine, and bounded provider invocation. The existing Workbox
and Web Crypto APIs cover static caching and local unlock verification.
The queue and conflict UI are Note-specific. Recovery and folder
checkpoints reuse the scoped SQLite store and its locks. Child reparenting
evidence travels through the existing collection receipt.

The workbench intersects source folder membership with personal placement
when both filters are present. It uses native personal placement order when
an organizer overlay has no position. Explicit removal masks native
personal placement. Lists and graphs share that projection. Recent covers 30 days, with durable local edit times
for queued drafts. Trash snapshots carry the server's restore status so an
archived Note returns to Archive even after a later offline restart.

## Note types and metadata offline

Types, property values and manual tags require an online Note write. The
device editor shows the last downloaded metadata read-only. Related Note
targets and per-Agent grants are excluded from the device snapshot. Body tags and to-do edits use
the ordinary offline body queue. When a revision lands, the server
updates the body tag and to-do indexes from the resulting merged document.
Metadata updates do not advance the body version. Template application and
to-do writeback use the ordinary body version writer.
