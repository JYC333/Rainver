# ADR 0041 — Shared file authority

Date: 2026-12-24

Status: accepted and implemented; see [the files module](../modules/files.md).
Column-level contracts and the rollout are in the
[file storage design](../plans/file-storage-design.md), whose packages belong to the
[reading, files and annotation plan](../plans/reading-files-annotation-plan.md).

## Context

Rainver keeps original files in separate stores with separate rules. A
link-saved PDF is a `source_snapshots` row whose Artifact carries a
`storage_path` (`sources/extractionWorker.ts`). An uploaded Project document is
an Artifact written by a base64 operation capped at 10 MiB
(`artifacts/documentUpload.ts`). Conversation images, Activity uploads and Run
outputs each have their own path. None knows about identical content, another
use of the same file, versions, a person's total storage or deletion.

The plan's product decisions require one shared object with versions, several
uses, a recycle bin and a per-person quota, and two principles: identity is
separate from location, and the storage layer holds no permissions.

## Decision

### 1. One module owns files

A new server module, `files`, owns file identity, versions, content, locations,
uses, ingest sessions, derivatives and storage accounts, and is the only writer
of their tables. Other modules call its facade inside their own transactions.
`files` never imports a module that uses files; those register with it.

### 2. Identity, content and location are three things

- A **file** belongs to exactly one holder: a person or a Project, in one Space.
- A **version** is immutable, belongs to one file and names one content.
- A **content** (blob) is identified by the SHA-256 of its bytes within one Space.
- A **location** says where a content's bytes are. A content may have several.
  Only the server's disk is implemented.

Location keys are random. A content hash is never a key, an address or an
input that can stand in for bytes.

### 3. The use-site decides who may read

A **use** connects one file to the object that shows it. Uses are typed rows
with real foreign keys, not a polymorphic link. Each kind has one code-registered
site, owned by the module of that object, which answers read, manage, attach,
detach, restore and new-version questions with that module's existing gates.

Files, versions, contents and locations carry no visibility, access level or
grant. No route returns bytes for a file, version, content or location id. A byte
route names a use, the use's site authorizes the person for every request, and
only that answer can open content. The person who is uploading is the one reader
of an unfinished upload.

A site answers for one exact version and only when the person may read it in full. Other
modules that attach something to a version, such as annotations, ask the same question
through the facade, hold the answer with shared locks while they write, and register what a
purge must remove. They never read the tables of `files`.

### 4. A Project gets its own file

Adding a person's file to a Project creates a new file held by the Project whose
version names the same content. It therefore survives the person's deletion and
departure, while the bytes are stored once within a Space. All uses of one file
stay within its holder. A use shows the version it was made from and later ones.

Later versions reach every use, so within a Project a file has several uses only when all are one
person's own and none is fetched by the server. Whoever else adds it, a Project owner included,
gets a file of their own on the same content. Nobody then reads a version that its owner kept
from them, or keeps the owner from changing or removing their file.

Whether an addition exposes something is judged by who can read it before and after,
never by who holds the file: a Project may hold a file one member added privately. Every
reader of the Project must already be able to read that very version, its capture and its
Artifact, not only the Source item. Only an addition to a Project's Reading can be shared
at once; one to a person's own Reading or as a Project document is private to that person.
A person may widen access only to a file whose use they manage. An Agent never
widens it; it proposes in a conversation only that person reads, and only that person sees
the proposal and confirms ([ADR 0017](0017-authorization-by-cost-not-authorship.md)).

### 5. Deduplication never crosses a Space and never shows

Contents are unique per Space, so no lookup, constraint or timing in one Space
depends on another. Within a Space:

- every byte is always transferred; a client's hash never skips an upload;
- the server never says that content already existed, except for files the
  person can already read in the place they are adding to;
- commit does the same database work in both cases and touches no file;
- an upload is bound to known content only while a good copy of that content exists;
  otherwise its own bytes become the good copy;
- derived output (a cover) is made per version, so its speed reveals nothing.

Copying a person's own file from their Personal Space into a Project they may
write in another Space is a new enumerated exception to B4. It copies bytes into
the target Space and grants no later access in either direction. It follows the
existing rule that a person's own content may leave
([ADR 0013](0013-personal-team-content-boundary.md) decision 9), as its own
person-scoped operation that no Agent has. The opposite direction is not offered.

### 6. Existing originals are registered in place

A migration records an identity for every stored PDF original and Project
document and points their Artifacts at it. No bytes move. The Artifact's
`file_version_id` becomes the only authority for its body. The previous build still reads
`storage_path` during that update, so a later migration clears the column for these rows and
forbids both being set (B58, B59). It may run only where every build that can still serve
reads these rows through the version. Joining and
clearing do not count as a change of the body, so they end no retained model
context. Recorded hashes are trusted only where they are known to be of the bytes and
everything that names the same path agrees. An original that cannot be placed, because two
Spaces or two items name it or its removal had begun, keeps being read by its path.

`source_snapshots` stays the authority for what was captured, when, and which
capture is current. A file version adds identity and bytes to a capture. It does
not decide currency for a Source item.

### 7. Removal, recycle bin and purge

Removing one use unlinks it. Removing the last one puts the file in the recycle
bin for 30 days, the period Room conversations already use. Restore returns the
uses that were removed with it. Expiry or an explicit "empty" **purges**: the
bytes and content hash go, and the file, version and use rows stay as tombstones.
No foreign key into these tables cascades. The bytes leave the disk at least 24 hours
later, in a step that locks the content again, so a new upload of the same content
cannot lose its bytes. Automatic cleanup stops instead of deleting when the storage
looks unmounted or the database looks older than its files.
Purging a person's own bytes is a product action and is not the legal hard delete
of [Operations and Safety](../architecture/OPERATIONS_AND_SAFETY.md).

### 8. Quota

Every version is charged to the person who added it. Usage is computed from the
rows, never kept as a counter: distinct content per person across Spaces,
including older versions and the recycle bin, plus reservations of open ingests.
Annotations, notes, extracted text and covers are free. Admission locks one row
per person, so concurrent uploads cannot pass together, and one instance-wide lock for
the disk. The account row has no Space, which B5 must name as an exception. A person can
learn from their own total that bytes they hold equal bytes they added earlier; that is
the meaning of counting content once and reveals nobody else's act.

### 9. Transfer

Uploads use the tus 1.0.0 core protocol with `tus-js-client` in the browser and
two server verbs implemented here. Server-side downloads, copies and Run outputs
enter through the same ingest and commit. Fixed per-file limits are removed;
quota and free disk space bound them. A large link is downloaded on lanes of its own,
with a total time and a minimum rate, so it cannot hold up other work. Collection on a
schedule keeps the Space's download limit. Reads are HTTP byte ranges streamed from
the backend.

### 10. A stored file never executes

The served type comes from the bytes. Only a closed list of types is shown
inline. HTML, SVG and XML are served only as plain text, and anything unknown is a
download. Every byte response carries `nosniff` and a sandboxing
Content-Security-Policy. The server draws a cover from an untrusted PDF only in a
separate, limited process without secrets.

## Alternatives rejected

- **Move existing bytes into the new layout.** It needs file IO during an update,
  temporarily doubles disk use, and breaks the build still serving, for no user
  benefit. A location records the old place just as well.
- **Instance-wide deduplication.** It saves disk between Spaces and turns presence
  and timing into a cross-Space signal, against B4 and B5.
- **Content-addressed storage keys.** The path would reveal content, and finishing
  a duplicate upload would take a different path from a new one.
- **A permission on the file.** Two gates for one document drift; the narrower
  one is eventually forgotten.
- **Uses derived from each module's own columns.** A removed use has to be
  remembered in order to be restored, and "last use" would become a query over
  every module.
- **A stored usage counter.** It drifts after a crash or purge. A person has few
  enough versions to add up.
- **`@tus/server`.** It works in this shell (prototyped), but its store, locking
  and expiry would all be replaced by ours, and its responses bypass the gateway
  hooks that set no-store and the request id. Details are in the design.

## Consequences

- Content shared by two people in a Space is charged to both and stored once.
- Two people in different Spaces with the same file store it twice.
- Once the column is cleared, a build that reads originals by their path can no longer be
  brought back over the same database. Going back takes the dump from before the update.
- The column was cleared (migration 0049) without a published release in between: an instance on
  the published build passes migrations for which the applications are stopped, and the one
  instance on a build from between already read through the version
  ([why that is enough](../plans/file-storage-design.md#5-existing-originals-join)).
- Conversation media, Activity uploads and Task outputs join later by adding a
  use kind and a registration, not a second store.

## What must change with the implementation

`BOUNDARIES.md` already has B71 for sections 3 and 5, the storage account in B5 and the
imported file in B24, one record for one reading in B11, the cross-Space copy in B4 and
file-backed Artifacts in B-R3. The guides each package updates are listed in the design.
