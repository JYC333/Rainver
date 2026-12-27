# Files

The `files` module (`server/src/modules/files/`) keeps original files once, with
versions, and serves their bytes ([ADR 0041](../decisions/0041-shared-file-authority.md),
B71). This guide describes what exists. What later packages add is in the
[file storage design](../plans/file-storage-design.md).

**Present state.** Saved PDFs of Source items and Project documents are files: older
ones were joined in place, and links, collections, uploads and copies store new ones
here. Both use-sites (`sources/originalFiles.ts` with `sources/itemFileUses.ts`, and
`artifacts/documentFiles.ts`) show and place files. Pages: [adding material](library.md#adding-material) to
Reading or a Project, the upload of a Project document and reading it meanwhile, the person's own
[storage](#a-persons-storage) (`/settings/storage`) and the admin's panels in Instance Settings.
`file.get` and the removal from one place only (`{ use }`) have no page yet.

## Model

| Table | One row is |
| --- | --- |
| `files` | A file held by one person or one Project, in one Space |
| `file_versions` | An immutable version: its content, file name, origin and the person it is charged to |
| `file_blobs` | A content: SHA-256, size and type, unique per Space once verified |
| `file_blob_locations` | A place where a content's bytes are; `available`, `missing`, `damaged` or `deleting` |
| `file_uses` | The object that shows a file (`source_item`, `project_document`, or a Note attachment) from `first_ordinal` on |
| `file_ingests` | An upload or a download under way, with its bucket, reservation, progress and writer lease |
| `file_derivatives` | A derived picture of a version. No writer yet |
| `file_storage_accounts` | A person's own quota across Spaces, and the row admission locks |

No row has a visibility, access level or grant. Keys in storage are random and are
written to a row before the object exists. Foreign keys do not cascade.
`artifacts.file_version_id` names the version an Artifact shows, and alone decides what is
opened. Such an Artifact has no `storage_path` (`ck_artifacts_file_or_path`).

## Adding a use-site

The module of the object that shows the file implements `FileUseSite`
(`useSites.ts`) with its existing gates and registers it once, from its init path:
`fileUseSites.register(owner, site)`.

- `authorizeRead` returns a grant only when this person may read this exact version
  in full now, else null. It must honour `includeOversight: false`.
- `describe` gives the same grant and a title for many versions at many objects, for lists. It must ask in
  batches: planning the gate of one captured original takes about 0.1 s.
- `uncoveredReaders` names the current readers of a Project who cannot read a version in
  full at this object, each as that person alone. Its answer stays inside `files`.
- `sharedForGood` names those of many versions that everybody who reads a Project now or joins it later reads in full at
  the object. Every row on the way passes `contentAccess/sharedForGood.ts`, the one place that decides this: `space_shared`
  with the level `full`, of no other Project and in no folder of another, from no connection, and for an Artifact no
  further gate (`artifactsWithFurtherGate`). Of the original of an item only its being one is no such gate, because the
  item and its capture are asked as well. An item that names its own original as what it is a copy of is not shared for
  good, because such an item opens the original for nobody: who reads it now does so by another place, which somebody who
  joins later does not have.
- `newVersionReaders` names everybody in the Space who will read a further version at some of its objects, asked in one
  statement. It is the object's access as it is now, not that of the newest version. Its answer stays inside `files` too.
- `readLockRefs` names the rows its gates consult; every write locks them first.
- `writes` holds what changes objects. `manageable` names those of many objects that the
  person may manage, also when they were removed, and takes no lock. `isOwn` says whether the object is
  the person's own, which managing it as a Project owner is not, and `isFetched` whether the
  server may fetch further originals for it. `attach` creates the object for
  a target, `versionAdded` moves an existing one on, `detach` follows a removal and
  `restore` a return. A site that only shows
  files leaves `writes` out: 422 `file_target_unavailable`.
- A site's own SQL asks `versionShownSql` (`files/shownSql.ts`) whether an object shows a
  version now. It is a leaf without imports.
- `ingestSettled` hears how a download that the site began ended, inside the transaction
  that ends it. It may only enqueue work.

A byte route calls `authorizeFileUse(db, reader, use, versionId?)`, answers 404 for
null, and passes the result to `serveFile`. Register `GET` and `HEAD` on one route:
a `HEAD` that Fastify derives reads the whole body to throw it away. `AuthorizedFileUse`
has no exported constructor, and `serveFile` throws for anything else. It sets the safe
headers before it opens anything, so its refusals carry them too.

Import the facade `files/index.js`. Only code below the access predicates imports the
leaf `files/contentTypes.js` directly: `sources/pdfOriginals.ts` is loaded by
`access/contentAccessSql.ts`, and the facade there closes an import cycle.

## Note attachments

An image or attachment in a Note uses the shared file store, quota, content
verification and byte serving. The Note upload admits at most 6 MiB and uses
the editor's upload key to replay the same file after a lost reply. Only active
Note writers may upload. A file use is immutable and associated with the
originating Note. A reader needs current full access to that Note and the
file must appear in a retained revision. The uploader may also open a new
file once it is stored, before autosave places its reference. Only verified
raster image types can be displayed inline. Other files are downloads.
Reading attachment bytes from another person’s Note is audited through the
Note, at most once per viewer and Note in ten minutes.

Deleting an attachment block preserves the bytes for earlier revisions. A
trash purge of the Note recycles the file when it has no other active use.
`files/noteUses.ts` supplies the lifecycle operation after the Note roots have
been locked, without importing the file routing facade into the Note writer.
Copying the reference to another Note or an HTML export still opens it through
the originating Note's gate.

A Note attachment has a Space-scoped foreign key to its owning Note. The first
committed revision that references it records that fact on the use row. A reader
needs the owning Note's current full access, and readers other than the
uploader need a committed reference. Conditional byte reads recheck authority
before returning `304`. Uploads left out of every revision enter the recycle
bin after 30 days. The regular 30-day recycle window still applies before
purge releases quota. When the uploader commits a reference in the original
Note and Space, the revision transaction can restore both the abandoned use
and the unpurged file. Explicit removals are ineligible. A new reference to a missing
or purged attachment rejects the save with an instruction to remove or upload it again.
Attachments an earlier revision already cites are not rechecked, so losing one
later never blocks other edits to the Note.
Note writes use the file-use facade in `files/noteUses.ts`; the full file module also exports
it for callers that can depend on the module without creating a cycle.

### Reuse / Dependency Check

Tiptap 3.26 supplies editable lists and tasks, table operations, image nodes,
file paste and drop, details, and the KaTeX integration. The existing editor
menus, block navigation, Yjs synchronization, task commands, Source fetch
guard and file store remain the authority for their respective paths. Notes
own the display setting, item addresses and the attachment access gate.
Emoji are inserted as Unicode through a small picker.

## Originals from before files

Every PDF that a raw snapshot of a Source item named, and every `project_document`, was
registered where it lay: one content and one location in bucket `artifacts` for each path. The
original-join steps in `0026_project_work_docs_reading_and_execution.sql` did
this, the second for what the builds between them saved. It then took the path from every
Artifact that shows a version. Nothing saves an original without a version since.

They left out a path used from two Spaces, an Artifact that captures of two items name, a
path that was being deleted, and one that is empty, absolute or has `..`. Those are still read
whole through `storage_path` under their existing gate, when it leads to a PDF below the storage
root and over no link there; nothing else is. The export of such a capture asks its item's gate
too.

`prepareOlderOriginals` (`contentVerification.ts`) runs at every start: it gives the bucket of
these originals its [marker](#storage) and asks for the job `file_content_verify` where content
is left that nothing has read yet. The job, one per Space, hashes each such content outside a
transaction. It records size, hash and type, or marks the location `missing` or
`damaged` (another hash than recorded, or no PDF where one was saved). Content that is already
known in the Space is merged: the versions and the location move to it, and the copy it brings
is [surplus](#commit) when a good one is there and no Artifact finds it by its path. Until
then an original opens with the type its first bytes show and counts 0 toward quota.

## Writing an original from the server

`originals.ts` is what `sources` and `artifacts` use when the server holds the bytes:

1. `storeOriginal` admits the size to the payer's quota and the disk, writes the object
   and hashes it, outside any transaction. A body whose hash is known already is stored
   too, and becomes surplus when it is placed.
2. In the transaction of the writer's own rows, `lockForWrite` takes the locks (its plan may
   have no person), and `placeOriginals` makes the original the first or next version. One
   call places all originals of a transaction. `keepSame` keeps a newest version that
   already is this content. A file with several uses is refused: nobody decides at a fetch who
   else may read what arrives ([Projects and other places](#projects-and-other-places)).
3. `addOriginalUse` shows a new file at its object. `keepVersion` repairs a version whose
   bytes were lost. `discardOriginal` gives back what was not placed: the reservation at once,
   the bytes with [the expiry task](#lifecycle).

A process that dies between the two steps leaves an ingest nobody gives back: its size stays
reserved for up to 72 hours, until `file_ingest_expiry` ends it and removes its object.

## Large links

A PDF above the Space's download limit that a person asked for is received by the job
`file_link_download` (`linkDownload.ts`). `sources/linkDownload.ts` parks the extraction
job, calls `beginLink`, and supplies the guarded fetch; `ingestSettled` starts the extraction
job again, which places the file or fails with the code.

- Two worker lanes of its own, one download per person. It holds no transaction, database
  connection or advisory lock while bytes arrive, only its job claim and a lease on the row.
- `Content-Length` reserves the size first; without it, or beyond it, 16 MiB at a time.
  `received_bytes` never passes the reservation. A body with a `Content-Encoding` is refused
  as `link_not_pdf`: its size is not the file's.
- It ends for good after 2 hours, or below 8 MiB in five minutes. After 60 seconds
  of silence the job tries again from byte 0, three times in all.
- A file that arrived is kept through a passing fault of the database or the storage and through
  a conflict: the extraction job waits, from a minute doubling up to an hour, and places it at a
  later pass, until the ingest expires. While it waits the scheduler passes it over, so it holds
  up no newer job. A refusal by the item (deleted, retention) and a fault that will not pass give
  the file back and fail the job.
- It stops within seconds when the worker stops (the attempt is returned) or loses its claim
  (it writes nothing more).

Codes: `storage_quota_exceeded`, `file_too_many_uploads`, `instance_storage_full`,
`link_not_pdf`, `link_version_changed`, `link_too_slow`, `link_refused`,
`link_unavailable`, `link_download_ended`. `link_refused` also answers for an address that the outbound
boundary does not let the server ask, a name that leads nowhere or could not be looked up this time, and redirects without
end. All of these end the link at the first attempt, alike, so that neither state nor time tells which names this
instance's network knows. The link itself stays saved and the person can retry it.

## Upload

1. `file.upload.begin` `{ file_name, byte_size, target }` checks the place, admits the
   size (at least one byte) and returns `upload_id`, `upload_path`, `chunk_bytes` (8 MiB) and `expires_at`.
2. The client sends the bytes with tus 1.0.0 core: `HEAD` and `PATCH` on `upload_path`.
3. After the last byte the job `file_ingest_verify` hashes the object and detects its
   type. `GET` on `upload_path` gives the state:
   `receiving`, `verifying`, `received`, `committed`, `cancelled`, `failed` or `expired`.
4. `file.upload.commit` `{ upload_id, target, title?, resolution }` gives it a place.
   `file.upload.cancel` ends it instead.

| Answer | Meaning |
| --- | --- |
| 400 `file_upload_offset_required` | `Upload-Offset` is missing or no number |
| 404 `file_upload_not_found` | Unknown, ended, or another person's or Space's upload |
| 409 `file_upload_offset` | The offset is not what the server holds; `HEAD` gives it |
| 412 `tus_version` | `Tus-Resumable: 1.0.0` is missing |
| 413 `file_upload_too_large` | Over 16 MiB in one request or over the admitted size. Nothing of it counts |
| 415 | Not `application/offset+octet-stream` |
| 423 `file_upload_busy` | Another request is writing |
| 503 `file_store_unavailable` | The storage is not mounted |
| 507 `instance_storage_full` | The server's disk is full. What was synced counts |

A refused `PATCH` whose body was not read to its end closes the connection; one without a
body does not.

A cut or silent connection (30 s without a byte) keeps what was synced. One request
writes at a time: a lock in this process until the file handle is closed, and a
60-second lease on the row, confirmed at most 10 s before a write. An upload ends
72 hours after its last acknowledged byte, also while a request is writing. Ended uploads keep their
row; [the expiry task](#lifecycle) removes the object.

Verification waits while the storage is not mounted: the job tries again every minute and the
upload stays `verifying`. The instance admin gets [an alert](#lifecycle).

`GET .../content` gives the uploader the bytes that have arrived. A range that is not
there yet is 409 `file_bytes_not_received`.

## Commit

Commit takes the locks of [Shared files](../architecture/DATABASE_AND_TRANSACTIONS.md#shared-files),
decides the place again and touches no file. Resolutions:

- `new_file` makes a file held by the person (`project_id: null`) or the Project.
- `new_version` adds a version to the file of the named use. It appears at every use of
  that file, so the person needs the manage right on each: 409 `file_version_not_allowed`
  names the uses they can read.
- `use_existing` keeps the file that is there when its newest version has the same
  content, else 409 `file_content_differs`. The rules of [adding](#projects-and-other-places)
  decide the place, also when the named use is of the target's kind: it is kept when it serves
  that target, and is preferred over others that do.

Other refusals: 409 `file_upload_not_ready` with the state, 409 `file_target_mismatch` when the
named file belongs to another holder, 422 `file_type_not_allowed` for anything but a PDF in Reading
(for a new version only after the right to add one). A refused upload stays `received` and can take
another place.

The uploaded object becomes the content's `available` location. When a good copy
already exists it becomes `deleting` instead, with `delete_after` 24 hours later; nothing may
delete such a surplus copy earlier. A `missing` or `damaged` copy is not a good one, so
uploading the same bytes repairs every version of that content. A replay of the same key
returns the same receipt while the person can still open the file.

## Projects and other places

| Operation | What it does |
| --- | --- |
| `file.upload.matches` | For up to 100 own uploads or imports: files at the target that have the same content or name and that the person can open. `uses` names every place that shows such a file and that they can open; `can_version` says whether they may give it a new version |
| `file.import` | Fetches the PDF at an address, or takes the stored file of an Artifact ([Imports](#imports)) |
| `file.list`, `file.get` | The files of one holder, or one file with its versions, places and their addresses |
| `file.add` | Shows a file at another place of the same Space |
| `file.copy_to_space` | Copies a file from the person's Personal Space into a Project of another Space |
| `file.use.remove` | Takes a file away from one place (`{ use }`), or from every place the person manages (`{ file_id }`). `kept` names those that still show it |
| `file.restore` | Brings a file back from the recycle bin |
| `file.purge` | Destroys one file of the recycle bin (`{ file_id }`), or all of it in this Space (`{ all: true }`) |

`file.import`, `file.list`, `file.get` and `file.add` are also [Agent actions](#agents); the others are for a person.

**One file or two** (`placeAt`). A later version appears at every use of a file, and any use keeps
it out of the recycle bin. So two places share a file only when all of these hold; otherwise the
new place gets a file of its own that names the same content:

- both are in the same Project,
- every use of the file is the adding person's own, not only theirs to manage,
- the server fetches no originals for any of them: an item with an address or a connection
  never shares its file, also not with another place of its owner,
- no version of the file was imported from an address. `origin.url` tells that address to whoever
  reads the file, and it may be private; a copy does not name it.

Neither of two files affects the other: a new version, a narrowed access, a removal and the
recycle bin concern one of them. No byte is copied, and a file of its own is charged to who adds
it. `use_existing` at another kind of place follows the same rule.

Adding where a place serves already gives that one back: for a shared target one that is shared
for good (`sharedForGood`, above), for a private target the person's own. A private place, a
summary or a delivered item in a Project that nobody else reads yet does not serve a
shared target: people who join later could not open it.
A person's own places can have different readers. A version they upload to one appears at the
others too, by their own act.

**Who may add.** The person needs a full read of the newest version as themselves alone and write
access to the Project. Only Project Reading with `space_shared` shows a file to others. It is
allowed when every current reader of the Project can already read that version in full through one
of its uses, or when the person manages one of them; else 403 `file_share_not_yours`. A Project's
file goes into one's own Reading only by who manages it; for a copy made inside Projects that is
asked of each file it came from as well, so a private copy is no way out; the write locks what
the gates of those places consult, and one that no place shows any more is nobody's to manage. Every other target is
private to the person, who then owns that object and may share it with the object's own access
settings.

**Who manages.** A personal item: its owner. In a Project: who added the object, while they
read the Project, or a Project owner who can read it.

**Versions.** A new version appears at each use, from that use's `first_ordinal` on, whatever
wrote it. An item gets a new raw capture and moves on; text of an older version stays that
version's. `/library/items/<item>?pdf=<snapshot>` and `/artifacts/<artifact>?version=<version>`
open exactly one version.

**Removing.** With its last use a file goes to the recycle bin for 30 days and still counts
toward the quota. An item without a connection is deleted with it and comes back with its
annotations; one from a connection stays as a link, and a later fetch makes a new file. A
Project document without an active use is readable to nobody (`contentScopeSql`). Restoring
needs the manage right on every place of the last removal and brings back all or none: 409
`file_restore_conflict` when the same address was saved again or the item has a newer file.
Someone who manages none of the places gets 404, only some of them 403 `file_not_yours`.
A person deletes a file on the [storage page](#a-persons-storage), and in the reading lists what they
[added there](library.md#deleting-what-a-person-added).

**Content from before files** that nothing has read yet is hashed before it is added or copied, in
the command's `prepare` step outside its transaction. 409 `file_missing` when its bytes are gone,
503 `file_content_unverified` when they could not be read now, `file_store_unavailable` when the
storage is not mounted.

**A copy into another Space** (`copies.ts`) is `POST /api/v1/me/files/{file_id}/copies`. It reserves
the size on the disk, and in the quota unless the person pays for this content already, and queues
the job `file_space_copy`, which writes the bytes again as an ingest there and gives it its place as
that person. Both rights, the read in the Personal Space without oversight and write access to the
Project, are asked again under locks when it is placed. `state_path` gives the state like an
upload's, in the target Space. It uses the lanes and limits of large links.

**Lists** look at 1,000 files at most for one page, so a page can hold fewer than 50 entries
and still have a `next_cursor`. It is sealed (`files/listCursor.ts`): the page may have ended at a file that
the reader cannot open, so the cursor tells neither the file nor its time, and it is taken back only for the same Space,
person and scope (else 422 `file_list_cursor`). A file with no readable use is left out and not counted, and
`version_count` counts the versions this person can open. `file.upload.matches` looks at 30
files at most for one upload, those with the same content first, and shows 10.

For other modules, `readVersion` gives a version with every use through which the reader can
open it, and `readableVersions` the versions of a file with an address for each. Both take an
explicit `includeOversight` and open no bytes.

**A module that keeps rows of its own for a version** (`attachments.ts`), as the Reader does:

- `lockVersionForUse(tx, actor, versionId, lockAccess)` before it writes. It holds the version, every
  active use and what their gates consult, all shared, and answers as `readVersion` for the person
  alone: writes beside it go on, while a removal, a further version, a purge or a changed permission
  waits. Changed places are a 409 `operation_conflict`. The composition hands in the access lock, as
  for a write of files. The module locks its own rows afterwards, and calls it once in a transaction.
- `documentKeys` gives the file of a version, or the one an item shows now or showed last, with every Source item it
  has or had; `versionsShown` the versions that up to 500 items show now, across Spaces. `documentFileSql` and
  `newestVersionSql` are the file of a document and the newest version of a file within a query of the caller's. None
  checks access: the caller asks a gate and shows nobody these ids before. Only `reader` calls them
  (`boundaries.test.ts`).
- `registerVersionDependent` to have its rows deleted with a purge.

## Imports

`file.import` `{ from: { url } | { artifact_id }, target, title? }` (`imports.ts`) records an
ingest and queues the job `file_import`, which shares the lanes, the engine and the limits of
[large links](#large-links), also for a small file. `state_path` gives the state like an upload's; `byte_size` is null
until an address has said how large its file is. `file.upload.cancel` ends an import too.

The job places the file as that person (`serverPlacement.ts`, shared with copies into another Space), unless
`file.upload.matches` finds the same content or name at the target. Then the file stays `received`, and the person
decides with `file.upload.commit`. A place that is refused ends the import as `failed` with the refusal's code; a
fault that does not pass ends it as `import_failed`.

- *An address* is fetched through the outbound guard, and only a PDF is taken: anything else ends as `link_not_pdf`.
  Its size is reserved as it becomes known, once its first bytes are those of a PDF: a web page says that it is one also to a
  person whose storage is full. The file's origin keeps the address; the item it becomes has none, so
  no later fetch replaces it.
- *An Artifact* gives a copy of its stored file, reserved at once. `artifacts/fileImport.ts` decides, and the
  composition root passes it in, because `artifacts` uses `files`. The person reads the Artifact in full as
  themselves alone. The rule of adding applies to every way the bytes can go, so it looks at who will read them, not
  at the target alone: for a private place in a Project the person's own read is enough. Where others will read them,
  each of these must read the Artifact in full already, or the person must manage it (its owner, or an owner of its
  Project): every reader of the Project for a shared place, and for `new_version` everybody who will read that
  version at any place of the file, whatever the target says: the sites name them (`newVersionReaders`), because an item gives a
  new capture its own access, which can be wider than that of the version before. `use_existing` shows nobody new content, and a further place it makes
  follows the target. The person's own Reading needs the manage right. All of it is asked again when the file is
  placed, also by `file.upload.commit`, under locks on everything that decides who reads the Artifact
  (`prepareArtifactReleaseClosure`).

  The rule stops an import from telling others by itself. It does not keep content in: whoever reads an exportable
  Artifact in full can save it and upload it as their own file, and no rule here sees that. An Artifact that must not
  leave has to be not exportable, or read at summary level.

| Answer | Meaning |
| --- | --- |
| 403 `artifact_not_exportable` | The Artifact is not offered for download |
| 403 `file_share_not_yours` | Only who manages the Artifact can add it there |
| 409 `file_missing` | Its stored file is gone |
| 422 `artifact_is_file` | It shows a file already; `file.add` takes that one, with its history |
| 422 `artifact_without_file`, `file_empty` | There are no bytes to import |
| 429 `file_too_many_uploads` | 100 unfinished uploads, imports and copies |

## Pages for the server

`readPdfPages(db, config, version, pages)` (`pageText.ts`) gives the text items, box and count of pages of a version. The
PDF is read by the child process of the covers (`pdfProcess.ts`), with its limits and without an address, secret or path. Nothing of it is
stored. The caller has asked its own gate. The Reader proves quotes with it, places the quotes of an Agent and builds the
[questions](../architecture/READER.md#questions-about-a-pdf) about a PDF.

## Agents

An Agent has five file actions: `file.list`, `file.get`, `file.import`, `file.add` and `file.share.propose`. None
removes, restores, purges, copies to another Space or changes a quota. It acts as the person who instructs it, never
with more than the Project its Agent is kept to (`agents.access_project_id`), and that person is charged. The rules of
files are in `files/agents.ts`; whose turn it is, the Space's setting and the Run's context are answered by
`agents/fileTurns.ts`, which the composition root passes in as `AgentTurns`, because `agents` uses `files`.

**Where.** Only in the person's own direct `manual` turn (`assertDirectInstructionActor`): a delegated, scheduled,
continued or system Run is not found.

| Conversation | Reaches |
| --- | --- |
| The person's own Web personal Assistant (`libraryLinkReader`) | Their own Reading in that Space: list, get, import |
| A conversation of a Project (their private one, a Room, the mainline) | Files that this Project holds: all five |
| Any other | 409 `file_conversation` |

A file of another place is not found; a target in another place is 409 `file_conversation`. To list and read, the
person needs read access to the Project; to import, add or propose, write access.

**What is named.** A conversation is shared unless the person is, and stays, its only reader
(`personAloneConversation`). In a shared one `file.list`, `file.get` and `file.add` know only files, titles and places
that are shared with the *Project* for good: its history is shown to who joins later. The recycle bin is left out.
What `file.list` and `file.get` answer passes a last gate (`AgentTurns.release`) that asks for the Space's model egress
setting again under lock and records an Agent read; in the personal Assistant the Space is also recorded as context of the session.

**What is refused.**

| Answer | Meaning |
| --- | --- |
| 409 `file_model_withheld` | The Space keeps its content from models (`sourceVerdict`). Holds for all five, also for the replay of a receipt. A write asks again as its last step and holds the setting until it commits |
| 503 `file_setting_changing` | Somebody is changing that setting at this moment. Nothing was written; the same call may be made again |
| 409 `file_restricted_context` | The Run has read sensitive or another person's restricted material; the three that write are refused, before anything is said of what the call names or of the turn's limit. Asked again with the Run held when the write is made, and never kept |
| 422 `file_address_not_given` | The address is neither in the person's current message nor that of a Source item in this place (`sources/itemAddress.ts`). An item that is not material of the Project shared for good counts only where nobody else reads the conversation |
| 422 `file_title_not_given` | The person did not write this title in their current message (`messageHasText`): whole words, outside a link, also one in full-width letters. A link reaches as far as characters go on that a link may have, in half or full width, so `https://x.test/a，Transformer` gives no title, while `https://x.test/a，标题` and `https://x.test/a，Tide pools` do, and quotes or a space always make it plain. One or two characters only in quotes. Where an end lies inside writing without spaces, no word's end is to be seen there and four characters are needed, in Thai, Lao, Khmer and Burmese eight |
| 409 `file_share_needs_confirmation` | The target is shared and the content is not shared with the Project yet, and the person may decide that. Also for the item whose address is fetched, and for an Artifact |
| 403 `file_share_not_yours` | The same, but the person does not manage it |
| 429 `file_turn_limit` | A turn makes at most five successful writes to a Project (import, add and propose together, counted from their receipts under the turn's lock). The same call again is answered from its receipt, also a refused one. The personal Assistant has no such bound |

**Shared already** means one place at which everybody who reads the Project, now or later, reads the file in full, because
nothing but the Project decides. One function answers it for `file.add`, `file.import`, `file.share.propose`, the lists and the
address of an item (`contentAccess/sharedForGood.ts`), so a further gate is added there once. An Artifact, a Project document
too, also has no Room, Source, research or release gate behind it, and is not itself the text or a capture of a Source. That nobody else reads the Project today is not enough:
whoever joins later would read what an Agent put there on its own. The refusals over the setting and the
turn's limit are not kept under the idempotency key. What a person adds themselves is judged by today's readers (above).
In a shared conversation an Artifact that is not shared already is not found, whatever its state.

An import is that of a person, with their limit of open ingests. The job asks for the Artifact with the Agent's rule
again, which the ingest keeps (`intent_json.agent`). What matches content or a name that is there waits as `received` for the person in the app.

**Sharing.** `file.share.propose` `{ file_id, project_id }` (`files/shareProposals.ts`) drafts a `file_share` Proposal.
It asks in this order, and stores nothing when one fails:

1. Nobody else reads the conversation, else 409 `file_share_private_conversation`, whatever the file.
2. The Project is that of the conversation and holds the file; the person reads the newest version in full without
   oversight (404), manages a place that shows it (403 `file_share_not_yours`) and may write in the Project (404).
3. The file is not shared with the Project already, else 409 `file_share_not_needed`.

The Proposal is of an [owner-only type](policy.md): private, owned by the person, seen and decided by them alone, on the card. It
lasts seven days. Its title and summary do not name the file; `ProposalOut.file_share`, which only the owner reads,
gives the card the title, file name and Project. It pins the version. Accepting takes the locks of `file.add`, asks step 2
again and adds the file to the Project's Reading as `space_shared`, as that person. When a right is lost the answer is
409 `file_share_right_lost` and the card stays, as it does when the answer is a 409 `operation_conflict`, 503 or 507 that may pass when they
accept again; when a newer version has arrived the Proposal becomes `superseded` and
nothing is shared. The decision starts no Agent turn.

## Quota and disk

Usage is the sum of distinct verified content in the versions charged to a person, across
Spaces, plus what their open uploads reserved. A copy under way of content they are already
charged for reserves disk only. Content that is not verified counts 0.
`file_storage_accounts.quota_bytes` overrides the instance default
`file_storage_default_quota_bytes` (Operations settings; initial value
from `FILE_STORAGE_DEFAULT_QUOTA_BYTES`, 1 GiB). Both apply to the next upload. Somebody over a
lowered quota keeps, reads, removes and restores everything and cannot add.

| Answer | Meaning |
| --- | --- |
| 409 `storage_quota_exceeded` | Does not fit, with quota, used and reserved bytes |
| 429 `file_too_many_uploads` | 100 unfinished uploads, imports and copies together, also those whose size is not known yet |
| 507 `instance_storage_full` | Less than 1 GiB would stay free on the disk |

### A person's storage

`file.storage.usage` `{ view: 'files' | 'recycle_bin', cursor? }` gives the totals and the files
charged to the caller in every Space, largest first (`usage.ts`). It ignores the browsed Space.
Where the person is a member, each place gets its label and address through that Space's own
site, as the person alone; otherwise `title`, `label` and `space_name` are null and nothing can
be changed there. `older_versions_bytes` and `recycle_bin_bytes` count content that nothing else
of theirs holds, so they are what clearing it would free. A row's `charged_bytes` can hold
content that another row holds as well.

The commands act in the file's own Space, so the page sends that Space with each.
`recycle_bin_space_ids` names the Spaces to empty. When it names none, as when everything in the bin
lies in Spaces the person left, the page does not offer to empty it, and the files there only say why
they cannot be changed.

`file.storage.accounts` and `file.storage.quota.set` are for the instance admin
(`isInstanceAdminIn`; 404 for others): sums, counts and the quota of each person, never a file.
`quota_bytes: null` returns a person to the default.

## Lifecycle

`fileMaintenanceTasks` (`maintenance.ts`) registers four scheduled tasks:

| Task | Every | Work |
| --- | --- | --- |
| `file_ingest_expiry` | 5 min | Ends uploads and downloads past `expires_at`, gives their reservation back, calls `ingestSettled` with `expired`, and removes the objects of all that ended |
| `file_recycle_bin_purge` | 1 h | Purges files past `purge_after`, at most 200, each in its own transaction |
| `file_object_sweep` | 1 h | Removes objects whose `delete_after` has passed and leftovers that no row names |
| `file_integrity_scrub` | 1 h | Reads contents again, at most 1 GiB, the longest unread first |

Each may be cut off anywhere: a row names its object until the object is gone, and the next
run goes on.

**Purging** (`purge.ts`) locks the file, calls the [dependents](#keeping-rows-for-a-version),
marks the file and its versions purged, clears `blob_id`, and sets covers and contents that no
live version names to `deleting`, 24 hours ahead. The quota is free at once; the disk follows
with the sweep. The rows of file, versions and uses stay as a tombstone. `{ all: true }` takes
the person's own files, 50 a call: exactly those its authorization locked and that, asked again
under the locks, are still theirs to manage. What goes to the bin meanwhile waits for the next
call. `more` says that there are others. One call looks at the 1,000 files that go first. When it
reached that bound, `more` is true even if it found none to purge: the rest may hold some, and a
file can still be purged by its id. The purge of a file fails
as a whole; the task tries that file again an hour later. An object in `artifacts` stays while
an Artifact that is [no stored file](#originals-from-before-files) finds it by its path. That is
asked at the purge and again when the object is due.

**Removing an object** (`removals.ts`) is the only place where bytes go; `boundaries.test.ts`
refuses any other. Whatever else ends an upload, a download or a copy leaves `object_key` on the
row, and the expiry task removes the object. Removals run under the
[backup lock](../architecture/DATABASE_AND_TRANSACTIONS.md#shared-files), for 30 seconds at a
time, and skip their turn while a backup runs, so the disk may follow later than the quota. Just
before each object the lock is checked again: a process whose lock file somebody removed or
replaced ends its turn. The content is locked before and after, never
while the object goes. A commit adds an object of its own and never relies on one that is
`deleting`. When a surplus copy is due and the good copy turns out to be gone, the surplus one
takes its place instead. A used content whose size is not known yet loses no copy.

**Leftovers** are objects in `files`, older than 48 hours, that no location, ingest or
derivative names. When there are more than 100, or more than a tenth of the bucket, none is removed:
that is what a database restored without its files looks like.

**The integrity check** (`scrub.ts`) reads a good copy again after 7 days and looks for a
`missing` or `damaged` one every day. An absent object, a wrong size and a wrong hash are findings;
any other error decides nothing. With more than 10 losses the run stops: it records none of them,
and leaves damaged copies and covers alone. What is good
again becomes `available`, and a damaged copy goes once a good one stands beside it, unless an
Artifact still finds it by its path.
A `ready` cover whose picture is gone becomes `pending` under a new key, at most 10 in one run;
the others follow in the next runs, with an alert.

**Alerts** go to the instance admin's Inbox, in their Personal Space, and to the log. They
name storage and counts, never a file:

| Code | Meaning |
| --- | --- |
| `file_store_unavailable` | Rows name objects in a bucket whose marker is absent. No task changes a row or removes anything there |
| `file_store_unnamed_objects` | Too many leftovers; none was removed. An admin compares database and storage |
| `file_store_unnamed_removed` | Leftovers were removed. Correct code leaves them only after a crash |
| `file_store_losses` | Copies are lost or damaged, or so many that nothing was recorded |
| `file_store_covers` | More covers are missing than one run asks for again |

`file_store_unnamed_removed` and newly found losses are events, announced each time. The others,
the stop for many losses among them, are states. While one goes on, its notice comes once and not
with every run. When it is over, the notice is archived, and the next occurrence is announced
afresh. An admin who marks the notice as reviewed is left in peace while the state goes on. One
who archives it by hand gets it back with the next run, because an archived notice counts as over.

### Keeping rows for a version

A module that attaches rows to a version registers once, from its init path:
`registerVersionDependent({ owner, purge(tx, { spaceId, fileId, versionIds }) })`. A purge calls
it once for each file, in owner order, while it holds the file and before it touches a content.
It deletes the module's own rows, takes no lock up to `file` and does no file IO. An error
leaves the file, its content and the quota as they were. Nothing is registered yet.

## Storage

`FileObjectStore` (`store/`) is the only code that knows paths. Everything new is written to bucket
`files`, `<RAINVER_HOME>/storage/files/<space>/<random>`. Bucket `artifacts` is the Artifact
storage root: originals that were saved there before stay where they lie until they are removed,
and a link download that an earlier build began there ends there.

Each bucket has a marker, `.rainver-file-store`. Without it the store answers 503. The
first upload creates the one of `files`; while rows name objects there it is never made
again. Artifact storage had none, so `artifacts` gets its marker as long as the directory
holds anything at all; an empty one that rows name is taken for storage that is not mounted.

A full-system backup asks this module what it must hold (`storedObjects` in `backup.ts`, read in the
snapshot of the dump): every `available` location and every `ready` cover. In bucket `files` it takes
nothing else, so an unfinished upload is in no backup and its address answers 404 after a restore. When a file
is missing or damaged, `requestCheck` puts it first in the next [integrity check](#lifecycle). See
[ADR 0042](../decisions/0042-incremental-file-backup.md).

No object is opened, created or removed behind a symbolic link. Node has no `openat`, so this
does not hold against someone who can swap directories in the storage root at that very moment.

## Covers

A verified PDF in use gets a picture of its first page: WebP, 320 px wide, a row of `file_derivatives`
in bucket `files`, outside everybody's quota (`covers.ts`). The transaction that adds the version asks
for it with the job `file_cover`. The job writes the row as `pending` with its key, draws in a
[process of its own](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#shared-file-bytes)
(`coverDrawing.ts` starts `pdfProcess.ts`), stores the picture and makes the row `ready`. The server takes the answer only when it is one still WebP in the
strict form of RFC 9649. A PDF without
a picture is `failed` for good: encrypted, damaged, blank, over the limits, or with a predefined Chinese character map. A machine
that cannot start the process fails the job, not the cover. One job draws up to 20
and asks for the next; the hourly task `file_covers` and the integrity check ask for every one that is
missing, so older PDFs and lost pictures need nobody. An attempt holds the version's row while it begins, so
two builds with different ways of drawing do not collide.

`serveCover` takes an `AuthorizedFileUse` like `serveFile`. A list needs three things: `has_cover`
(Artifact) or `cover_snapshot_id` (Reading item), the address from `artifactsApi.coverAddress` or
`readerApi.originalCoverAddress`, and the component `FileCover`, which loads it when it comes into view and shows an
icon without one. `COVER_SPEC` in `shownSql.ts` names the way of drawing; another number draws all of them anew. `shownCoverSql`
there is the one condition of what lists announce and the route serves.

Each attempt stores under a key of its own and publishes only if its row is still `pending` with that key. A later attempt
moves the row before it aside (`deleting`, with a negative `spec`), and the ordinary removal takes its object.

## Serving

`serveFile` answers one byte range (206), an unsatisfiable one (416), and the whole file for several
ranges, none, or an outdated `If-Range`. An empty file has no satisfiable range. The `ETag` is the
version id. `serveFile` opens the first `available` copy whose size fits; with none left it answers
422 `file_damaged` or 410 `file_missing`. A PDF header within the first 1024 bytes makes a file a
PDF even when all of it is text, as pdf.js accepts it. That is safe for markup holding such a
header: it is served as `application/pdf` with `nosniff` in a sandbox without scripts, so no browser
runs it as a page. `pdfInline`, of the two content routes, shows a PDF without `disposition=inline`
in the request; the other types that can be shown need it. What is not shown is a download, or with
`viewOnly` (an Artifact that is not exportable) a 404 (an older version of
a Project document is judged by its own type, not the newest one's); `download` always downloads,
and may name a type that the bytes do not tell (a DOCX). `beforeBytes` runs after the content was
found and before any of it leaves. The types and headers are in [Security and Access
Boundaries](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#shared-file-bytes). `serveOutside` answers in
the same way for a PDF original that could not become a file, after its owner's gate.

The gate of a use runs on every range. That costs about 50 ms, nearly all of it for planning the shared
visibility SQL ([measured](../plans/file-storage-design.md#3-how-a-byte-is-authorized)). A module that has just asked its own gate
passes the answer to its site as `proof` of `authorizeFileUse`; a site accepts only a proof that it made itself for this reader and object,
and it is never kept beyond the request.

In the web app every reader takes a `FileSource` (`apps/web/src/api/fileContent.ts`), which knows its version
by the `ETag`. `fileUploads.ts` sends a file: `tus-js-client` gets the address that `file.upload.begin` gave and never
creates one, asks what the server holds, sends the rest in parts and goes on after a broken connection. Each request
names the account and Space of that moment; the client's own resume storage is off. A file that changed on the
device or can no longer be read ends the upload at once (`file_changed`); only the network is tried again. `sendFile` ends when the file is
`received`, `uploadFile` also commits it as a new file. `tabUploads.ts` keeps the uploads of the tab with their files:
while under way, until a file that waits for its place has it (`receiveFromTab`, `saved`), after a failure until
`forget`, and after the commit only while a page holds them (`hold`). Each names its `uploadId` as soon as the
server has given one, so that a file taken back can be cancelled. `uploadFollower.ts` reads one that another
tab or device sends.

## Tests

`fileStorage` (store, types, names), `fileUploadsDb` (transport, verification, admission,
preview), `fileCommitDb` (commit, versions, locks, serving), `fileMigrationDb` (the migrations on
existing rows), `fileOlderOriginalsDb` (the later of them on known content and beside a running server, verification, merge), `fileLifecycleDb` (expiry,
purge, removal, leftovers, unmounted storage, notices, integrity), `fileCoversDb` and `coverDrawing` (covers, and the limits of their process), `fileStorageUsageDb` (a person's
storage, quotas), `backupLock`, `backupFilesDb` (backups against a real dump), `savedOriginalReadsDb` (joined originals through both sites and
their routes), `accessRuleFunctionsDb` (the read gate's rules as database functions), `fileProjectCopiesDb` (places, exposure, versions, recycle bin, lists and copies
through the real sites), `fileAgentActionsDb` (the actions of an Agent and the share card), `fileImportsDb` (addresses, Artifacts, what waits for the person, refusals), `artifactDocumentUploadDb` (the upload of a Project document),
`linkDownloadDb` (large links), `jobStopSignal` and the import and writer guard in `boundaries`.
`addMaterial.browser.ts` drives the built app against the real routes, jobs and storage: the three ways to add, a
retried and a duplicate file, a cut connection and a page loaded again.
Test sites are in `test/support/fileWorld.ts`, originals as the build before files saved them in
`test/support/savedOriginals.ts`.
