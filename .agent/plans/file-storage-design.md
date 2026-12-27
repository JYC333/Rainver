# File Storage Design

Technical design for step 1 of the
[Reading, File Storage And PDF Annotation Plan](reading-files-annotation-plan.md)
(work package 1.0). Decisions and rejected alternatives are in
[ADR 0041](../decisions/0041-shared-file-authority.md) and
[ADR 0042](../decisions/0042-incremental-file-backup.md); this document holds the
contracts the packages implement. Each package moves what it builds into the owning
guides and removes it from here.

**Built by 1.1, 1.3a, 1.3b, 1.2a and 1.2b:** the tables of section 2, the object store, use-sites, the
write lock, upload, verification, commit, quota admission and `serveFile`; the joining of
existing originals, the two production sites for reading, the server's own writers on the store,
ranges on the content routes, the stop signal of job handlers and large link downloads; placing
files at both sites, versions, the exposure rule, removal and restore, the lists and matches,
the copy into another Space, `readVersion` and `readableVersions`; purge with its dependents,
the sweeps, the scrub, the storage page and the quotas; incremental backup and its restore. The [files module
guide](../modules/files.md), the guides of section 13 and the code are their authority; what
stays here about them is what later packages need to know.

## 1. What the code did before

Facts the design depends on, read from the code on 2026-12-24, before 1.3a. The first five,
the document storage path and the trigger's rule are changed by it.

- **Link-saved PDFs.** `sources/extractionWorker.ts` `savePdfOriginal` buffers the
  response, writes `<artifactStorageRoot>/<space>/<uuid>.pdf`, and inserts an
  Artifact plus a raw `source_snapshots` row whose `content_hash` is the SHA-256 of
  the bytes. The write happens inside the database transaction.
- **PDFs collected by Custom Sources, Recipes and Source goals.**
  `sources/customSources/customSourceMaterializer.ts` stores them under three other
  Artifact types. Its `content_hash` is the SHA-256 of the **base64 text** of the
  file, so the Reader, which hashes the bytes, answers 422 "damaged" for them today.
  Its Artifacts carry no `project_id`, and `readPdf` sends only
  `source_raw_snapshot` through the item's gate. PDF rules therefore select on
  `mime_type='application/pdf'` and on the raw snapshot, never on the Artifact type.
- **The effective download cap is 5 MiB, not 100 MiB.** `maxDownloadBytes` returns
  the Space policy `download_bytes_max`, default 5,242,880 and at most 104,857,600
  (`customSourceHandlerRepository.ts`). `PDF_ORIGINAL_MAX_BYTES` only bounds reads.
- **A Source fetch holds two scarce things until it ends:** one of the shared job lanes
  (8 by default) and a dedicated advisory-lock connection
  (`tryWithSessionBoundAdvisoryLock`, 32 per process). The job keeps its claim, because
  `jobs/worker.ts` renews the heartbeat every 30 seconds whatever the handler does. A
  handler gets only its job: neither a stopping worker nor a lost claim reaches it.
- **Every PDF read buffers and hashes the whole file** (`pdfOriginals.ts`
  `readStoredPdf`), and `PdfViewer` receives one `Uint8Array`.
- **Project documents** are private `project_document` Artifacts under
  `project-documents/`, PDF or DOCX, 10 MiB, sent as base64 in an operation input.
  Their size is in `metadata_json`; no hash is stored. The PhD Application package
  uses this same route through `apps/web/src/modules/plugins/projectDocuments.ts`,
  so it needs no separate migration.
- **Nothing removes a Source item or a Project document.** Readers honour
  `source_items.deleted_at`, but no operation that sets it was found.
- **The plan names the backup script; the canonical backup is the server's**
  `BackupService` (`backups/service.ts`), on a schedule. Both copied everything until 1.2b.
  `artifactStorageRoot` is `storage/artifacts` by default. When
  `ARTIFACT_STORAGE_ROOT` puts it outside the directories a backup copies, no backup
  contains those files.
- **`artifacts_access_revision` fires when `storage_path` changes** (migration 0024),
  which ends every retained model context that holds the Artifact.
- **"Hard delete" is reserved for legal compliance** in
  [Operations and Safety](../architecture/OPERATIONS_AND_SAFETY.md), while the plan
  requires purging and `rooms/conversationTrash.ts` already purges after 30 days.
  ADR 0041 section 7 separates the two, and the guide now does too.
- **Fastify's `bodyLimit` does not bound a streamed body.** With a pass-through
  content-type parser a 5,000-byte body passed a 1,024-byte limit. The upload
  handler must count bytes itself.
- The gateway buffers every request body, sets `no-store` in `onSend`, and checks
  CSRF in `onRequest` (`gateway/appShell.ts`). The service worker treats `/api/v1/`
  as network-only. nginx spools request bodies before forwarding them. The page policy
  in `security-headers.conf` allowed `blob:` for images and not for `media-src`.

## 2. Module and tables

New module `server/src/modules/files/`, schema in `server/src/db/schema/files.ts`.
It is the single writer of every table below. Ids are `varchar(36)`, times are
`timestamptz`, and every composite foreign key includes `space_id`, for which each
parent has `unique(id, space_id)`.

| Table | Columns | Constraints and indexes |
| --- | --- | --- |
| `file_blobs` | `id`, `space_id`, `sha256 varchar(64)` null, `byte_size bigint` null, `media_type varchar(128)` null, `verified_at` null, `created_at` | unique `(space_id, sha256) WHERE verified_at IS NOT NULL`; check hash format; check verified rows have hash, size and type |
| `file_blob_locations` | `id`, `space_id`, `blob_id`, `backend varchar(32)`, `bucket varchar(32)`, `object_key varchar(1024)`, `state varchar(16)`, `checked_at` null, `delete_after` null, `created_at` | unique `(backend, bucket, object_key)`; check backend is `server_local`, bucket is `files` or `artifacts`, state is `available`, `missing`, `damaged` or `deleting`; `delete_after` is set exactly when `deleting`; relative key; indexes `(blob_id, state)`, `(checked_at NULLS FIRST) WHERE state <> 'deleting'` and `(delete_after) WHERE state='deleting'` |
| `files` | `id`, `space_id`, `holder_user_id` null, `project_id` null, `created_by_user_id` null, `created_at`, `updated_at`, `trashed_at`, `trashed_by_user_id`, `purge_after`, `purged_at` (all null) | exactly one of `holder_user_id`, `project_id`; `purge_after` is set exactly when `trashed_at` is; purged implies trashed; indexes `(space_id, holder_user_id)`, `(space_id, project_id)`, `(purge_after) WHERE trashed_at IS NOT NULL AND purged_at IS NULL` |
| `file_versions` | `id`, `space_id`, `file_id`, `ordinal integer`, `blob_id` null, `file_name varchar(512)`, `charged_user_id` null, `origin_kind varchar(16)`, `origin_uri text` null, `origin_run_id` null, `origin_version_id` null, `created_by_user_id` null, `created_at`, `purged_at` null | unique `(file_id, ordinal)`; `blob_id` is null exactly when purged; origin is `upload`, `link`, `run_output`, `copy` or `existing`; indexes `(blob_id)` and `(charged_user_id) WHERE purged_at IS NULL` |
| `file_uses` | `id`, `space_id`, `file_id`, `use_kind varchar(32)`, `source_item_id` null, `artifact_id` null, `first_ordinal integer`, `added_by_user_id` null, `created_at`, `removed_at` null, `removed_by_user_id` null | the endpoint column matches `use_kind` (`source_item`, `project_document`) and the other is null; unique `(source_item_id) WHERE removed_at IS NULL` and `(artifact_id) WHERE removed_at IS NULL`; `first_ordinal >= 1`; index `(file_id) WHERE removed_at IS NULL` |
| `file_ingests` | `id`, `space_id`, `user_id` null, `kind varchar(16)`, `bucket varchar(32)`, `file_name`, `declared_bytes bigint` null, `reserved_bytes bigint`, `received_bytes bigint`, `object_key` null, `state varchar(16)`, `sha256` null, `media_type` null, `failure_code varchar(64)` null, `intent_json jsonb`, `origin_uri` null, `origin_run_id` null, `writer_lease_id` null, `writer_lease_expires_at` null, `version_id` null, `expires_at`, `created_at`, `updated_at` | unique `object_key`; kind is `upload`, `link`, `copy` or `run_output`; `declared_bytes` is set for an `upload`; `0 <= received_bytes`, and `received_bytes <= reserved_bytes` while the state is open; reservation is 0 in a terminal state; `user_id` may be null only for a `link`; indexes `(user_id) WHERE reserved_bytes > 0`, `(expires_at)` for open states and `(updated_at)` for terminal rows that still have an `object_key` |
| `file_derivatives` | `id`, `space_id`, `version_id`, `kind varchar(32)`, `spec integer`, `backend`, `bucket`, `object_key` null, `media_type` null, `width` null, `height` null, `state varchar(16)`, `checked_at` null, `delete_after` null, `created_at` | unique `(version_id, kind, spec)` and `(backend, bucket, object_key)`; kind `pdf_cover`; bucket `files`; state `pending`, `ready`, `failed` or `deleting`; `delete_after` is set exactly when `deleting` |
| `file_storage_accounts` | `user_id` primary key, `quota_bytes bigint` null (null = instance default), `updated_by_user_id` null, `updated_at` | `quota_bytes >= 0`; foreign key to `users`, cascade |

`artifacts` gains `file_version_id varchar(36)` null, with a foreign key
`(file_version_id, space_id)` to `file_versions`.

Notes that decide how these are used:

- `file_storage_accounts` has no `space_id`. It describes a person across Spaces,
  like a `users` column, and holds no content. It is also the row quota admission
  locks. B5 names it as an exception in package 1.1.
- Every foreign key here is `NO ACTION`, except `file_storage_accounts.user_id`. No code
  deletes a Project, Source item, joined Artifact or active user row, and a tombstone
  must outlive its bytes. A delete that would orphan a file must fail, not cascade.
- An object key is written to a row **before** the object is created, is never used
  twice, and moves from an ingest to a location in the commit transaction. An ingest
  that ends clears its `object_key` only after the object is gone. An object that no
  row names in one database snapshot will therefore never be named again.
- `deleting` is final for a location, with one exception: the removal itself keeps a due copy
  whose good copy is gone (section 6). No other code returns it to `available`.
- `checked_at` is when the bytes were last seen to be good, at commit, by verification or by
  the scrub. The scrub takes the oldest first and null before all, so setting it to null asks
  for the next check.
- `file_versions.blob_id` is written only under the lock of its file. Whoever holds that
  lock, shared or not, reads a value that stays.
- `first_ordinal` is the version a use was made from. The use shows that version and
  later ones, never an earlier one, so adding a use does not expose history.
- A use that was removed and is needed again on another file is a **new row**. The old
  row stays with the old file, so that file can still be restored.
- `bucket` is a named root, not a path: `files` is `<RAINVER_HOME>/storage/files`,
  `artifacts` is `artifactStorageRoot`. Everything goes to `files`, under
  `<space_id>/<random uuid>`. Until the contract migration (section 5) links and collections saved
  to `artifacts`, where the build before them looks. Those objects stay there, and a download that
  such a build began ends there, so an ingest names its bucket.
- Provenance is the `origin_*` and `created_by_*` columns, because it is fixed when
  the version is made and one-to-one with it. B12A forbids another provenance link
  table. `origin_version_id` is set only for a copy inside the same Space; a
  cross-Space copy records `origin_kind='copy'` and no foreign id.
- A person sees a title from the use-site (the Source item or Artifact title). A
  version keeps only the uploaded file name.
- Several versions of one file may name the same content.

The storage backend is one interface, `FileObjectStore` (`files/store/objectStore.ts`),
with the local implementation behind it: `append`, `openRange`, `stat`, `remove`, `list`, and for
admission `createBucket`, `bucketReady` and `freeBytes`.

`append` first cuts the object at `offset`, so nothing of an earlier attempt can remain
behind the new bytes. It maps to a file write followed by `fdatasync`, and would map to a
multipart part in an object store. Nothing outside `files/store/` sees a path. The local store
opens with no symlink following and requires a regular file. It creates each bucket
directory once, with a marker file, and never recreates the marker while locations
exist. A missing marker means the storage is not mounted (section 6). Artifact storage is older
than its marker: while no location in `artifacts` was ever checked, a root that holds anything
is taken for that storage and gets its marker, and an empty one for storage that is not mounted.

**Lock order.** The eight ranks are in
[Database and Transactions](../architecture/DATABASE_AND_TRANSACTIONS.md#shared-files):
1 job, 2 Projects and people, 3 storage account and disk, 4 rows the gates consult, 5 `files`,
6 `extraction_jobs`, 7 `file_ingests`, 8 `file_blobs`.

2 and 4 are the order of `lockSourceRetrievalRelease`
(`sources/retrievalReleaseLocks.ts`), which the Reader's writes and many others already use.
An order of our own, Source items before Artifacts, would deadlock with them.

The facade offers one `lockForWrite(tx, plan, lockAccess)` that takes 2 to 5. The plan names the
person, or none for a job, the written Projects, the charged person and the uses to change.
Versions only read are added by 1.3b. It calls the function above: accounts and disk go into its `beforeContent` step, changed
endpoints into `exclusiveRefs`, and the rest is shared. A job without a person locks only the
rows it changes, in the same order. `files` does not import `sources`; the composition root
hands it the function with each call. The endpoints of a file are discovered without locks, locked,
and discovered again; a difference is a 409 `operation_conflict`.

Taking a blob means `INSERT ... ON CONFLICT DO NOTHING` followed by `SELECT ... FOR UPDATE`,
repeated when the row was deleted while waiting. An addition that names the content of
another file holds that file locked, so the content cannot be purged or merged meanwhile. Content that
nothing has verified yet is verified first, outside the transaction (the operation's `prepare`).

## 3. How a byte is authorized

```text
route names a use  ->  that use's site runs its existing gate for this person, now
                   ->  the files facade returns an AuthorizedFileUse
                   ->  serveFile(reply, request, authorized, options) opens the content
```

`AuthorizedFileUse` is a branded value with an unexported constructor. Only
`files/useSites.ts` creates one, and only after the site says yes. `serveFile` and
`openAuthorized` accept nothing else, so an id cannot reach the store.

| Route | Gate |
| --- | --- |
| `GET /api/v1/reader/source-items/:itemId/original/:snapshotId/content` | `assertDocumentReadable` for the item and for that exact snapshot, as today. The snapshot's version must belong to the file of the item's active use and have `ordinal >= first_ordinal`; otherwise 404 |
| `GET /api/v1/artifacts/:artifactId/content` | The Artifact detail gate with a full body. A type that cannot be shown in place is a download and also needs `exportable`. An Artifact that any raw `source_snapshots` row names goes through the row above, whatever its Artifact type. `project_id` keeps its meaning. `version_id` opens an older version of a Project document: it must belong to the file of the Artifact's active use and have `ordinal >= first_ordinal`, otherwise 404. Without it the Artifact's own `file_version_id` is served, under the same rule. For an Artifact of a raw snapshot, any `version_id` but its own is 404 |
| `GET /api/v1/artifacts/:artifactId/export` | As today; `exportable` still decides the download. It takes `version_id` with the rules of the row above |
| `GET .../original/:snapshotId/cover`, `GET /api/v1/artifacts/:artifactId/cover` | The same gate as the content |
| `GET /api/v1/files/uploads/:uploadId/content` | The uploader, in the Space of the upload, before commit |

There is no `/files/:id/content` and none may be added. The gate runs on every range
request, so losing access stops an open document. It is not cached.

*What the gate costs*, measured by 1.4b on the test PostgreSQL as the median of 40 range requests, old and new code
by turns on the same machine, and the time to page 1 of the 126 MB file of section 9 (24 requests, one after
another) in Chromium with that delay:

| | Project document | Library original | Page 1 |
| --- | --- | --- | --- |
| Before: the gate asked twice | 265 ms | 275 ms | 7.2 s |
| Each gate asked once | 130 ms | 130 ms | 3.9 s |
| Only the rules that apply | 47 ms | 49 ms | 1.9 s |
| No gate at all | | | 0.8 s |

An earlier version of this section gave 106 ms for a Library original; that was the time of a refused request.
Nearly all of it was planning: the visibility rule was about 270 kB of SQL, which PostgreSQL plans anew each time.

- *Asked once.* The module whose route has just asked its own gate hands the answer to its site with
  `authorizeFileUse(..., proof)`: a row that `artifacts` remembers in a `WeakMap`, or a `CaptureAdmission` of
  `sources`. A proof names the reader, the Space and the object, lives as long as the request, and cannot be made
  elsewhere. A site that does not know it asks its gate. Nothing is kept from one request to the next.
- *Only what applies.* More than half of the statement was the rule for deep reads, analyses and named reading
  history. For a time the gate was asked without it first. Since migration `0056_access_rule_functions.sql` these rules are
  database functions behind the condition that picks the Artifacts they are about, and the whole gate is one short
  statement (`SECURITY_AND_ACCESS_BOUNDARIES.md`, How the SQL form is written).

As a named prepared statement the old rule took 6 to 7 ms, but every database connection then kept a plan
of about 30 MB, so that was not used. Section 16 has what remains.

Both content routes show a PDF in place without `disposition=inline`, as they did before. The
other types of section 9 that can be shown are shown when the request asks for it, also when the
Artifact is not `exportable`; the export never shows anything in place. The one exception to the
value above is an original that could not be joined (section 5): it is no stored file, and is read
through `storage_path` after the same gate, by ranges and with the same headers as a stored one.

A job that reads content for people, such as text extraction, asks the same site as one
of the people it works for (`pdfTextRefusal` already names them), with oversight, as that
check reads. Only the jobs inside `files` (verification, copy, cover, scrub) open objects without a person, and they return
no bytes to a caller.

A use-site registration has this shape, all of it built. Registration follows the static
contribution rules of the module guide, with the owning module as owner id:

```ts
interface FileUseSite {
  kind: FileUseKind
  authorizeRead(db, reader: FileReader, endpointId, version: { versionId, ordinal }, proof?): Promise<SiteReadGrant | null>
  readLockRefs(db, endpointId, versionId): Promise<LockRef[]>  // the rows its gate consults, for section 2
  writes?: {                                                   // absent for a site that only shows files
    manageable(db, actor, endpointIds): Promise<string[]>      // those the person may manage; also for removed objects
    isOwn(db, actor, endpointId): Promise<boolean>             // the object is this person's, not only theirs to manage
    isFetched?(db, spaceId, endpointId): Promise<boolean>      // the server may fetch further originals for it
    attach(tx, actor, target, version: NewVersion): Promise<{ endpointId: string }>
    versionAdded(tx, actor, endpointId, version: NewVersion): Promise<void>
    detach(tx, actor, endpointId): Promise<void>
    restore(tx, actor, endpointId): Promise<void>
  }
  uncoveredReaders(db, spaceId, endpointId, versionId, projectId): Promise<string[]>    // section 6, exposure
  sharedForGood(db, spaceId, shown, projectId): Promise<string[]>                       // section 12, what an Agent may take for shared
  ingestSettled?(tx, ingest): Promise<void>                                    // a server-side ingest is received or ended (section 8)
  describe(db, reader, shown: { endpointId, versionId, ordinal }[]): Promise<(SiteReadGrant & { endpointId, versionId, title })[]>   // only what the reader may read
}
```

`source_item` is registered by `sources`, `project_document` by `artifacts`.

```ts
FileReader    = { spaceId, userId, includeOversight: boolean }   // required, no default
SiteReadGrant = { visibility, access_level, open_path }          // exists only for a full read
```

- A site answers a grant only when the person may read that exact version **in full** now. A
  summary is null. `authorizeRead` is asked only for versions from `first_ordinal` on.
- `visibility` and `access_level` are the stored policy of the endpoint, not the person's own
  level: an owner reads in full what others see as a summary. For a Source item they are the
  narrowest of the item, the raw snapshot and its Artifact.
- The Source site finds the raw snapshots of the item whose Artifact names the version, and
  takes the newest that passes `assertDocumentReadable`.
- `open_path` opens that version, also when a newer one exists:
  `/library/items/<item>?pdf=<snapshot>`, and `/artifacts/<artifact>?version=<version_id>`,
  which the page hands to the content route as `version_id`.
- `LockRef` is a reference of `lockSourceRetrievalRelease`: a registered resource type and id.
- `includeOversight: false` reads as the person alone. Writes, exposure, copies and anything
  given to a model use it. The byte routes pass `true`, as they read before.

### Reads and locks for other modules

The facade gives these to modules that attach something to a version, first of all the
[annotations](pdf-annotation-design.md#9-what-this-needs-from-the-file-store). None opens
bytes or takes an id as authority to do so.

```ts
readVersion(db, reader: FileReader, versionId): Promise<ReadableVersion | null>
readableVersions(db, reader: FileReader, fileId): Promise<{ version_id, ordinal, open_path }[]>   // newest first
lockVersionForUse(tx, { spaceId, userId }, versionId): Promise<ReadableVersion | null>
documentKeys(db, spaceId, { version_id } | { source_item_id }): Promise<{ file_id, source_item_ids } | null>
versionsShown(db, items: { space_id, source_item_id }[]): Promise<{ space_id, source_item_id, version_ids }[]>
registerVersionDependent({ owner, purge(tx, { spaceId, fileId, versionIds }): Promise<void> }): void

ReadableVersion = { file_id, version_id, ordinal, is_latest, project_id: string | null,
                    uses: { use: FileUseRef, visibility, access_level, open_path }[] }
```

- **`readVersion`** asks the site of **every** active use that shows the version and returns
  all that pass. It is null when none does, and for a version that is purged, in the recycle
  bin, in another Space or unknown; the caller answers 404 to each.
- **`readableVersions`** applies the same rule to each version of the file. When several uses
  show a version, `open_path` is that of the Source item, else of the Project document.
- **`lockVersionForUse`** is `lockForWrite` for one version only read: ranks 2, 4 and 5, all
  shared, with the `readLockRefs` of every active use, and no storage account. Two people can
  therefore write to one document at once, while a removal, a new version, a purge or a
  changed permission waits. After the locks it finds the uses again; a difference is a 409
  `operation_conflict`. It then answers as `readVersion` without oversight. The caller locks
  its own rows only afterwards.
- **`documentKeys`** returns identities and checks no access: the file of the version, or of
  the item's active use, and the Source items of all its uses, removed ones included. It is
  null when the item has no active use. The caller has passed its own gate and shows none of
  these ids.
- **`versionsShown`** answers for up to 500 items in one query and may span Spaces. For each
  item it lists the versions its active use shows; an item without one is left out. It checks
  no access: the caller passes items the person already sees and joins the result only to that
  person's own rows. An import-boundary test names the modules that may call this and
  `documentKeys`.
- **`registerVersionDependent`** follows the static contribution rules, one per owner. A purge
  calls each dependent once per file, in owner order, after it holds the file and before it
  touches a blob. A dependent deletes its own rows, takes no lock of ranks 1 to 5, and does no
  file IO. An error rolls the purge back.

**B11.** The Artifact routes log a read when the reader is not the owner; the
Source original route logs none, and this design does not change that. Range requests
would log one reading hundreds of times, and logging only the first range could be
avoided by starting elsewhere. Every Artifact content request therefore records a
cross-person read unless the same viewer already has one for the same Artifact from the
last ten minutes. The test is part of the insert; two parallel first requests may leave two rows, which is harmless.

## 4. Deduplication without a signal

| Possible signal | Why it is closed |
| --- | --- |
| Skipping an upload whose hash is known | No request accepts a client hash. All bytes are always sent |
| Different answers on commit | The response has one shape and no "already stored" field |
| Commit timing | The object already sits under its own random key. Commit inserts one location and never touches a file: `deleting` when the content already has an `available` location, otherwise `available`. Removal happens later, in the sweep |
| Quota | Computed only from the person's own versions and reservations |
| A cover that appears at once | Covers are per version, made after each commit |
| Another Space | Content uniqueness starts with `space_id`; no query crosses it |
| "Duplicate" and "same name" hints | Searched only among files of the chosen holder that this person can read now |

A version's hash is given to nobody. The routes send a version-based `ETag`.

Because a commit relies only on an **`available`** location, an upload is never bound to
content whose only copies are `missing` or `damaged`. The new object becomes the good copy
and repairs every version of that content.

The quota total does tell a person one thing: whether bytes they hold equal bytes they
were already charged for, even in a place they can no longer read. A charge always comes
from the person's own act (section 10), so this repeats what they themselves added. It
follows from the confirmed rule that content counts once per person, and is accepted.

## 5. Existing originals join

Built: [originals from before files](../modules/files.md#originals-from-before-files). They
were **registered in place, not moved.** Moving needs file IO during the update, doubles
the space for a while and breaks the build that is still serving. What later packages build on:

- An Artifact of a joined original has `file_version_id` and no `storage_path`.
- They joined in two migrations. 0044 could not be the last word, because the build it replaced
  went on saving, so the builds after it joined what was left at every start. 0049 does this once
  more and ends it. An item with an active use got a further version of that file; one whose file
  was removed got a new file. At most 200 objects join at a time, their rows locked in the order of
  section 2; 0049 holds the table `artifacts` before all of them, because its constraint needs that
  lock. With 20,000 originals waiting, 200 took about 0.3 s.
- Unjoined stay a path of two Spaces, an Artifact that snapshots of two items name, a path whose
  location is `deleting`, and one that is empty, absolute or has `..`. They are read as before, by
  their path.
- A recorded `sha256` was taken over only where it is known to be of the bytes. "The same
  bytes" is decided by the version's content, never by `content_hash`, which is not rewritten.
- One verification job per Space reads each joined content. Merging moves versions and
  location to the verified content, where a good copy makes the one it brings surplus. The purge
  of 1.2a takes files and then blobs, as the merge does.
- Repeated collection of identical bytes makes a new capture that names the newest version, and
  repairs a copy that was lost. A link whose standing PDF is unjoined gets a new capture instead.
- `source_items.retention_policy` keeps its meaning; the file store never reads it, so the
  known defect where post-processing may lower an archived item to `full_text` cannot delete a file.
- After a lost file, an item counts as readable when its version has a copy that is there with
  its recorded size. Only the scrub and the verification hash one.
- `placeOriginals` brings a new version of a file with several uses to the others through
  `writes.versionAdded` of each site; the writer's own object is moved on by the writer.
- An original that was stored and never placed, because its process died in between, keeps its
  reservation until it expires; `file_ingest_expiry` then releases it and removes its object.

The trigger `artifacts_access_revision` leaves the revision when an Artifact is joined and when
its path is cleared later, and raises it for a new version, another path or a first file.

**The contract migration** is 0049 (package 1.6). In one transaction it joins what is left, sets
`storage_path` to null for every Artifact with a `file_version_id`, sets the surplus copies of a
content in `artifacts` to `deleting`, always leaving a good one and any that an unjoined Artifact
finds by its path, and adds `ck_artifacts_file_or_path`. With it the server's own writers store in
bucket `files` and record no path, and the start step is gone.

**Why it needs no release of its own first.** The build that a migration replaces goes on serving
until the containers are exchanged (B59), so it must already read these rows through
`file_version_id`, as every build from 1.3a on does. The published release is older and ends with
migration 0025. From there an instance crosses 0031 and 0032, which carry `rainver:maintenance`:
the update in the app and an ordinary `start.sh` refuse them, and `start.sh --maintenance` stops
the applications and takes a dump first. So no released build serves beside 0049. The one
instance on a build from between is the owner's and has 1.3a; they confirmed on 2026-12-25 that
there is no other.

- A build from between still writes the path beside the version for the seconds until it is
  replaced: of what it saves itself, and of an upload, an import or an addition whose content has a
  good copy in `artifacts`. The constraint refuses these with an error. A scan comes again, an
  upload stays `received` and can be placed again, and a link has to be fetched again.
- Its writers and the migration can deadlock. PostgreSQL then ends one of them: the writer is
  tried again, or the migration leaves nothing behind and is run again.
- Which copy is surplus is decided by what the rows record, because a migration cannot look at the
  disk. Should the copy it keeps be lost without the scrub having noticed yet, the content answers
  410 until the sweep, a day later, finds this out and lets the surplus copy take its place.
- Going back to an earlier build needs the dump from before the update, as for any migration that
  is not only an addition.

Raw HTML captures, Run outputs and handler packages
(`customSourceArtifactRetention.ts`) stay in Artifact storage. `apps/web` still looks at the
name in `storage_path` to recognise a PDF among Run outputs of a generic type; that ends when
they join.

## 6. Uses, copies, versions and the recycle bin

This also answers the Board's question about deduplicating Project material and
referring to it from several places.

| Situation | What happens |
| --- | --- |
| Same content, same holder | The person chooses: use the existing file, keep both, or skip |
| Same name, different content, same holder | "New version" or "independent file" |
| One Project file used as a document and in Project Reading, both places the same person's, uploaded | One file with two uses |
| The same, but the file was saved or imported from an address, or by a connection | A file for each place, naming the same content. The address stays with the first |
| Another member's Project file added there, privately or shared, also by a Project owner who manages it | A new file held by the Project and charged to who adds it, naming the same content |
| A person's PDF added to a Project in the same Space | A new file held by the Project, naming the same content. No bytes copied |
| The same, into a Project of another Space | A new file and content; the server copies the bytes through an ingest (`file.copy_to_space`, section 12) |
| A Project's file added to one's own Reading in the same Space | A new file held by the person, only when they may manage the use they read it through. Otherwise it is read in the Project |
| The same content in two Projects | Two files. Neither can affect the other |
| A path in a Project Folder on a Host | Not a file here. The Host stays its authority (B64); importing makes a copy |

Material added privately in Project reading is still held by the Project; `visibility`
on the item, not the holder, keeps it private.

**Who shares a file.** A use receives every later version, counts for the manage right that a
new version needs, and keeps the file out of the recycle bin. A person therefore gets a further
use of a file only when every active use is their own and the server never fetches originals for
any of them. Being able to manage it as a Project owner is not enough. In every other case the
new place gets its own file on the same content, as between holders. It follows that:

- a version that its owner adds, or that the server fetches, never reaches a place of somebody
  else, whatever became of the access they once had;
- the owner can always add a version, and removing their last place trashes their file and
  settles their quota;
- a fetch, at which nobody decides, writes to a file with one place. `placeOriginals` refuses
  any other.

One person's own places may still have different readers. An upload to one of them appears at
each, and that person, who manages them all, decides it.

**Versions.** Adding one takes the next `ordinal` under the file's row lock, then calls
`versionAdded` on every active use in the same transaction. The Source site writes a
raw snapshot and its Artifact, which keeps captured access and history. It also moves the
item on, as `savePdfOriginal` does today: when the new snapshot is the current original by
`currentPdfOriginal`, `raw_artifact_id` names its Artifact, and `content_hash` follows if no
text was extracted yet. `content_state` is `snapshot_saved` without extracted text and
`content_saved` with it; the text of the older version stays readable as that version's. This
is the same for a new version that was added through the file's Project document. The document
site points its Artifact at the new version. The latest opens by default and older
ones stay readable through the same use, from its `first_ordinal`. Versions are charged to
whoever added them. A fetched version is written by the item's own code and reaches no other
place.

A new version appears at every use, so the person needs the manage right on **each** active
use, checked under the locks and before the type. A missing right answers 409 `file_version_not_allowed` and
names only the uses the person can read. If any active use is a `source_item`, the content
must be a PDF; another type answers 422 `file_type_not_allowed`. Either way the upload stays
`received`, so it can be committed as an independent file.

**Adding to a Project** needs Project write access and a full read of the source version as
the person alone, without oversight. The cross-Space copy also requires that the
person holds the file in their own Personal Space.

**Exposure.** Whether an addition widens access is judged by readers, never by holder: a
Project may hold a file that one member added privately. Only one target is shown to
others: Reading in a Project with `space_shared`. All other targets are private to the acting
person (section 12) and expose nothing, but still follow the table above. Who adds a file for
themselves owns the new object, and may share it afterwards with that object's own access
settings, as they could any content they can read and copy.

The audience is every current reader of the target Project (`projectReaderFromSql` and
`projectReaderPredicateSql`, without oversight). An addition is *covered* when each of them can
already read **that version** in full through one of its uses. The facade asks the site of every
active use that shows the version for its `uncoveredReaders`; the addition is covered when no
person is in all the answers, and never when there is no such use. The ids stay in the facade.

*Leaving a Project.* A Project's file goes into one's own Reading only by who manages it. A
private copy inside a Project would undo that, so the same is asked of every file that a copy came
from (`origin_version_id`), back to where the content entered a Project.

- *Source site.* A person counts as covered when they can read in full, without oversight, the
  item (`sourceItemFullContentReadClause`), a raw snapshot of that version **and** its
  Artifact. `projectReadingAudienceClause` is not enough: it judges the item alone, and a
  snapshot may be narrower than its item.
- *Document site.* The Artifact, in full and without oversight, with an active use.

| Addition | Person | Agent |
| --- | --- | --- |
| Covered | Applied. The new place is shared with the Project for good, also when this person is its only reader today: who joins later reads it | Applied when the file is shared with the Project already (section 12); otherwise as the next row |
| Not covered, the person may manage a use that shows the version | Applied; the click is the decision | Refused with `file_share_needs_confirmation`; `file.share.propose` asks the person |
| Not covered, the person may only read it (another member's item, or a subscribed Source) | 403 `file_share_not_yours` | The same |

**Removing a use** needs the site's manage right: the owner for personal material; for
a Project, the person who added it, or a Project owner who can read it. When it was the
last active use, the file is trashed in the same transaction, `removed_at` equals `trashed_at`,
and `purge_after` is 30 days later. Deleting on the storage page removes every use the
person may manage and names the ones it could not.

- *Source site.* Without a connection the item is soft-deleted, so its annotations
  disappear with it and return with it. With a connection the item stays as a link
  with whatever text it has, and only its original goes; deleting it would let the
  next scan create it again. The original route then answers as it does for an item
  without one, because captures of a removed file no longer count as its original. A later
  fetch makes a new file with a new use.
- *Document site.* The Artifact becomes unreadable: the `project_document` branch of
  `contentScopeSql` also requires an active use when the row has a `file_version_id`.

**Restoring** needs the same right and brings back the uses whose `removed_at` equals
`trashed_at`. It restores all of them or none. If the address was saved again meanwhile, or
the item has a newer file, the unique index on active addresses or on active uses would
refuse; the answer is 409 `file_restore_conflict` naming the newer item.

**Purging, the four sweeps, the scrub and their alerts** are built:
[Lifecycle](../modules/files.md#lifecycle). What later packages build on:

- A purge calls the registered dependents (section 3). Formal notes are never touched.
- An object is removed only in `files/removals.ts`, under the backup lock, for at most 30
  seconds at a time; a backup that holds the lock comes first, and the lock is confirmed before
  each object. Every other code that ends an ingest leaves its `object_key`, and the expiry task
  removes the object. A commit adds its own object and never relies on one that is `deleting`.
- An object in `artifacts` is kept while an Artifact that is not joined, or whose version
  lives, names its path, at the purge and when it is due. Otherwise a purge would take a file away
  from the unjoined entry beside it.
- A surplus copy that is due takes the place of the good copy when that one is gone. Only the
  removal itself may do this: one process at a time removes, so no copy comes back while it is
  being deleted.
- A run that finds more than 10 losses records none of them, leaves damaged copies and covers alone
  and alerts. What it found good before it stopped stays recorded: the time of the check, and a
  lost copy that is back as `available`. It finds the losses again until the storage is put right;
  nothing overrides it. The alert comes once, not with every such run, and again when the storage
  fails anew after it was put right.
- An ingest that ended keeps its row. Nothing prunes these rows yet; they hold no bytes.
- A ready cover whose picture is gone goes back to `pending` with a new key. The covers of 1.4b
  draw such rows again. One run asks for at most 10, because an emptied store would lose all
  at once; unlike files they need no administrator to come back.

A file in a deleted Project stays with it, hidden by the Project's gate and still
charged, and is not purged on its own.

## 7. Upload

**Steps.** `file.upload.begin` admits the size and returns an address. The client sends
chunks to it. The server verifies the result. `file.upload.commit` gives it a place.
Choosing the place last is what lets a batch settle its duplicates together.

States, wire protocol, refusals and limits are in the
[files module guide](../modules/files.md#upload). For the client of 1.4a: `tus-js-client`
retries 409 and 423, and its delays must add up to more than 60 seconds, the length of a
writer's lease.

After the last byte a job hashes the file and detects its type. The client reads the
state from `GET /api/v1/files/uploads/:uploadId`. Commit has no file IO, so nothing
slow runs in its transaction. It takes the locks of section 2 and authorizes the target
again.

*A file that does not suit its place.* The type is known only after verification, so
`begin` can refuse a wrong place but not a wrong type. Committing a non-PDF to Reading, or
as a new version of a Reading file, answers 422 `file_type_not_allowed` with the detected
type. The upload stays `received`, so the person can choose a Project document or cancel.
The wrong type is always this 422; 409 `file_version_not_allowed` (section 6) is only for a
missing manage right.

*`use_existing`* compares with the newest version of the named use only. Naming a use of the
target's own kind keeps that use as it is and widens nothing. Another kind of place in the same
holder adds a use by the exposure rule of section 6.

**Opening while uploading.** The tab that is uploading opens the document from its own
`File`. Another tab or device of the same person reads what has arrived through
`GET /api/v1/files/uploads/:uploadId/content`:

- only an ingest of kind `upload`, in state `receiving`, `verifying` or `received`, only for
  its uploader; anything else is 404;
- a range wholly inside `received_bytes` is served with the declared length as the total;
  any other request is 409 `file_bytes_not_received`;
- the type comes from the stored first bytes by the rules of section 9, with the same
  headers. Before enough bytes for a decision have arrived it is `application/octet-stream`.

A PDF keeps its index at the end, so there it normally opens once the last chunk is in.
Text opens as soon as the shown part has arrived. A picture, sound or video opens there once every byte
has arrived: a media element asks for a range without an end, which is a 409 until then.
In the tab that sends it, all of them open at once. Nobody else sees an unfinished upload, and
no Reading item exists before commit.

The address of the reading page is `/artifacts/uploads/:uploadId`; after the commit the page
puts the committed address in its place without opening the document again. The upload belongs to the
tab and not to the page (`apps/web/src/api/tabUploads.ts`), so it goes on when the person leaves the
page that started it, until the tab is closed or they sign out. An entry holds the `File` itself, so it stays only while
somebody needs it: under way always; failed until it is cleared (`forget`), so that a list can show the reason and send the same
file again; saved only while a page has it open (`hold`).

An empty file is never stored: `file.upload.begin` refuses it (422), and the page that sends says so. The reading page
would show one as empty and wait for nothing.

| What happens to the upload | What an open viewer does |
| --- | --- |
| Bytes still missing (409) | Shows "still uploading" with the progress and asks again when the state advances. It never shows "damaged" |
| Verification fails | Closes the document and shows the upload's failure with "try again" |
| Commit | Changes to the committed address without reopening; the bytes are the same. A picture, sound or video keeps its address until its element fails, which a jump or a reload brings about; then it goes on at the committed address, at the same place |
| Cancelled, expired or signed out (404) | Closes the document and says that the upload has ended |

An upload expires 72 hours after its last byte arrived. Every read treats it as ended from then on,
also before the sweep has reached it. Reading it does not extend that. A
person may have 100 open ingests; the next `begin` is 429 `file_too_many_uploads`.

**Client.** `apps/web/src/api/fileUploads.ts` sends with `tus-js-client`, behind the typed API client.
It gets the upload address and never creates one, and names the account and Space anew in every request.
The client's own resume storage is off: what a page loaded again needs is noted by the batch, per
account and without bytes, and is not taken up for another account. Resuming after a reload needs the
person to pick the same file again, because a browser cannot reopen it.

```text
Reuse / Dependency Check: resumable upload
- Existing repository capability found? No. @fastify/multipart takes a whole file per
  request; Notes, media and Activity uploads are bounded single requests.
- Existing installed dependency found?  No.
- Mature external option evaluated?     tus 1.0.0. @tus/server 2.4.7 and
  tus-js-client 4.3.1, both MIT, released in the last three months, Node 20.19 or later.
- Chosen approach:                      Adopt the protocol and tus-js-client; implement
  HEAD and PATCH here.
- Why: both servers were prototyped behind this gateway's parser setup with a 70 MiB
  file in 8 MiB chunks, and both stored it intact. @tus/server writes to the raw
  response, so the gateway's onSend hook did not run; its default CORS origin is "*";
  and its store, lock and expiry would all be replaced by the ingest row. What remains
  is header checking. The client's retry and resume logic is what we would otherwise
  maintain, about 22 kB compressed. The own server resumed after a cut connection.
```

A private protocol was rejected: it would need the same two verbs and a client of ours.

## 8. Files the server fetches or copies

Every other source uses an ingest row and the same verify and commit. The ingest's
`intent_json` holds its target and who finishes it:

- **`files`**, for copies, imports and Run outputs: on `received` it makes the ordinary commit
  to the target.
- **The site**, for links: `files` calls `ingestSettled` when the ingest becomes `received`,
  which is still open and waits for the site's commit, and when it ends as `failed`,
  `cancelled` or `expired`. A commit does not call it. The call is part of the transaction
  that changes the state and holds the ingest, so it may only enqueue work.

**Links.** Built: [large links](../modules/files.md#large-links) and
[saved PDFs](../modules/sources.md#pdf-text-on-request). What a later server-side fetch
(`file.import`) can rely on:

- A fetch within the Space's limit is handled at once. Only a PDF above it that a person asked
  for goes to a separate download; an unattended scan keeps the limit. A deep analysis counts as asked for by a
  person only when a person started it. Someone who joins a pending job changes nothing, so a
  scan's job stays a scan's.
- The download hashes the bytes while they arrive, so its ingest goes from `receiving` to
  `received` without `verifying`. An ingest that is not finished starts again at byte 0.
- A body with a `Content-Encoding` is refused. A file that arrived survives a passing fault or
  conflict when it is placed: the parked job tries again, ever later, until the ingest expires. A
  refusal by the item, or a fault that will not pass, gives the file back.
- 60 seconds of silence cost one of the job's three attempts. The minimum rate and the
  2 hours end the download for good.
- A worker that died, or lost its claim, leaves its lease to run out, at most 60 seconds, before
  the next attempt starts.
- `ingestSettled` is called by the download engine for `received` and `failed`, and by
  `file_ingest_expiry` for `expired`. A site that gives an original back itself
  (`discardOriginal`) is not called.

**Imports.** Built for a person: [imports](../modules/files.md#imports). An address is always fetched by the
download engine in its lanes, whatever its size, so the answer always comes later. A file whose content or name the
target already holds is not placed by the server: it stays `received` until the person decides.

**Run outputs and copies.** The server streams from the readable source object to an
ingest, with its size reserved. A copy inside one Space needs no bytes and commits directly.

## 9. Reading

**Ranges.** `serveFile` answers one byte range with 206, an unsatisfiable one with 416,
several ranges or none with the whole file as 200, and `HEAD`. It streams from
`openRange` with backpressure and closes the file when the client leaves. It sends
`Accept-Ranges`, a strong `ETag` from the version id and `X-Accel-Buffering: no`.
Header parsing uses `range-parser` (MIT; already in the lockfile transitively).

`If-Range` with another `ETag` gives the whole file. The shell's `no-store` stays.

**Integrity.** A range cannot be checked against a whole-file hash, so the check on
every read goes away. In its place: verification before commit, the scrub, and a size
check on each open. Opening tries each `available` location. With none left, `missing`
stays 410 and `damaged` stays 422.

**Types.** `file-type` 21.3.4 (MIT) reads the first bytes. The lockfile already resolves
that version, so one copy is installed. It returned nothing for
HTML and SVG and `application/xml` for an XML-prefixed SVG, so text is recognised
separately, before its answer is used for XML: the whole file is valid UTF-8 without
control bytes other than tab, line feed, form feed and carriage return. Verification checks
that while it hashes. UTF-16 and other encodings are downloads. A PDF header after leading junk,
which pdf.js accepts, is also not recognised, so `hasPdfHeader` runs first.

| Detected | Inline | Served as |
| --- | --- | --- |
| PDF | shared viewer | `application/pdf` |
| PNG, JPEG, GIF, WebP, AVIF | `<img>` | its type |
| Common audio and MP4, WebM, Ogg video | `<audio>`, `<video>` | its type |
| UTF-8 text of any kind, including HTML, SVG and source code | shown as text by React, first 2 MiB, cut at a whole character | `text/plain; charset=utf-8` |
| Everything else | no | `application/octet-stream`, attachment |

Every response has `X-Content-Type-Options: nosniff`, `Content-Security-Policy:
sandbox; default-src 'none'`, `Cross-Origin-Resource-Policy: same-origin` and a
`Content-Disposition` with an ASCII and a UTF-8 name. The default is `attachment`;
`inline` needs `disposition=inline` and a type in the table. Media elements cannot send
a Space header; the server already accepts a `space_id` query for that. Names in
`Content-Disposition` lose control characters, quotes and path separators. The page's own
policy allows both media kinds from `'self'`, but a local `File` plays from a `blob:`
address, so `media-src` in `security-headers.conf` (and in the desktop client's policy) allows
`blob:` too. Checked with the built app, the repository's `nginx.conf` and this file in
`nginx:1.27-alpine`, a stand-in server behind it and headless Chromium: stored and local sound
and video play, and a PDF opens by ranges. With the header from before, both local ones are refused.

**Viewer.** `PdfViewer` takes a source instead of a loader: `{ byteLength(signal),
readRange(start, end, signal) }`, backed by the API client or by a local `File`. The length is a
question to the server, so it can fail and be ended like a range. A
`PDFDataRangeTransport` feeds pdf.js. It must be opened with
`disableAutoFetch: true`, `disableStream: true` and `rangeChunkSize: 65536`. Measured
with `pdfjs-dist` 6.5.438 on a 120 MB, 600-page file:

| Page tree | Chunk | Read to open | After page 1 | After page 300 |
| --- | --- | --- | --- | --- |
| Nested, 20 per node | 64 KiB | 1.45 MB | 1.65 MB | 3.16 MB |
| Nested, 20 per node | 256 KiB | 4.40 MB | 4.40 MB | 8.60 MB |
| Flat | 64 KiB | 39.5 MB | 39.6 MB | 39.7 MB |
| Flat | 256 KiB | 120.3 MB | 120.3 MB | 120.3 MB |

The real viewer in Chromium, with its find bar, outline and check for scans, read 1.83 MB of a
126.7 MB file of 600 pages, 20 per node, with page 1 shown, and 3.53 MB after a jump to page 300, in
about 50 requests.

A flat page tree makes pdf.js visit every page object, so larger chunks can read the
whole file. This is a property of the file; the small chunk limits it. A damaged index does the
same, and find reads the text of all pages. The transport
has no error channel, so the component handles a failed range by its status:

| Answer | Component |
| --- | --- |
| 401, 403, 404 | Close the document, "no access" (for an upload: "the upload has ended"). No retry |
| 409 `file_bytes_not_received` | Wait, as in section 7 |
| 410; 416, 422 | Close, "missing"; "damaged". No retry |
| 412, or an `ETag` that is not the one it was opened with | Close, "a newer version is there", with "open" |
| 5xx, 408, 429, a network error or a part cut short | Retry after 0.5 and 2 s, then keep the drawn pages and offer "load again". That asks for the missing parts only and does not open the document anew. Before the pages are up it is a failure with "try again" |

`readRange` rejects with that status, and an abort from the viewer is not an error. A picture,
sound or video has no such channel either: when its element fails, the page asks once with `HEAD`
why, shows the row of the table, and repeats nothing by itself, unless the file has moved (section 7).
The viewer's check for scanned pages may keep reading at most its first five pages.

**Covers.** A job after commit renders page 1 at 320 px wide to WebP and stores it as a
derivative, in bucket `files`, outside the quota. The row is written as `pending` with its
key first. It uses the installed `unpdf` 1.6.2 with `@napi-rs/canvas` 0.1.x (MIT, prebuilt;
the range `unpdf` asks for), confined to one file. It is a dependency of the server alone;
`pnpm-workspace.yaml` still ignores it as an *optional* dependency, so that `pdfjs-dist` does not
bring it into the web package. The process read a 126 MB file's cover in 0.19 s with about 120 MB of memory.

Each attempt has a key of its own. Only the one that makes its row `ready` publishes; a later attempt gives the row before
it a negative `spec` and the state `deleting`, so the removal of section 6 takes its object, and an attempt that comes
too late can neither replace nor remove a picture. A list announces, and the route serves, only a `ready` picture of the
`COVER_SPEC` in force, by one condition (`shownCoverSql`).

One job of a Space draws up to 20 covers and asks for the next. An hourly task and the scrub ask for
every PDF in use without one: those from before covers, and those the scrub returned to `pending`. A
cover is shown through the gate of the content and is not logged as a read: a list shows it beside
the title. `has_cover` of an Artifact and `cover_snapshot_id` of a Reading item say whether there is one.

The PDF is untrusted, so it is drawn in a **child process**, one at a time: `node` on one
compiled file, an argument list and no shell, an environment with only `PATH`, `HOME`,
`LANG` and `TMPDIR` (as `pgDumpInvocation` does), the open object as its input and the
picture as its output. It gets no database address, secret or storage path. Canvas memory is
outside the JavaScript heap, so the limit is the system's: `prlimit --data` of 2 GiB around the
child, plus a kill after 30 seconds, 60 seconds of processor time in case the server is gone, and no core dump.
The address space (`--as`) is no measure: Node 24 reserves more than that without using it and does not
start. A worker thread shares the server's memory and environment and
was rejected.

What the PDF may ask pdf.js for is closed by name in `pdfProcess.ts`: evaluated code, font faces of a document, a fetching
worker, XFA, WebAssembly and any address of character maps, standard fonts or colour profiles. Most of it is what pdf.js
does in Node anyway; the pictures of the font check are the same byte for byte. A canvas may have 1 GiB, a
bound of our own because the one of pdf.js does nothing in Node. The server trusts nothing of the answer: it counts the bytes
as they come (4 MiB), and the length in the RIFF header, the chunks and the size in the WebP header must agree with what arrived.

Failure stores `failed` and the list shows an icon. A cover made in the
browser was rejected: a reader could then choose the picture others see.

The runtime image had no fonts, and the Chinese text of a PDF that does not embed its font was missing.
It now installs `fonts-wqy-microhei`, and its build fails without a usable font. In the built
image, as its user and without a network, Latin and Chinese text is drawn. A page
with nothing on it is `failed`: a blank picture does not pass as a cover. So is a PDF that names a
predefined Chinese character map (such as `UniGB-UCS2-H`), whose tables the process does not have.

```text
Reuse / Dependency Check: covers
- Existing repository capability found? No. No code of the server draws a page.
- Existing installed dependency found?  unpdf 1.6.2 reads the PDF and draws on a canvas
  it is given; Node has none.
- Mature external option evaluated?     @napi-rs/canvas 0.1.100 (MIT, prebuilt for glibc and
  musl), the one unpdf asks for. Poppler or MuPDF as a program: another parser for the
  same files, GPL or AGPL.
- Chosen approach:                      unpdf with @napi-rs/canvas, in one file that only the
  child process loads; fonts-wqy-microhei in the image.
- Why: one PDF engine for text, covers and viewer, and no native code in the server's process.
```

## 10. Quota

The plan's proposal holds, with these corrections.

- **Older versions and the recycle bin count.** They occupy space, and otherwise
  neither would ever need clearing.
- **Open ingests count** at the size they reserved.
- **"Once per user" is across Spaces:** usage is the sum over distinct SHA-256 of the
  live versions charged to the person. Two identical files in different Spaces occupy
  two copies and count once.
- **A charge belongs to a version,** so a colleague's new version is theirs. It is always
  set from the charged person's own act: an upload, a link, an addition, or a Source they
  own.
- Covers, extracted text, annotations and notes do not count. Conversation media,
  Activity uploads and Task outputs do not count until they join.

Admission is built ([guide](../modules/files.md#quota-and-disk)). An addition or version made
without an ingest passes the same admission. Commit turns the reservation into a charge. If the
content was already charged to the person the space is given back, but an upload that would fit
only for that reason is still refused at the start, since nothing is known yet. A copy into
another Space is different, because its content is known: while the person is charged for it, its
reservation counts for the disk and not for the quota.

A person over a lowered quota keeps and reads everything and cannot add. The default is an
instance setting, `file_storage_default_quota_bytes`, 1,073,741,824, set on the Operations page
or through `system.instance_settings.update`. `quota_bytes` on the account overrides it.

*The disk* is shared by everyone, so admission also takes one instance-wide transaction
lock and answers 507 `instance_storage_full` unless
`free − Σ (reserved − received over all open ingests) − new size` stays at or above 1 GiB.
Every later reservation step repeats the test. Something else may still fill the disk; a
write that then fails is the 507 of section 7.

Usage crosses Spaces and so do the person's own storage page and its totals. Both are
person-scoped reads: they ignore the browsed Space, cover only versions charged to the
caller, and give a title or place only through that Space's own gate. B5 and section 8 of
`SECURITY_AND_ACCESS_BOUNDARIES.md` name them in the package that adds them (1.1 and 1.2a).

## 11. Backup and restore

Built in 1.2b. How to use it is in
[Backup and Restore](../../docs/BACKUP_AND_RESTORE.md) and
[Operations and Safety](../architecture/OPERATIONS_AND_SAFETY.md); this is the procedure.

An incremental archive (`rainver-backup.v2`) contains `backup_manifest.json` and
`storage.manifest.jsonl` as its first members, then `db/rainver.dump`, `config/`,
`workspaces/`, `artifacts/` and optional `logs/`. The storage manifest has one line per file
under `storage/`: path, size, modification time in nanoseconds, mode, SHA-256 and the time its
bytes were last read. `backup_manifest.json` holds that manifest's own hash, so that one cut
short is noticed. The objects are in `backups/objects/<first two>/<sha256>`.

*Writing* (`backups/service.ts`), under the existing `.backup.lock`:

1. Open one read-only `REPEATABLE READ` transaction, export its snapshot, and run
   `pg_dump --snapshot` with it. In the same transaction read the `available` locations and
   `ready` derivatives. They are exactly those in the dump, whatever commits meanwhile.
2. List `storage/`. In bucket `files` take only the objects read in step 1 and the marker;
   an unfinished upload is not backed up. A location that is absent or has another size already
   fails the backup here, before anything is copied.
3. For a file whose path, size, mode and modification time match the newest readable manifest,
   whose bytes were read less than 30 days ago and not within two seconds of being written, and
   whose object exists with that size, reuse the line. Otherwise copy it to a temporary object
   while hashing, sync, and rename it into place, also over an object that is there.
4. Check that each location of step 1 was captured with its recorded size and hash, by its
   bucket's root. For `files` that is the storage manifest. For `artifacts` it depends on where
   `artifactStorageRoot` is: under `storage/` the manifest, under another archived directory the
   staged copy. Outside all of them the backup does not contain those files; the check skips
   them, and the archive's `warnings` and an operational alert say how many. A missing or
   damaged file that a check covers fails the backup, and no archive is published. A missing
   cover is only a warning, because it can be drawn again.
5. Write, check, sync and publish the archive.

What the check found lost must not stop every later backup. After it has released the lock,
the backup sets `checked_at` to null on those rows (at most a thousand, as many as one scrub looks
at), through the `files` facade and the server's ordinary database connection; the role of
`BACKUP_DATABASE_URL` may only read. The next scrub takes them first and marks what is really
gone as `missing`, and later backups leave it out. The scrub does not judge an original that
nothing has read yet; for those, also when their hash is known from the capture, the backup asks for `file_content_verify` instead. A missing cover
is put first the same way. If this fails, the alert still names the count, and the scrub reaches
the rows in its usual order. More than 10 losses stop the scrub (section 6), so backups then keep
failing until an administrator has looked; that is intended.

*A v1 archive* takes the same path: the same lock, snapshot, choice of files in `files` and
check. Only step 3 differs: it copies the files into the archive's own `storage/`
instead of to `backups/objects/`, and it writes no `storage.manifest.jsonl`.

Nothing removes a stored object while the backup holds the lock (section 6), so copying needs no
time limit. A scheduled or manual backup waits up to 60 seconds for a sweep to release it.

*The lock between containers* (`backups/lock.ts`) is a kernel lock on the open file `.backup.lock`,
taken with the `flock` command, which shares the open file with the server and leaves the lock
to it. The kernel gives it to one holder and frees it when that process is gone, also after a
kill or when the container is made anew. So there is no age, no host name and no takeover to
judge. Taking a lock file over by its age cannot be made safe in Node: whoever finds it stale checks it and
then removes it by name, and in between it may be the next holder's. The file is never removed. If a person
removes or replaces it, the next holder locks another file; the first therefore compares the two before it
publishes an archive and before each deletion of retention or of a stored object, and stops.

Reuse / Dependency Check: the repository already takes `flock` for the host daemon
(`daemonLease.ts`) and the instance lock of the ops scripts. The canonical advisory lock of PostgreSQL ends with its
connection, so a database restart would let a second holder in beside a backup that goes on
copying. npm's `proper-lockfile` judges by age as well, and `fs-ext` is a native addon. Chosen: reuse
`flock`, which the server image has (util-linux is essential in Debian).

*Retention:* the automatic count applies to automatic archives; manual and offline
ones stay until someone deletes them. After that, delete objects that no archive in
`backups/` names, of any kind (`backups/archives.ts`). The job reads every `*.tar.gz` there under the same lock:

| Archive | Names |
| --- | --- |
| Its `backup_manifest.json` says `rainver-backup.v2` | The objects of its `storage.manifest.jsonl` |
| It says `rainver-backup.v1`, also one from before this change | None. It holds its own bytes and never stops the cleanup |
| Neither can be read, the format is unknown, or a v2 manifest is missing or cut short | Unknown: no object is deleted, and an alert names the archive |

Both formats now have their manifests as first members. In an older v1 archive the manifest may
come late, so the job remembers a v1 archive by name, size and modification time in
`backups/objects/self-contained.json` and need not read it again. A temporary object or archive
older than a day is removed. An offline backup prunes nothing itself.

*Restore:* `restore.sh` accepts both formats, with `backup_archive.py` beside `safe_extract.py`.

- The helper unpacks the archive into a staging directory and then decides by `backup_format`:
  a v2 archive must have `storage.manifest.jsonl` and no `storage/`, any other the reverse.
- Objects are looked for in `objects/` beside the archive, or in `--objects DIR`.
- Preflight checks the manifest's own hash, its paths (under `storage/`, relative, normal, unique,
  none inside another), every object's presence, size and hash, and free space for the new tree.
  A failure stops before anything changes.
- `storage` always counts as present in a v2 archive for the `--force` question, also when it names no file:
  the restored `storage/` is then empty. In the existing
  prepare stage its tree is built from the objects beside its target, with mode and time;
  each object is compared once more while it is copied. The unchanged database and directory
  switch follows. Empty directories do not come back.
- After a restore, an ingest that was open has no object. The expiry task ends it, and its
  address answers 404, so the client uploads again.

*Offline script:* `backup.sh` runs the server image's compiled backup command
(`backups/cli.ts`) with the server's mounts and `BACKUP_DATABASE_URL`, as restore already runs its
preflight in that image. It refuses an image that lacks the command.

| Call | Writes |
| --- | --- |
| no option | A v2 archive in `backups/`, beside its objects |
| `--self-contained` | A v1 archive with all bytes, in `backups/` |
| `--output DIR` | Always a v1 archive with all bytes, in `DIR` |

The caller owns the data root, because `--output` writes as the caller; root may only use the
other two forms, which write as the image's user. `BACKUP_ROOT` is followed below `/rainver` and refused elsewhere.

An archive that needs objects is thus never written where they are not. Its final
self-check uses the same helper as restore; an archive that fails it is set aside as
`*.unverified`.

`verify-restore.sh` also checks presence and size of every `available` location under its
bucket's root, and compares hashes with `--content`.

## 12. Interfaces

Schemas go to `packages/protocol/src/fileOperations.ts`. A use is always named as
`FileUseRef = { kind: 'source_item' | 'project_document', id }`.

| Operation | Who | Input and result |
| --- | --- | --- |
| `file.upload.begin` | person | `{ file_name, byte_size, target }` → `{ upload_id, upload_path, chunk_bytes, expires_at }` |
| `file.upload.matches` (query) | person | `{ upload_ids, target }`, at most 100 → per upload or import, readable matches `{ relation: 'same_content' \| 'same_name', use, title, uses, can_version }` |
| `file.upload.commit` | person | `{ upload_id, target, title?, resolution }` → `FileReceipt` |
| `file.upload.cancel` | person | `{ upload_id }` |
| `file.list` (query) | person, Agent | `{ scope: 'mine' \| { project_id }, media?, q?, cursor? }` → `FileEntry[]`, 50 a page |
| `file.get` (query) | person, Agent | `{ file_id }` → `FileEntry` with versions and readable uses |
| `file.import` | Agent, person | `{ from: { url } \| { artifact_id }, target, title? }` → an ingest id, its state and `state_path` |
| `file.add` | person, Agent | `{ file_id, target }` in the same Space → `FileReceipt`; refused when it needs a confirmation (section 6) |
| `file.share.propose` | Agent | `{ file_id, project_id }` → a `file_share` Proposal to add the file to that Project's Reading as `space_shared`; gate class `exposure` |
| `file.copy_to_space` | person | `{ file_id, target_space_id, target }`, the target in a Project → an ingest id, its state and `state_path` |
| `file.use.remove` | person | `{ use }` or `{ file_id }`, every place of it that the person manages → `{ file_id, trashed, purge_after, kept: { kind, label }[] }` |
| `file.restore`, `file.purge` | person | `{ file_id }`; a purge also takes `{ all: true }`, one's recycle bin in this Space, 50 files a call → `{ purged, more }` |
| `file.storage.usage` (query) | person | `{ view: 'files' \| 'recycle_bin', cursor? }` → `FileStorageUsage` |
| `file.storage.accounts` (query), `file.storage.quota.set` | instance admin | per person, below; 50 a page |

```ts
target      = { kind: 'reading', project_id: null }                                          // always private
            | { kind: 'reading', project_id: string, visibility?: 'private' | 'space_shared' }   // default space_shared
            | { kind: 'project_document', project_id: string }                               // always private
resolution  = { kind: 'new_file' } | { kind: 'new_version', use: FileUseRef } | { kind: 'use_existing', use: FileUseRef }
FileReceipt = { file_id, version_id, ordinal, use: FileUseRef, open_path }
FileEntry   = { file_id, title, file_name, media_type, byte_size, version_count, added_at, added_by_user_id,
                origin: { kind, url: string | null, run_id: string | null }, uses: UseLabel[], can_manage }
FileStorageUsage = { quota_bytes, used_bytes, older_versions_bytes, recycle_bin_bytes, reserved_bytes, unfinished_uploads,
                recycle_bin_space_ids: string[], next_cursor,
                files: { file_id, space_id, space_name: string | null, title: string | null, charged_bytes, version_count, media_type: string | null,
                         uses: { kind, label: string | null, open_path: string | null, can_remove }[],
                         trashed_at: string | null, purge_after: string | null, can_restore, can_purge }[] }
StorageAccount = { user_id, display_name, email, quota_bytes, is_default_quota, used_bytes, recycle_bin_bytes, file_count }
```

- A `reading` target accepts PDFs only. A Project document accepts any type. `begin` checks
  the target early; `commit` decides.
- The schemas are strict: `visibility` with `project_id: null` or with a Project document is
  422. A file is therefore added to one's own Reading, or as a Project document, for oneself
  alone. Whoever manages the resulting Source item or
  Artifact may widen it afterwards through its existing access settings
  (`content.access.update`), which no file operation repeats.
- `file_id` is a handle for commands and metadata. It answers only when the caller can
  read some active use of it, or may restore it; otherwise 404.
- On the storage page, a file the person pays for but can no longer read has a null title and
  labels. `charged_bytes` is the file's own size; equal content counts once in the total, so
  rows may add up to more. A purge of everything works in one Space at a time, because one
  transaction cannot take the locks of several Spaces in order; `recycle_bin_space_ids` tells
  the page which. A person who left a Space sees the size of what they pay for there and can
  change nothing. The admin list never contains file names or places.
- **`file.add` and `file.share.propose` are two operations** because a registration has one
  transaction owner (`registrationRules.ts`): one that sometimes writes and sometimes files a
  proposal would be both `direct` and `approval`.
- **`file.copy_to_space`** is person-scoped, because no ordinary operation has authority in
  another Space (B4, ADR 0013). It is `POST /api/v1/me/files/:fileId/copies`, modelled on
  capture relocation and admitted like `POST /api/v1/me/filings` (`PERSON_OPERATIONS`). It
  proves the read in the source Space without oversight and Project write in the target
  Space, both again at commit. Its job `file_space_copy` shares the two lanes, the engine and the
  limits of large link downloads. The ingest and its receipt live in the target Space, where its
  state is read like an upload's.
- An ingest that answers later (`file.import`, `file.copy_to_space`) is read at
  `GET /api/v1/files/uploads/:uploadId`, which after commit returns the `FileReceipt`.
- `file.purge` needs the manage right and a trashed file.
- `file.list` looks at 1,000 files at most for one page. A page can therefore hold fewer than 50
  entries, or none, and still have a `next_cursor`. `file.get` and `file.list` are for a person
  and, in the places of "Agents" below, for an Agent.
- `artifact.document.upload`, its route and `PROJECT_DOCUMENT_MAX_BYTES` are gone (B58). The PhD
  Application page keeps its `projectMaterialFiles` interface and checks in the browser that a
  file is a PDF or Word file. The server takes any type; a `.docx` name on bytes that look like
  a ZIP records the Word type as the document's label.
- Every new `GET` and query gets its row in `personReadCoverage.json` in the package that
  adds it: byte routes and the upload state as `technical`, the storage queries as
  `uncovered` with a reason, `file.list` and `file.get` as `assistant_action`. New
  mutating routes get theirs in `routeInventory.json`, and the row of the removed document
  upload goes.
- Policy actions: `file.write`, `file.read`, `file.remove` and `file.storage.manage` are
  registered. `file.storage.manage` is checked with `isInstanceAdminIn`.

**Agents.** Five actions: `file.list`, `file.get`, `file.import`, `file.add` and
`file.share.propose`. There is no Agent action to remove, restore, purge, copy to another
Space or change a quota. The five actions on annotations and the document's note
([annotation design, 5.5](pdf-annotation-design.md#55-agent-search-and-proof-32)) use the same
`AgentTurns` and name a document by its `file_id`; they have a limit of their own.

- They act as the instructing person intersected with the Agent's own Project scope, and
  charge that person's quota.
- *Own Reading:* only in that person's own personal Assistant turn, by the same check as
  `library.link.save` (`sources/libraryLinks/turn.ts`).
- *A Project:* in that Project's conversation, with the person's Project write access,
  from a `manual` origin, within the five-writes bound. Unattended Runs are refused.
- `file.list` and `file.get` in a shared conversation return only files every person who
  can read that conversation can read. File names are content.
- All five apply the Space's own model egress setting (`sourceVerdict`): with it off nothing
  is listed, written or released, a replayed receipt included.
- The three that write also read the Run's context taint for share, as `library.link.save`
  does, and refuse with `file_restricted_context` when `hasSensitivePluginRead` or
  `holdsRestrictedOrdinarySource` holds. A title is accepted only when the person wrote it.
- `file.import` takes an address only when the person wrote it in the current message, or
  when it is the address of a Source item they can read there. An Agent cannot fetch an
  address it composed.
- What an Agent does on its own never makes a private file readable by people who join the
  Project later. `file.add` therefore applies a use that is private to the person, or a shared one
  when the file is shared with the Project already: at one of its uses every current reader of the
  Project can read the newest version, and nothing but the Project decides who does, so that who
  joins later can too (`sharedForGood`). The item, the capture and its Artifact, or the document, are
  `space_shared` with the level `full`, of no other Project and in no folder of another, no connection
  delivered them, and neither a document nor an original has a further gate of its own, such as the Room of its Run or the
  Sources it restates (`contentAccess/sharedForGood.ts`, which every action asks). Being
  covered (section 6) is not enough, because a private file, a summary or a delivered item of a
  Project that nobody else reads yet is covered. Anything
  else follows the table in section 6 (ADR 0017, exposure). That the Project already holds the
  file is no reason to skip it. `file.import` holds the same of an Artifact and of a Source item
  whose address it takes. The person's own act is judged by section 6 alone, and their shared
  addition always makes, or finds, a place that is shared for good: a private or narrower place
  of theirs does not serve it, even in a Project where they are the only member.
- A write asks for the egress setting once more as its last step and shares the lock of the
  setting until it commits. It does not wait for that lock: writers of the setting take it before
  some Projects and after others, so waiting could close a circle.

*`file.share.propose`* names a private file, so its checks come before anything is stored:

1. The conversation is one that only the instructing person reads (`personAloneConversation`);
   otherwise 409 `file_share_private_conversation`. In a shared conversation the Agent sees
   only files that all its readers can read (above), so it learns no private title there.
2. The person can read the file's newest version in full without oversight, otherwise 404;
   manages a use that shows it, otherwise 403 `file_share_not_yours`, with no Proposal; and
   may write in the Project. The Project is the one of the conversation.
3. A file that is shared with the Project already, by the rule of `file.add` above, is refused with
   409 `file_share_not_needed`; `file.add` does it. A private file of a Project that only this
   person reads is not, so it gets its card.

`file_share` joins `OWNER_ONLY_PROPOSAL_TYPES`, is private, and its `owner_user_id` is the
instructing person. By the existing rules for that list only this person sees the Proposal and
the Run that wrote it; oversight does not. Only this person decides it, directly on the
card; no Agent, bundle or other approver can. The title is the general "Share a file with
<Project>"; the file's own title is in the payload, and the card shows it.

The Proposal pins the version. Its applier runs the addition as that person and makes the
checks of step 2 again under the locks of section 2. A lost right refuses. When a newer
version has arrived, the Proposal is superseded instead of sharing something else.

## 13. Guides each package updates

| Package | Documents |
| --- | --- |
| 1.1 (done; the tus client row comes with 1.4a) | `MODULES.md`, `DATA_AUTHORITY_MATRIX.md`, `SECURITY_AND_ACCESS_BOUNDARIES.md` (byte routes), `DATABASE_AND_TRANSACTIONS.md` (lock order), `REUSE_AND_DEPENDENCY_POLICY.md` index (tus client, `file-type`, `range-parser`), a new `modules/files.md` with its INDEX row and context bundle. In `BOUNDARIES.md`: the new entry of ADR 0041, the B5 exception for `file_storage_accounts`, and in B24 that a file a person imports into a named place is a durable document like a Note, not a raw capture, while anything extracted from it still follows B24 |
| 1.3a (done) | `READER.md` (PDF originals), `ARTIFACTS.md`, `modules/sources.md`, `EXECUTION_MODEL.md` (download lanes, the signal of a job handler), `SOURCE_MATERIAL_PROCESSING.md`, `DATABASE_AND_TRANSACTIONS.md`, B-R3, B11 (one read per ten minutes) |
| 1.3b (done) | `ARTIFACTS.md`, `modules/library.md`, `modules/files.md` (the reads for other modules), `OFFICIAL_OPTIONAL_MODULES.md` (Materials), `EXECUTION_MODEL.md` (the copy's lanes); B4 and section 8 of `SECURITY_AND_ACCESS_BOUNDARIES.md` for the cross-Space copy |
| 1.2a (done) | `OPERATIONS_AND_SAFETY.md` (lifecycle, purge, stop conditions), `modules/files.md`; section 8 of `SECURITY_AND_ACCESS_BOUNDARIES.md` for the person's storage page |
| 1.2b (done) | `OPERATIONS_AND_SAFETY.md`, `docs/BACKUP_AND_RESTORE.md`, `DATABASE_AND_TRANSACTIONS.md` (backup consistency, lock file), `COMMANDS.md`, `modules/files.md` |
| 1.4b (done) | `READER.md` (PDF originals), `ARTIFACTS.md` (content, covers, the page of an upload), `modules/files.md` (covers, serving), `modules/library.md`, `FRONTEND_INFORMATION_ARCHITECTURE.md`, `SECURITY_AND_ACCESS_BOUNDARIES.md` (`media-src`, the cover process), `EXECUTION_MODEL.md` (the lane of the covers), `OFFICIAL_OPTIONAL_MODULES.md` (Materials), `COMMANDS.md`, the reuse index (`@napi-rs/canvas`) |
| 1.4a | `FRONTEND_INFORMATION_ARCHITECTURE.md`, `modules/frontend-layout.md`, `modules/library.md`, the reuse index (tus client) |
| 1.5 | `SYSTEM_ACTIONS.md`, `POLICY_ENFORCEMENT_INVENTORY.md`, `modules/files.md`, and in `SECURITY_AND_ACCESS_BOUNDARIES.md` that `file_share` is an owner-only Proposal |

## 14. Tests

Durable behaviour uses the shared PostgreSQL and a temporary storage root.

| Package | What must be proven |
| --- | --- |
| 1.1 upload | Resume after a cut connection stores identical bytes; wrong offset 409, second writer 423, a writer that lost its lease cannot change acknowledged bytes; excess bytes refused while streaming; a crash between sync and offset loses nothing acknowledged; commit replay returns the same receipt; a 15 MiB body of a wrong type is refused without being read; 412 without the version header; 404 without an offset for another member, another Space and an ended upload |
| 1.1 admission | Two concurrent `begin` calls that only fit alone admit one, by quota for one person and by disk for two people; the instance default changes through the Operations settings and takes effect at once |
| 1.1 content | Commit of known content whose only location is `missing`, and again `damaged`, leaves an `available` copy that opens; ranges (first, middle, suffix, 416, `If-Range`); every type in section 9, with HTML and SVG never served as themselves; the uploader's preview serves only received bytes |
| 1.3a joining | On a database with link PDFs, several captures, an HTML capture after a PDF, Project documents, a missing file and identical bytes in one Space: every entry opens the same bytes as before. **PDFs written by the real materializer for a Custom Source, a Recipe and a goal verify and open in the Reader.** An extraction-worker PDF changed on disk is `damaged`. Two snapshots of one Artifact, and two Artifacts with one path, do not stop the migration; when those two are of different types or record different hashes, `sha256` starts null and both open |
| 1.3a merge | Verification merges two equal originals: the versions and both locations name one blob, and no row is orphaned. One good copy stays, and any that an unjoined Artifact finds by its path; the copy it read stays when the one recorded as good is gone. A new version of one of the files committed meanwhile makes it start again, and a blob without a version is left alone |
| 1.3a routes | The original route, the content route and the export each answer 404 for a version before `first_ordinal`, and for a snapshot whose version belongs to a file the item no longer uses |
| 1.3a revisions | `access_revision` is unchanged by both migrations, and rises for a new version; a retained model context survives the migrations |
| 1.3a refusals | A member who left the Project cannot open a collected PDF through the Artifact route |
| 1.6 migration | On a database as the build before files left it, and on one that later builds wrote to: a capture that was saved since becomes its item's next version, more than 200 objects join in one update, and an item that moves to a Project meanwhile joins there; the three shapes keep their path and open. No Artifact has both, and the constraint refuses it; a save that was under way when the migration began loses its path. A content keeps its best copy, and any that is named by a path, is not read yet or is the last good one. A download that an earlier build began in `artifacts` ends and opens |
| 1.3a downloads | With two downloads that never finish: every ordinary lane still works, no advisory-lock connection is held, a third waits and one person has one. A slow trickle ends by the minimum rate. A link PDF above 5 MiB saves; one collected by a scan does not. An unknown length stops at the quota, keeps the link and leaves no object; `received_bytes` never passes the reservation; the charge goes to the requester, not to someone who joined; an arXiv fallback leaves one ingest at most; a repeated dispatch of a parked job changes nothing. A stopping worker ends a download within seconds and returns the attempt; a lost claim writes nothing more; the next attempt starts at 0 and a shorter body leaves no old bytes; `ingestSettled` runs for `received` and `failed` and not for a commit (1.2a proves `expired`, with its sweep) |
| 1.3b copies | The Project's copy survives the person's deletion and departure; the personal original stays unreadable to members; cross-Space copy only for the holder, only into a writable Project, and refused if either right goes before commit |
| 1.3b identity | After a member added another's Project file for themselves: the owner narrows access and a newer version is fetched, and the member does not read it; the owner can add a version; the owner's removal trashes the owner's file. The same for a Project owner who manages it |
| 1.3b exposure | A PDF one member added privately in a Project cannot be shared there by another member; the owner can; a covered addition needs no question; a new use does not open versions before its first. **An item that all members can read, with a snapshot or an Artifact narrowed to one person, is not covered;** two uses that together reach every reader are. `space_shared` with `project_id: null`, and any `visibility` for a Project document, are 422; a Project document is unreadable to other members until its owner shares it |
| 1.3b facade | `readVersion` returns every use that passes with its stored visibility, none for a summary reader, and none through oversight when it is left out; `readableVersions` gives addresses that open the older version, for a Project document too; an addition of content that nothing has verified and the merge of that content, started together in both orders, never deadlock, and the new file opens |
| 1.3b versions, removal | A new version reaches both uses, and is refused when one use is not the person's to manage or when it is no PDF and one use is Reading; a version added through the Project document moves the item's `raw_artifact_id` and leaves its older text readable; removing one use keeps the file; removing the last, restoring, the address conflict, and the conflict with a newer file of the same item after a later fetch; annotations return with the item; two opposite operations on files with two uses never deadlock |
| 1.2a removal | At each step of an object's removal, a commit of the same content keeps readable bytes; an object in `artifacts` goes with a purge, unless an unjoined Artifact finds it by its path; expiry releases the reservation and leaves no object; covers go with a purge; a registered dependent runs once per file, and its error leaves file, content and quota as they were |
| 1.2a races | **A purge of a file and the verification that merges its content, started together in both orders, never deadlock:** the content stays readable for the file that is left, and no blob or location is orphaned. The same for a purge beside an addition from that file |
| 1.2a stops | Unnamed objects: 101 of 10,000, 2 of 8, and all of 8 (a database restored alone) each remove nothing and alert; with the storage directory empty and unmarked, scrub and sweep change no row; a `missing` object that returns is `available` again |
| 1.2a pages | Quota change takes effect at once; the admin list has no file names; an unreadable paid file shows no title |
| 1.2b writing | Two backups share objects; a file committed or purged during the dump gives an archive that restores; **a backup succeeds with a warning when `ARTIFACT_STORAGE_ROOT` is outside the data root, and fails when a file inside it is missing**; removals wait while a backup runs; an unfinished upload is left out; an unreadable manifest only costs copying; a missing cover warns; **after a backup failed on a lost file and the scrub ran, the next one succeeds, also with a backup role that may only read**; a self-contained backup passes the same cases |
| 1.2b archives | `backup.sh --output DIR` writes an archive that restores on a machine without `backups/objects/`; a lock from another container is respected while that runs and is free once it is stopped or killed; many processes that are killed at random never hold the lock two at a time; restore of v1 and v2; a missing or altered object, or an unsafe manifest path, stops before any change; a backup whose lock file was removed publishes and deletes nothing; retention keeps objects that any archive names, cleans up beside v1 archives, and does nothing when one is unreadable or a v2 manifest is cut short |
| 1.4a, 1.4b | Component tests for batch progress, per-file retry, the final duplicate step and each row of the two viewer tables; browser checks in both themes and on a phone; a local audio and video file plays while uploading behind the real nginx; bytes read for a large PDF; access lost while a document is open; the cover process ends at its memory and time limits and sees no server secret; the font check in the runtime image |
| 1.5 | Each action's refusals: wrong conversation, unattended Run, Agent-composed address, unreadable file, restricted context, model egress off, also on replay; `file.add` never widens access and `file.share.propose` never adds a file and creates no Proposal without the manage right or in a shared conversation; nobody else, oversight and the Agent included, sees or decides the Proposal; a right withdrawn before confirmation refuses, and a newer version supersedes it; list results limited to a shared conversation's readers |

Invariants to pin:

1. No route module opens content except through `serveFile` with an `AuthorizedFileUse`
   (an import-boundary test beside `boundaries.test.ts`).
2. Only `files` writes its tables (the pattern of the `space_objects` writer guard).
3. Every active use lies in its file's Space and holder; no untrashed file is without one;
   no Source item or Artifact has two.
4. Commit answers with the same shape, statements and no file IO for new and known content.
5. No Artifact has both a `file_version_id` and a `storage_path` (a check constraint).
6. Usage equals a fresh sum after any sequence of commit, version, remove, restore, purge.
7. No uploaded byte is ever served with a script-capable type or without the sandbox policy.
8. After every commit the version's content has an `available` location.
9. Every writer takes its locks in the order of section 2 (checked in the facade), and
   `file_versions.blob_id` changes only under its file's lock.
10. `documentKeys` and `versionsShown` are called only by the modules named in the test, and
    no route returns their answer.

## 15. Packages

The plan's five packages stay, with two changes. Existing PDFs join **before** the
lifecycle work, because expiry, usage and the storage page need real uses to act on. The
three largest are divided so that one Run can finish and verify each.

| Order | Package | Delivers | Accepted when |
| --- | --- | --- | --- |
| 1 | 1.1 Storage core | Tables of section 2, object store, use-site registry with grants, `lockForWrite`, ingest and tus route, verification, commit, quota admission, `serveFile`, uploader preview | API tests with a test-registered site pass. Nothing visible changes |
| 2 | 1.3a Existing originals join | Expand migration and start registration, verification with merging, Source and document sites for reading with the option to leave out oversight, all three writers on the store, ranges on existing routes, the stop signal for job handlers, link download on its own lanes | Every existing PDF and document opens as before, and collected PDFs open for the first time; a large link PDF saves |
| 3 | 1.3b Project copies and versions | Commit targets for Reading and Project documents, `file.upload.matches`, `file.list`, `file.get`, `file.add` with the exposure rule, `file.copy_to_space`, versions with the `version` address on the Artifact page, remove, trash, restore; `readVersion`, `readableVersions` and versions only read in `lockForWrite`; the old upload operation is replaced, including on the PhD page | Section 6 holds through the API and the PhD page still uploads and opens |
| 4 | 1.2a Lifecycle and administration | Sweeps and scrub, purge with `registerVersionDependent`, Settings storage page, admin usage and quota | A person can see, free and restore space; the admin can change a quota |
| 5 | 1.2b Incremental backup | ADR 0042, for v1 and v2 archives, and the request for a check after a failure | A second backup adds only changed files, and a restore rehearsal in test mode passes |
| 6 | 1.4b Viewer and covers | Range loading, inline viewers, opening while uploading, covers and drawing lost ones again | A large PDF opens without loading fully; other types preview safely |
| 7 | 1.4a Reading entry and import | First-level Reading, sidebar fix, "add material", batch import, choose an existing file, `file.import` for a person | The plan's import decisions work on desktop and phone in both themes |
| 8 | 1.5 Agent actions | Section 12, Agents, with `file.import` for them and `file.share.propose` with its applier | An Agent imports and adds on request, asks before sharing, and is refused elsewhere |
| 9 | 1.6 Contract | The contract migration of section 5 | `storage_path` is empty for joined rows and no surplus copy is left |

**What 2.1 adds to the facade.** `lockVersionForUse`, `documentKeys` and `versionsShown` have
no caller in step 1, so 2.1 builds them in `files` by the contracts of section 3, as its first
step. The locking behind the first exists from 1.3b. 2.1 needs 1.3b and 1.2a before it, and
no other change to the store. Its tests cover the shared lock against a removal, a new version,
a purge and a changed permission.

1.6 was to wait for a published release with 1.3a. Section 5 says why it does not have to.

1.2b depends only on 1.1; the shared lock helper exists from 1.2a. 1.4a and 1.4b
touch different components and may swap.

## 16. Open product points

None blocks a package. Each has a conservative default already designed. The first group
changes something the plan promised, so the owner must hear it.

**Defaults that differ from the plan**

| Point | What the plan says | Default here | Recommendation |
| --- | --- | --- | --- |
| What the quota counts | Only stored originals, each content once per person | Older versions, the recycle bin and unfinished uploads count as well | Keep it; otherwise neither history nor the recycle bin would ever need clearing |
| A personal place for a file that is not a PDF | Any file type is accepted; images, text, audio and video open inline | Reading takes PDFs only. Other types are accepted, and open inline, as **Project documents** (1.3b and 1.4b). A person without a Project has no place for them, and Reading answers `file_type_not_allowed` | Decide after this round where personal files appear. It needs one more use kind and a page to show it, and no change to the store |
| PDFs collected by a Source on a schedule | No fixed size limit for link-saved PDFs | They keep the Space's download limit, 5 MiB by default. A link a person saves has none | Keep it; it bounds unattended use |
| Very large or very slow links | The same | 2 hours in total and at least 8 MiB in five minutes, two downloads at once in the instance | Keep it; the person can download such a file and upload it |
| Text of a PDF above 100 MiB | A PDF of any size can be worked on with an Agent | It can be read and annotated; its text is not extracted | Keep it until extraction reads by range |

**Points the plan leaves open**

| Point | Default here | Recommendation |
| --- | --- | --- |
| Someone who leaves a Project still pays for the files they added there | The charge stays | Let a Project owner take over the charge when a member leaves |
| Copying from a team Project to one's own Reading in another Space | Not offered | Add later under the Space's existing copy-out setting |
| Copying another member's Project file to one's own Reading in the same Space | Refused, also through a private copy inside a Project; it is read in the Project | Keep; a private copy would outlive the member's access |
| Another member's file that somebody added in the Project for themselves | Their copy keeps the version it was made from when the owner narrows access later. They may add it as a private document to another Project they write to | Keep; a full reader could save and upload it anyway |
| A saved link shown at two places of one Project | Each place keeps its own file, so a version fetched for one does not appear at the other | Keep; otherwise a fetch would decide who reads it |
| One person's file at a private and a shared place | A version they upload to either appears at both | Keep; the page names every place the person can open before they choose the new version |
| Deleting one old version | Not offered; the whole file only | Add to the storage page if versions prove to take much space |
| Agent imports of addresses the Agent found | Refused | Keep until there is a demonstrated need |
| An Agent sharing a private file with a Project | The person confirms on a card | Keep; ADR 0017 requires it |
| The gate is planned anew for every range (section 3): about 50 ms each, so page 1 of a large file comes about a second later than without | Nothing is kept or cached | Enough for now. Next would be the rules for the Artifact's own access and for a capture's origin, about 50 kB of SQL each, in the access module |
| Whoever may view a type that opens in the page can save its bytes; `exportable` only decides the download that is offered | The same | Keep, and do not present "not exportable" as protection. Real protection would mean not sending the file |
| A PDF that names a predefined Chinese character map (`UniGB-UCS2-H`) has an icon in place of a cover; the viewer shows it | The icon | Ship the character maps of pdf.js to the drawing process, as files that it may read, and raise `COVER_SPEC` |

## 17. Not verified

- The PDFs of all measurements were synthetic. Those of the table in section 9 ran on Node 25, outside
  the repository; 1.4b measured the nested one again in Chromium, not one with a flat page tree.
- The cost of the gate (section 3) was measured with few rows, on a test PostgreSQL and with the server in the same process, not
  over a network or under load. That of a refusal was not measured.
- What the drawing process asks for was watched at Node's own functions (files, connections, names, processes, workers).
  What native code does by itself, such as looking for fonts, was not traced.
- The viewers were not run in Firefox or WebKit, on a real phone or with a screen reader.
- The backfill SQL was not run on a copy of a real database. The trigger, the partial unique
  index and a dump from an exported snapshot were tried on PostgreSQL 18 with small tables.
- The lock order was compared with the code of `lockSourceRetrievalRelease` and the writers
  named here, not run. The merge, purge and addition races of section 14 are its proof.
- How long hashing the existing originals takes was not measured.
