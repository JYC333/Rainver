# Reading, File Storage And PDF Annotation Plan

Direction agreed with the product owner on 2026-12-24. This plan holds the
confirmed product decisions, the work packages and their status. It is the
shared brief for every implementation and review Run of this work. Current
behaviour stays in the architecture and module guides; each work package
updates those guides with its change and this plan keeps only what remains.

A decision listed under **Confirmed decisions** is settled: implement it, do
not reopen it. A point listed under **Engineering questions** is for the
technical design of its work package to resolve and record.

Step 1 is designed in [File Storage Design](file-storage-design.md), with the
decisions in [ADR 0041](../decisions/0041-shared-file-authority.md) and
[ADR 0042](../decisions/0042-incremental-file-backup.md).

## Goal

Reading becomes the system-wide reading centre. Any PDF, of any size the
person's storage allows, can be added, read in one shared viewer, annotated,
turned into notes and worked on with an Agent. Underneath, files become one
shared object with one rule set — without Rainver becoming a file drive.

## Confirmed decisions

### Positioning and navigation

- Reading is a first-level navigation item beside Information and Knowledge.
  Source settings stay in Information. Project reading is the Project-scoped
  view of the same Reading. Space scope follows the existing All Spaces rule.
- There is no independent first-level Files entry. A general file service sits
  underneath and each module manages its own files.
- One PDF viewer everywhere. It opens in normal reading; immersive mode is a
  manual toggle, never automatic.
- PDFs that arrive as conversation attachments or Task outputs do not enter
  Reading on their own. The person adds them with an explicit "add to Reading".
- The sidebar defect is fixed in step 1: opening Reading today replaces the
  whole Information sidebar and Source settings disappears.

### Import

- Reading and Project reading both carry a permanent "add material" entry:
  local upload (multi-select and drag-and-drop), paste a link, or choose a file
  Rainver already holds.
- Global or personal additions default to private. Additions made in Project
  reading default to shared with the Project and can be switched to private.
  The dialog shows ownership and visibility while adding.
- Batch import shows per-file progress and per-file retry. Duplicate and
  same-name files are resolved together at the end, not one interrupt per file.
- The title defaults to the file name and is editable. An imported PDF lands in
  "all material", not automatically in the to-read list.
- Compression is not part of the first version.

### Storage and capacity

- No fixed per-file size limit, for local uploads and link-saved PDFs alike.
- Each user has a total storage quota, default 1 GB, adjustable by the instance
  admin. Used space is shown; an upload that will not fit is refused before it
  starts.
- Upload is chunked and resumable. Reading is on demand (byte ranges), never a
  whole file held in memory.
- Quota accounting: only stored file originals count; a file added to a Project
  counts toward the person who added it; the same content counts once per user.
  Annotations, notes, extracted text and covers do not count. Confirmed in the
  [storage design](file-storage-design.md#10-quota), which adds that older
  versions, the recycle bin and unfinished uploads count. That and the other places
  where the design differs from this plan await the owner's word under
  [Open product points](file-storage-design.md#16-open-product-points).

### Ownership, versions and deletion

- Sharing your PDF to a Project gives the Project its own retained copy,
  deduplicated by content underneath. Private annotations are not shared.
- Multiple versions: same name with different content asks "new version or
  independent file". The latest version opens by default; history is kept.
- Multiple references: removing one use only unlinks. Removing the last use
  moves the file to a recycle bin, from which it can be restored. Annotations go
  with the file and return with it. Formal notes are always kept.

### General file storage — scope of this round

Base: file and version identity, content deduplication, multiple references,
recycle bin, per-user quota, chunked resumable upload, range reads. In addition:

1. Any file type is accepted.
2. A file can be opened while it is still uploading.
3. Safe download: the served type comes from the content, and the browser can
   never execute an uploaded file in Rainver's origin.
4. The storage backend is swappable. Only local disk is implemented; the
   interface must allow object storage later.
5. Orphan cleanup, recycle-bin expiry, and an admin view of per-user usage with
   quota adjustment.
6. Incremental backup (today's backup script tars everything in full each run).
7. Agent-callable file actions: list, read information, import, add to Reading
   or to a Project.
8. A storage usage page in Settings: files by size, where each is used, delete,
   empty the recycle bin.
9. File provenance from day one: who uploaded it, which link it came from, or
   which Run produced it.
10. Images, text, audio and video are viewable inline.
11. The Reading list shows a PDF cover thumbnail (first page).

Conversation images, Activity uploads and Task outputs are **not** migrated in
this round, and the quota counts only files in the new store. Existing
link-saved Library PDFs and PDFs uploaded through the PhD Application package
join the new file system and their existing entries keep working.

### Final form and storage principles

"Files are one shared underlying object, but Rainver is not a drive." One rule
set for all files, with legacy stores merging in later. Content may eventually
live on the server, as a device offline copy, or only on the person's own
computer, while progress, annotations and notes always sync through the server.
Never: a folder-sync drive, an independent Files entry, multi-user office
editing, external share links.

Two principles are built in now and must hold in every work package:

- **File identity is separate from storage location.** The data model supports
  several locations per content; only the server location is implemented.
- **The storage layer holds no permissions.** The place that uses a file decides
  who can read it. No route may serve bytes on the strength of a storage id
  alone.

### Annotations

- Rainver builds its own annotation engine, informed by Zotero and other
  open-source implementations. PDF.js's built-in annotation editor is not used.
  PDF.js stays for rendering, zoom, find and text selection.
- Zotero's reader is AGPL-3.0: its approach may be studied, its code is never
  copied. Code may be ported only from permissively licensed projects (for
  example the MIT `react-pdf-highlighter` family), with attribution recorded as
  the reuse policy requires.
- Survey the known pitfalls of existing implementations **before** the data
  format is fixed: rotated or cropped page coordinates, text-layer misalignment,
  two-column and cross-page selection, select-versus-scroll on touch devices,
  re-anchoring across versions.
- Each annotation stores the page index, rectangles in PDF page coordinates, the
  selected text and a sort position. It is bound to a file version, stored apart
  from the PDF and drawn on an overlay layer.
- First version: highlight (fixed colours), text comment, area (box) selection,
  bookmark, document note, automatic restore of the reading position. Not in the
  first version: handwriting, stamps, two-page view, typing onto the PDF.
- Text selection in the first version uses the browser's native selection
  converted to page rectangles. Character-level selection comes later only if
  two-column papers prove inadequate. A prototype is checked on two-column
  papers and on a phone.
- Annotations are private by default. Each can be made visible to Project
  members, who can comment on it; this reuses the existing Reader visibility and
  comment threads.
- Existing annotations on a text version stay on the text version and appear in
  the same reading notes. Nothing is converted automatically. Annotations are
  not migrated to a new file version; the viewer shows "N annotations on earlier
  versions".

### Annotations and notes

- Annotations aggregate automatically into a "reading notes" view in Notes,
  grouped per document. A formal note is created only when the person starts
  writing or organising. All versions of a document share one reading note.
- Putting an annotation into a note inserts a reference by default (quote,
  source, page, jump back). It can be converted to plain text.
- Deleting an annotation does not affect references already in notes.
- Sharing a note: an excerpt is hidden by default from a reader who cannot read
  the original. Someone entitled to share the original may choose to share the
  excerpt; that never grants access to the whole PDF.
- A reference converted to plain text becomes ordinary text if the person may
  share the original; otherwise it keeps a source marker and is hidden by
  default when shared. This prevents accidental leaks only.
- This requires changing the current rule (`sourceLineageReadable` in
  `server/src/modules/retrieval/sourcePolicy.ts`: one unreadable lineage Source
  withholds the whole note body) so that only reader-inserted references are
  hidden. Passages an AI rewrote keep the whole-note rule.

### Agent

- Selected text: explain, translate, summarise, free question. Box selection:
  explain, free question — it sends an image of the region re-rendered from the
  PDF original (not a screenshot), the text inside the region, and source and
  page. Whole document: summary and Q&A, with text extracted only then.
- A selection question sends only the selection and the page context it needs.
  The person sees what is sent. Resource permissions and the Space's model
  egress switch apply.
- Answers appear in the right panel and are saved only when the person chooses
  "save as annotation" or "add to note", marked as AI-generated. Answers cite
  page numbers that jump back.
- Default responder: the person's personal assistant with its current model,
  switchable in the panel. If the model cannot read images, only the region's
  text is sent and the person is told.
- On an explicit request an Agent may import material, read and add
  annotations, and organise notes. It never annotates on its own initiative.
- Not in the first version: OCR of scanned PDFs, automatic highlighting.

### Search

Library search covers titles, annotations, notes and PDFs whose text has
already been extracted. "Extract text so it can be searched" is offered for one
file or a batch.

## Not in this plan

E-ink mode, compression, device offline copies (backlog G08 needs its own
architecture decision), purely local file management, an object-storage
implementation, EPUB or Office preview, team quota, one-click export,
email-attachment import, virus scanning, sending PDFs in conversations, Zotero
integration, a paper-management application, exporting an annotated PDF,
favourites, tags and collections, automatic title and author recognition,
mobile share-sheet import.

## Work packages

Each package is delivered by one implementation Run, reviewed independently,
then gated by the coordinator. A package starts from the saved result of the
one before it. Rows are in delivery order: existing PDFs join before the
lifecycle work, and three packages are divided so that one Run can finish each.
Scope, acceptance and tests per package are in the
[storage design](file-storage-design.md#15-packages).

| # | Package | Status |
| --- | --- | --- |
| 1.0 | Step 1 technical design: [design](file-storage-design.md), [ADR 0041](../decisions/0041-shared-file-authority.md), [ADR 0042](../decisions/0042-incremental-file-backup.md) | Done: reviewed independently twice, findings closed |
| 1.1 | Storage core (server): identity, versions, locations, uses, provenance, dedup, resumable upload, range serving, safe download, quota admission: [guide](../modules/files.md) | Done: reviewed independently twice, no blocking finding; the small follow-ups of the second pass are fixed together with 1.3a |
| 1.3a | Existing link-saved PDFs and Project documents join the store; range reads on their routes; link downloads without the old caps | Done: reviewed independently twice, no blocking finding; the follow-ups of the second pass are fixed together with 1.2a |
| 1.3b | Project copies with deduplication, versions, removal, recycle bin and restore; Project documents accept any type and size: [guide](../modules/files.md#projects-and-other-places) | Done: reviewed independently twice, the blocking finding closed and checked again; the follow-ups of the second pass are fixed together with 1.2b |
| 1.2a | Lifecycle and administration: orphan cleanup, recycle-bin expiry, admin usage and quota, Settings storage usage page | Done: reviewed independently three times, every finding closed and checked |
| 1.2b | Incremental backup and restore: [ADR 0042](../decisions/0042-incremental-file-backup.md) | Done: reviewed independently twice, the blocking finding (two holders of the backup lock) closed by a kernel lock and checked again; the small follow-ups of the second pass are fixed together with 1.4b |
| 1.4b | Viewer range loading, inline viewers, open while uploading, cover thumbnails | Done: reviewed independently, the twelve findings of the first pass closed and checked; a second pass over the fixes runs beside 1.4a, which fixes its small follow-ups |
| 1.4a | Reading as first-level navigation, sidebar fix, permanent "add material", batch import | Done: reviewed independently, the three blocking findings (who an imported Artifact is shown to, lock order, a failed comparison read as none) and the smaller ones closed and checked; a second pass over the fixes runs beside 1.5, which fixes its small follow-ups |
| 1.5 | Agent-callable file actions | Done: both review passes are closed. The third look added that sharing for good is decided in one place, with the folder and every gate of an Artifact, that no title is taken from a link in full-width letters, and that a Run hears what it has read before what its turn has left |
| 1.6 | Contract migration: clears the old storage path of joined originals and keeps one copy of equal ones; [why it did not have to wait](file-storage-design.md#5-existing-originals-join) for a published release with 1.3a | Done: reviewed independently, no blocking finding; the review's corrections to the guides are made, and what it says of a lost copy and of a deadlock during the update is described there as accepted |
| 2.0 | Annotation [pitfall survey](pdf-annotation-survey.md), data format and technical design, selection prototype: [design](pdf-annotation-design.md), [ADR 0043](../decisions/0043-file-version-annotations.md) | Done: reviewed independently twice, findings closed; the measurements of 2.2a and the code review of 2.1 check what was only read |
| 2.1 | Annotation backend: file-version target, reading position, bookmarks, document note, visibility and comments | Done: reviewed independently twice, no blocking finding in the package itself; its smaller findings and the one about refused addresses are fixed, and the second pass found them closed |
| 2.2a | Annotation engine in the viewer: first the [measurements in Rainver's own viewer](pdf-annotation-design.md#101-first-step-of-22a-the-measurements-in-rainvers-viewer), then selection, overlay, highlight, comment, panel, sharing, position restore | Done: the measurements passed in three browsers; reviewed independently five times. The blocking findings (locks across Spaces, and a reading place that counted as reached before the pages stood there) are fixed and the last pass found them closed; that pass left two small notes on the reading place, fixed after it and covered by tests, not reviewed again |
| 2.2b | Annotation tools and touch: area selection, bookmark, document note, immersive toggle, earlier-version notice, touch layout | Done: reviewed independently twice, no blocking finding; the findings of both are fixed. The last small ones were fixed after the second pass and are covered by tests, not reviewed again |
| 3.1 | Reading notes view, note references, plain-text conversion, sharing rule | Done: reviewed independently three times; every blocking finding (locks across Spaces, who may share a quote) is fixed and the last pass found them closed |
| 3.2 | Reader Agent panel, Agent annotation and note actions, Library search and extract-for-search: [design](pdf-annotation-design.md#55-agent-search-and-proof-32) | Done: reviewed independently, server and web, three times. The blocking findings on what stays of a question and who sees it are fixed, and the last pass found the job that forgets a question closed. The last non-blocking notes of the second pass (the snapshot of what was sent, jobs of a withheld Run, links in an answer, the mark of a failed proof) were fixed after it and are covered by tests, not reviewed again |

## Engineering questions

Resolved by the design of the package named, and recorded there.

- **1.0** Resolved in the [storage design](file-storage-design.md):
  [how existing originals join](file-storage-design.md#5-existing-originals-join)
  (registered in place, two-step migration),
  [the upload protocol](file-storage-design.md#7-upload) (tus core),
  [quota and concurrent uploads](file-storage-design.md#10-quota),
  [incremental backup](file-storage-design.md#11-backup-and-restore), and the two
  ADRs. Product points that need the owner's word are listed under
  [Open product points](file-storage-design.md#16-open-product-points).
- **2.0** Resolved in the [annotation design](pdf-annotation-design.md):
  [one table with a file-version target](pdf-annotation-design.md#3-tables),
  where existing document targets and text anchors stay as they are, and
  [native selection is adequate](pdf-annotation-design.md#61-is-native-selection-good-enough)
  for the first version, to be
  [confirmed in Rainver's own viewer](pdf-annotation-design.md#101-first-step-of-22a-the-measurements-in-rainvers-viewer)
  as the first step of 2.2. Product points are under
  [Open product points](pdf-annotation-design.md#11-open-product-points).
- **3.1** The note-sharing rule change must not make any original readable to
  someone who could not read it before.
- **3.2** Resolved: the runtime reports whether it takes images
  (`prompt_capabilities.image`). When it does not say so, only the words of the
  area are sent, and the panel says that before sending.

## Rules for every Run on this plan

- Follow `AGENTS.md` / `CLAUDE.md`: read the index, the smallest relevant
  context bundle, `BOUNDARIES.md`, the reuse policy before substantial new
  behaviour, and the testing strategy before changing tests. Record the short
  Reuse / Dependency Check in the change description.
- Author schema in Drizzle and generate migrations with the documented command.
  Migrations are append-only and must stay readable by the previous build.
- Durable behaviour tests run on real PostgreSQL. Run the affected tests from
  the owning package and report exactly what ran and what did not.
- Update the affected architecture and module guides and the status table above
  in the same change. Describe current behaviour only.
- Frontend work follows the UI style guide, reuses shared controls and theme
  tokens, and is checked in its parent surface in both themes.
- Save work as private commits on the Run's own branch. Never push, merge, move
  a shared ref, deploy, or reset data.
- Stay inside the package. Anything discovered outside it is reported, not
  fixed.
