# PDF Annotation Design

Technical design for step 2 of the
[Reading, File Storage And PDF Annotation Plan](reading-files-annotation-plan.md)
(work package 2.0). The evidence is in the
[pitfall survey](pdf-annotation-survey.md); the decision to extend the existing
Reader tables is in [ADR 0043](../decisions/0043-file-version-annotations.md).
Nothing here is built yet. Each package moves what it builds into the owning
guides and removes it from here.

## 1. What the code does today

Read from the code on 2026-12-24.

- `reader_annotations` (`server/src/db/schema/sources.ts`) names its document by
  `document_type` and `document_id` without a foreign key. It accepts
  `source_item`, `source_snapshot`, `research_report` and `research_notebook`.
  `quote_text` and `anchor_json` are required, and there is no revision column.
- `reader_comment_threads` and `reader_comments` hang off an annotation id, so
  they do not depend on the kind of document.
- `assertDocumentReadable` (`reader/repository.ts`) is the one document gate. It
  returns the document's Project, visibility and access level.
  `lockReaderWriteTarget` (`reader/writeAuthority.ts`) locks a document and
  repeats the gate for writers. Both refuse an unknown document type with 400.
- A listed annotation needs two answers: the document gate, and the annotation's
  own `contentReadSql("reader_annotation", …)`.
- **Visibility is limited to the document's only at creation**
  (`annotationVisibility`). A later change goes through `content.access.update`
  (`contentAccess/service.ts` `updatePolicy`), which has no such limit and lets a
  caller clear the annotation's Project. The document gate still hides the
  annotation from anyone who cannot read the document.
- **That service is a second writer of the table.** `updatePolicy` locks the
  annotation row itself and writes its `visibility`, `access_level` and
  `project_id`. A Space owner or admin may manage any annotation there, and none of
  the service's entrances asks the Reader's document gate.
- `updateAnnotation` is for the author only, and the last write wins.
  `listAnnotations` returns everything, ordered by creation time.
- `reader_positions` requires a content hash and a structure hash. Its writer is a
  Job, because it reads the document's body. The operation answers 202 before
  anything looks at the document type; `reader.annotation.range.replace` does too.
- `ReaderDocumentTypeSchema` (`packages/protocol/src/reader.ts`) is one list shared by
  creation, ranges, the position Job, the document note and every write receipt.
- `WITHHELD_READER_DOCUMENTS` (`reader/personReads.ts`) names the document types whose
  Reader data a personal Assistant's model may not receive. It is a list of refusals,
  so a new document type is **released** until it is added.
- `reader/operations.ts` `classifyError` reduces a 400, 409 or 422 `HttpError` to its
  status. Only a thrown `OperationRefusal` keeps its code and message.
- Each Reader operation calls `lockReaderWriteTarget` twice in one transaction: in
  `authorize`, and again in the repository method that writes.
- `reader_document_notes` ties one person and one document to a canonical private
  Note. The unique index includes the document type, so an item and its snapshot
  can each have a note. Nothing forbids several bindings that name one Note.
- An annotation reaches a model only when its lineage is proven.
  `retrieval/objectSourceConnections.ts` gives every document type except a
  notebook and a proven `source_item` no lineage, and withholds it.
- `PdfViewer` (`apps/web/src/components/pdf/PdfViewer.tsx`) draws every page on
  white in both themes. No caller uses its `onTextSelection`. A retry rebuilds the
  pdf.js viewer inside the same component.
- `ReaderWorkspace` already has a manual focus mode (shortcut `f`) that hides the
  application's chrome through `data-reader-focus`.

## 2. The anchor

### 2.1 Format

```ts
type PdfRect = [x1: number, y1: number, x2: number, y2: number]

interface PdfAnchorV1 {
  format: 'pdf_anchor'
  schema_version: 1
  target: 'text' | 'area' | 'page'
  parts: Array<{
    page_index: number                // zero-based; the identity of the page
    page_label: string | null         // at most 64 units; display and citation only
    page_box: { view: PdfRect; rotate: 0 | 90 | 180 | 270; user_unit: number }
    rects: PdfRect[]                  // one per line, in text order
    text_range: { start: number; end: number } | null   // UTF-16, in the page text
    near_offset: number | null        // areas only: the closest text item's start
  }>
  quote: { exact: string; prefix: string; suffix: string } | null
  text_source: { engine: 'pdfjs'; version: string; normalizer: 'pdf_page_text_v1' } | null
}
```

| `target` | `parts` | `rects` | `text_range` | `near_offset` | `quote`, `text_source` |
| --- | --- | --- | --- | --- | --- |
| `text` | 1, or 2 consecutive pages | 1 or more | required | null | required |
| `area` | 1 | exactly 1 | null | integer, or null on a page without text | null |
| `page` | 1 | none | null | null | null |

**Space and units.** Rectangles are absolute, unrotated PDF user space, y up, in
raw user units, with `x1 < x2` and `y1 < y2`, rounded to three decimals. The crop
origin is not subtracted, so negative numbers are legal. `/Rotate`, the zoom and
the viewer's own rotation do not appear in them. A threshold in points is divided
by `user_unit` first.

**Page text, `pdf_page_text_v1`.** One pure function in `packages/reader-document`
builds it from the items, for browser and server. It returns the text and, for each
text item, its start and end offset:

1. Call `getTextContent({ includeMarkedContent: true, disableNormalization: true })`
   and take every item that has a `str`, in order. Marked-content items are skipped.
2. Append `str`. Then append one `\n` when `hasEOL` is true, **also when `str` is
   empty**. The `\n` belongs to no item: it lies after the item's end.
3. Replace U+0000 and each lone surrogate by U+FFFD, one unit for one unit.
   PostgreSQL's `jsonb` refuses them, and the offsets stay the same.

Any change to these rules is `pdf_page_text_v2`. Stored anchors keep the name they
were made with.

**Range and quote.** Each part's `text_range` starts and ends on a character that is not
white space and never splits a surrogate pair. A part that holds only white space is
dropped; when none is left there is no selection. `exact` is the page text of the
range; for two pages the two texts are joined by one `\n`. `prefix` is up to 80 UTF-16
units before the first part and `suffix` up to 80 after the last, shortened by one unit
rather than splitting a pair. None of them is DOM text.

**Display quote.** `quote_text` is derived by the server from `quote.exact`; the
client does not send it. The shared function works on the whole of `exact`, treats the
join between two pages as a line end, and:

1. replaces alphabetic and Arabic presentation forms (U+FB00–FDFF, U+FE70–FEFF) with
   their compatibility form and applies NFC to the rest. NFKC is not applied to
   the whole string, because it would turn `10²` into `102`;
2. drops a hyphen at a line end when a lower-case letter stands on both sides;
3. joins lines without a space between two CJK characters, and with one otherwise;
4. turns each run of white space into one space and trims both ends.

A list row carries the first 300 UTF-16 units of `quote_text`, cut at a whole character,
and `quote_truncated` is true exactly when something was cut. Copying, export and reading
notes use the full `quote_text` of the detail.

### 2.2 What the server checks

The schema is strict: an unknown field is refused. Every failure is 422 and names the field.

| Field | Rule |
| --- | --- |
| Type and target | `highlight` with `text`, `area` with `area`, `bookmark` with `page`; nothing else |
| `target` and the other fields | Exactly as in the table of 2.1 |
| `page_index` | Integer, 0 to 99,999. With two parts, `parts[1].page_index` is `parts[0].page_index + 1` |
| Coordinates | Finite, at most 1,000,000 in size. `view` has `x1 < x2` and `y1 < y2` |
| `user_unit` | Above 0, at most 75,000 |
| `rects` | At most 500 per annotation. Each lies within `view`, allowing one unit. The server clamps to `view`, rounds to three decimals, and then again requires `x1 < x2` and `y1 < y2` |
| `text_range` | Integers, `0 <= start < end <= 100,000,000` |
| `near_offset` | Integer, 0 to 100,000,000, or null |
| `exact` | 1 to 20,000 units. Its length is the sum of the range lengths, plus one for a page break, and the unit at that break is `\n` |
| `prefix`, `suffix` | At most 80 units each |
| `text_source.version` | 1 to 32 units |
| `quote_text` | Not empty after the display rules |
| `label`, `page_label` | At most 128 and 64 units |
| `color` | One of the names in 3.1 |
| **Every stored text**: `exact`, `prefix`, `suffix`, `page_label`, `text_source.version`, `label`, a comment's `body` | No U+0000 and no lone surrogate |

Lengths are UTF-16 units. The last row is one schema helper in the protocol, `storedText(max)`.
PostgreSQL refuses U+0000 in `text` and both in `jsonb`, so without it these would be a 500.
The two comment operations use it for every document type. An honest client never meets it:
page text is already cleaned (2.1), and the surface cleans and cuts `page_label` the same way.

The server does not know the page count or the page text at this point. A wrong
page index or quote can therefore be stored by its author. It harms nobody else,
and package 3.2 proves the quote before a model sees it (section 7).

### 2.3 Order

Three integer columns, computed by the server from `parts[0]` and never accepted
from a client:

| Column | Value |
| --- | --- |
| `page_index` | `parts[0].page_index` |
| `sort_offset` | `text_range.start` for text, `near_offset` for an area, otherwise 0 |
| `sort_top` | Distance of the highest rectangle's top edge from the top of the page as displayed, in millionths of the displayed page height, rounded; 0 for a bookmark |

All three are integers: `sort_top` lies between 0 and 1,000,000 because the rectangle was
clamped, and the other two are bounded by 2.2. The displayed top depends on `rotate`: `y`
from `view[3]` down at 0, `x` from `view[0]` at 90, `y` from `view[1]` at 180, `x` from
`view[2]` back at 270. `user_unit` cancels out. The order is
`(page_index, sort_offset, sort_top, id)`.

`near_offset` is the start of the text item whose box is closest to the area; an
overlapping box has distance 0, and the lowest offset wins a tie. A two-column page
therefore sorts an area with the text beside it, not by height alone.

### 2.4 Bookmark, document note, reading position

- A **bookmark** is an annotation with `target: 'page'`: one active bookmark per
  person, version and page. Pressing it again archives it.
- The **document note** is not an annotation. It is the existing private Note
  behind `reader_document_notes`, extended to files. A second kind of document text
  would compete with the reading note, which the plan wants once per document.
- The **reading position** is `{ page_index, x, y, progress }`: the user-space point
  at the top left of the visible page, as pdf.js reports it in `updateviewarea`, and
  the read fraction of the file. The zoom is not stored, because it belongs to the
  device. It is restored with pdf.js's own `XYZ` destination.
- `progress` is `(k + f) / page count`. `k` is the zero-based index of the page at the bottom
  edge of the window, from 0 to page count - 1. `f` is the fraction of that page above the
  edge, from 0 to 1. The end of the last page is 1. It does not depend on the zoom or on
  pages whose size is not loaded yet, which a scroll fraction would.

### 2.5 The survey's recommendations

| Survey | Decision | Why |
| --- | --- | --- |
| User-space rectangles, no crop subtraction, raw user units | Accepted | The same line gave the same rectangle on all eight page kinds tested |
| One scaled client-to-page conversion | Accepted, for pointers and as a fallback | Text geometry now comes from the PDF's text item instead |
| Accept the error inside a line for version one | **Changed** | Measuring with the PDF's own loaded font removes nearly all of it (section 6.2) |
| Merge up to 1.5 × the text height | **1.2** | A 12 pt gutter beside 9 pt text is 1.33. The smallest gap measured across a page's middle was 1.25 |
| `target: 'document'` | **Dropped** | See 2.4 |
| `page_text_hash` | **Dropped** | Offsets are valid exactly when the slice equals `exact` and the context matches. A hash adds nothing, and Web Crypto is missing on plain HTTP |
| Zero-padded text sort key | **Three columns** | The same order, but the database can filter by page and check ranges |
| Normalise before saving | **Only the display quote** | `exact` must stay equal to the page text |
| Build the annotation when "Highlight" is pressed | **The last settled selection** | On touch, the press itself may clear the selection. The person still sees what is saved |
| `quads` for slanted text | Not now | Slanted text gets its upright bounding box. A later optional field can add it |
| One React root with portals | **Plain SVG** | pdf.js owns these nodes, and the drawing is one pure pass |
| Page index as identity, two-page limit as a server rule, area clamping and 10 pt with 8 px minimum, no PDF fingerprint, no stored region image, overlay below the text layer, blend mode by page, colour names | Accepted | |

The survey's open risks:

| Risk | Result |
| --- | --- |
| 1. Chromium loses the selection | Solved. The cause was the test, not the browser (section 6.1) |
| 2. Bad text order in two-column papers | Correct in all five real or printed two-column files. A constructed bad file selects both columns, in every browser. Still a limit |
| 3. Real phones | Open. No device was available |
| 4. DOM to page text | Exact in every case, with one trap (section 6.3, step 2) |
| 5. pdf.js's future text geometry | Isolated in one function; the stored offsets allow a repair |
| 6. Safari blend modes | Desktop WebKit is right; iOS is open |
| 7. Merge thresholds | Set from data, see above |
| 8. Closed-source viewers | No decision rests on them |

## 3. Tables

One annotation table, and one module that writes its content. `document_type` gains `file_version`, and
`document_id` then holds the version's id. A second table would need its own
threads, access resource, writer and lists. Reasons and alternatives are in the ADR.

### 3.1 `reader_annotations`

```ts
fileVersionId: varchar("file_version_id", { length: 36 })
  .generatedAlwaysAs(sql`CASE WHEN document_type = 'file_version' THEN document_id END`),
pageIndex: integer("page_index"),
sortOffset: integer("sort_offset"),
sortTop: integer("sort_top"),
revision: integer().default(0).notNull(),
```

| Constraint or index | Definition |
| --- | --- |
| `reader_annotations_file_version_fkey` | `(file_version_id, space_id)` → `file_versions (id, space_id)`, no action |
| `ck_reader_annotations_document_type` | the four types and `file_version` |
| `ck_reader_annotations_annotation_type` | the four types and `area` |
| `ck_reader_annotations_file_order` | for `file_version` all three order columns are set and `>= 0`; for others all are null |
| `ck_reader_annotations_file_kind` | for `file_version` the type is `highlight`, `area` or `bookmark`, and `quote_text` is non-empty exactly for `highlight`; for others the type is not `area` |
| `ix_reader_annotations_file_order` | `(file_version_id, page_index, sort_offset, sort_top, id)` where `file_version_id IS NOT NULL AND status = 'active'` |
| `uq_reader_annotations_file_bookmark` | unique `(file_version_id, created_by_user_id, page_index)` where the type is `bookmark`, the status is `active` and `file_version_id IS NOT NULL` |

- `document_id` stays the only place that names the document. The generated column
  exists for the foreign key and the index and cannot disagree with it. It must say
  `STORED`: PostgreSQL 18 makes a generated column virtual unless told otherwise, and a
  virtual one cannot carry a foreign key.
- `quote_text` stays not null. An empty string means "no quote".
- There is no `comment` type here. A text comment is a highlight or area with a
  comment thread; `comment` in the create request writes both in one transaction.
- `revision` rises by one on each real change of colour, label or status, for every
  document type. A request that changes nothing leaves it. `access_revision` and its trigger keep their meaning.
- Colours are names: `yellow` (default), `red`, `green`, `blue`, `purple`. The
  protocol checks them, so a new colour needs no migration.
- `body_version_json` stays null and `anchor_state` stays `unverified`.

### 3.2 `reader_positions` and `reader_document_notes`

- `reader_positions`: `document_type` gains `file_version`; `content_hash` and
  `structure_hash` become nullable, with a check that both are null exactly for
  `file_version`. The version is immutable, so it needs no hash.
- `reader_document_notes`: `document_type` gains `file`, with the file's id.

**Which note is this document's?** One resolver answers for the text reader and the PDF.
It works on a set of keys:

| Opened from | Keys |
| --- | --- |
| A file version | From `files.documentKeys`: `file` with the file's id, and `source_item` for the item of **every** Source use the file has or had, removed ones included |
| A Source item with an active file | The same set, for that file |
| A Source item without one (`documentKeys` answers null) | `source_item` with that item |
| `source_snapshot`, `research_report`, `research_notebook` | That one key, as today |

- **Reading.** Take this person's bindings on the keys. The `file` binding wins, then the
  earliest `created_at`, then the lowest `id`. The answer is therefore always the same
  one, also when two notes existed before the file joined the store. The other note stays
  in Notes; nothing is merged or deleted.
- No use has to be readable for its key to count. A binding belongs to the person, the
  document gate has already passed, and the response names only their own Note.
- **Creating.** After the document's write fence, take the existing advisory lock on the
  file id, or on the single key when there is no file, and resolve again. When a note is
  found, use it. Otherwise create one. In both cases add the missing bindings to that
  note: `file`, and `source_item` for the item it was opened from or, from a file version, for
  each Source use in `ReadableVersion.uses`. A binding that names another note is left alone.
- So removing an item, or using it with a new file, does not lose the note: the
  `file` binding remains for the file, and the item's own binding continues with the item.
- **Unavailable note.** When the chosen note cannot be read, for example because it is in
  the recycle bin, the answer is 409 as today. The resolver does not fall through to
  another note.
- **Replay.** The receipt check for kind `note` passes the document gate, builds the same
  **set of keys**, and does not ask which note wins. It accepts the receipt when some binding of
  this person on one of these keys has both its `note_id` (the receipt's `id`) and its
  `note_space_id`, and the person can read that Note now. Otherwise 404. A replay then succeeds
  after a use was added or removed, and also when an older note has become the document's note.

### 3.3 Migration

One expand migration, readable by the previous build: that build names its columns
when it inserts, reads only its own document types, and refuses `file_version` with
400. Checked on PostgreSQL 18 with 20,000 existing rows: the table rewrite for the
generated column took 71 ms, an insert by the old column list worked, all six
invalid rows were refused, and a page of the ordered list came from the index alone.
Drizzle generates the column and reports no further change on a second run.
There is nothing to backfill and no contract step.

Adding a stored column rewrites the table and rebuilds its indexes under an
`ACCESS EXCLUSIVE` lock, so Reader requests wait for that time. It grows with the table;
at the measured rate a million rows would take a few seconds. The migration test records
the time on its own data.

The new field on `ReaderPdfOriginalSchema` is safe for open tabs although the schema is
strict: the web client uses it only as a type and does not parse the response with it.

### 3.4 Writers and life cycle

- `reader` is the only module that creates, archives or edits rows of these tables.
  `contentAccess` keeps writing the policy columns (`visibility`, `access_level`,
  `project_id`) and the grants of an annotation, for a file version only under the guard
  of section 4. `files` never writes them.
- **Recycle bin.** Trashing a file writes nothing here. Without an active use the
  document gate fails, so annotations, comments and positions are hidden. A restore
  brings back all uses the file lost with the trashing, or none (409
  `file_restore_conflict`), and with them the annotations unchanged.
- **Purge.** `files` calls its registered dependents in the purge transaction, once per file,
  after it holds the file and before it changes the file's rows. The Reader's dependent
  deletes the versions' comments, threads, grants, annotations and positions, and the `file`
  note bindings. It locks no Project, person, account, endpoint or file and does no file IO.
  Every writer of the versions' rows holds the file shared, so none can add one meanwhile.
  `source_item` bindings and the Notes themselves stay. The rows of the file, its versions and
  its uses remain as tombstones and the foreign key is `NO ACTION`, so the order of the
  deletes against them does not matter. An error in the dependent rolls the purge back.
- **Copy to a Project** makes a new file with new versions. No annotation follows, so
  private annotations are not shared by it.
- **New version.** Annotations stay where they are. No code moves them.

## 4. Authorization

### 4.1 The document gate

A file version is readable when at least one **active** use of its file

- shows it, which means `first_ordinal <= ordinal` of the version, and
- has a site that grants this person a **full** read of that exact version now.

A site that offers only a summary does not count. The answer comes from the `files`
facade, which asks the use-sites. The Reader adds nothing to that rule and never reads
file tables.

**The gate always asks for the person alone.** For `file_version` it passes
`includeOversight: false`, for reading as for writing, and offers no option to change that.
Space oversight therefore never opens it. The byte routes do admit an owner or admin by
oversight, so such a reader sees the pages and nothing of this design (section 6.6).

```text
read   assertDocumentReadable('file_version', id)      -> files.readVersion, alone; null is 404
       + contentReadSql('reader_annotation', person)   -> only the rows this person may see
write  lockReaderWriteTarget: files.lockVersionForUse  -> null is 404
       -> lock annotation, grants, thread, comment -> discover again; another target is 409
       -> the annotation's own 'full' decision, alone
```

`lockVersionForUse` locks Projects and people, then every row the sites' gates consult, then the
file, in the order of the storage design. It finishes before the Reader locks its own rows,
and its answer **is** the document gate. Its locks are shared, so two people can comment on
one file at once, and it does not touch the storage account. If the uses or their endpoints
changed while the writer waited, it throws 409 `operation_conflict`.

**Once per transaction.** The store refuses to go back in its lock order, and the Reader's
operations call `lockReaderWriteTarget` twice (section 1). The function therefore remembers,
per transaction, the version it holds. A second call for the same version takes no file lock,
asks `readVersion` as the person alone, and continues with the Reader's rows. A call for
another version in the same transaction is a defect and throws.

**Several uses.** Any one that passes admits the person. The Project is the same for all,
since a file has one holder. The visibility reported for the document is the widest among
the uses that pass.

| Person | Sees and may do |
| --- | --- |
| Author, can read the version | Their own annotations; change, share, delete, comment |
| Project member, can read the version | Annotations shared with the Project, with quote, position and comments; may comment; may not change them. Nothing says that private ones exist |
| Member who cannot read this version, also when they can read a later one | 404 for the list, the annotation, its threads and every write. No count and no quote |
| Author who lost access to the version | The same 404, for its sharing too. The rows stay and return with access |
| Space owner or admin without their own access to the version | 404 everywhere, in every oversight mode |
| Space owner or admin with it | As any member. In addition the Space's oversight mode applies to **reading** other people's annotations, as for text annotations; in `summary` mode that is only a number, `withheld_count`. No role changes, shares or manages another person's annotation |

### 4.2 Creating and sharing

**Creating** always makes a private annotation with `access_level = 'full'`, no grants,
and the `project_id` of the file's holder, or null for a personal file.

**Sharing** reuses `content.access.update`. For a file version there are exactly two
states: `private`, and `space_shared` with the annotation's own `project_id`.
`updatePolicy` accepts only this request, and answers 422 to any other:

| Field | Allowed |
| --- | --- |
| `visibility` | `private` or `space_shared` |
| `access_level` | `full` |
| `grants` | Empty |
| `project_id` | Equal to the annotation's own, which is null for a personal file. Clearing a Project or naming another one is refused |

Setting `space_shared` also requires that `ReadableVersion.project_id` is set **and** that one
entry of `ReadableVersion.uses` has `visibility: 'space_shared'` and `access_level: 'full'`.
These are the use's stored policy, not the author's own level: an owner reads in full what
others may see as a summary. For a Source item they are the narrowest of the item, the
snapshot and its Artifact. The list holds only uses that show **this exact version** and that
the author can read, so a shared use that starts at a later version does not allow it. A
Project document is private by default, so its annotations can be shared only once it is.
`can_share` in the list answers the same question by the same function.

Setting `private` needs none of these conditions. It uses the service's existing demotion
confirmation. Of two requests with one confirmation the second waits for the annotation's row and
finds it private already: it succeeds and changes nothing, and the confirmation is used once. Sent
again after a new sharing, a used confirmation is 409.

If the document becomes private later, the shared annotation keeps its state. The document
gate hides it from the others, and it is visible again when the document is.

### 4.3 The policy guard

`contentAccess` must not import `reader`. A small registry in `server/src/modules/access/`
holds one guard per resource type, registered under the static contribution rules of the
module guide with the owning module as owner id. `reader` registers the one for
`reader_annotation`:

```ts
interface ContentPolicyGuard {
  resourceType: string
  readable(db, identity, id): Promise<boolean>        // the document gate
  manageable(db, identity, id): Promise<boolean>      // readable, and the person is the author
  lockForUpdate(tx, identity, id): Promise<boolean>   // false: not a covered row, nothing locked
                                                      // true: lockReaderWriteTarget({ annotation_id }) held, and manageable; or 404
  checkUpdate(tx, identity, id, update): Promise<void>   // the rules of 4.2, or 422
}
```

It covers only rows whose `document_type` is `file_version`; for the others each method
answers as if there were no guard. `readable` calls the Reader's document gate and never
`contentDecisionFromDb`, so the two cannot call each other in a circle. There is no oversight
option on purpose: the gate of 4.1 is always the person alone, whatever the caller asked for
the annotation itself.

| Entrance | With the guard |
| --- | --- |
| `ContentAccessService.decision` | Nothing calls it, and it queries the table by itself. 2.1 removes it |
| `contentDecisionFromDb`, `contentOwnerFromDb` | After their own answer, with or without oversight: `readable`, or `deny` / `false`. It stands beside the extra check that `artifact` has there today |
| `getPolicy`, `manages`, `listAccessLogs`; demotion `ownsResource` | `manageable` first, otherwise 404 or false |
| `authorize` of the three `content.*` operations | `lockForUpdate` first. When it answers true it replaces `lockSpaceRole`: it already holds the person and the membership shared, after the Projects |
| `updatePolicy` | `lockForUpdate` **before** the service's own `FOR UPDATE`, then `checkUpdate`, then the existing steps |
| Demotion `disclose`, `read` | `lockForUpdate` first, then the owner check, then as below |
| `requestPublication` | No guard. The type is not publishable, so the method answers 422 before it reads any row, the same for every id. Its operation asks `manages` before that, so a stranger gets 404 |
| Linking to a Task (`projectWork/taskActions.ts`) | It checks a link target by `contentReadSql` alone. For `reader_annotation` it also asks `readable`, otherwise 404 |

**Narrowing without a second closure.** `disclose`, `read` and `validate` call
`lockDemotionReleaseClosure`, which locks Projects, people and Runs. After `lockForUpdate` that
would go back from the file to the Projects. For a covered row they do not call it. That
closure protects the titles of consuming Runs and their outputs, and a file-version quote
reaches no Run (4.4), so there are none. The exposure is still computed twice and compared. If
it names a Run or an output all the same, the answer is 409 `demotion_exposure_changed` and
nothing is narrowed. Since 3.2 a Run can read a quote; the closure is then locked in the same
pass as the version, ahead of the file (5.5).

The lock order is then the same for every writer of a file annotation: the ranks of the file
store up to the file, then annotation, grants, threads, comments, disclosure. A request on an
invisible annotation is 404 before any rule of 4.2 is looked at, so 422 tells nothing.
The entity definition of `reader_annotation` says that it needs a guard; while none is
registered, every guarded entrance above answers 404 or `deny`.

Text annotations keep today's behaviour. The missing limit of section 1 remains for them
and is not part of this work.

### 4.4 Which routes accept the new type

`ReaderDocumentTypeSchema` keeps its four text types. A second schema,
`ReaderTargetTypeSchema`, is those four and `file_version`. Only write receipts and the
document-note routes use it.

| Path | `file_version` |
| --- | --- |
| Text routes for the document, its unpaged annotation list and its position | 400, before the gate, as for an unknown type |
| `reader.position.write` | Refused by its schema. No Job |
| `reader.annotation.range.replace` | It takes only an annotation id. After the 404 gate, 422 `reader_document_unsupported` (5.1), **before the Job is queued** |
| `reader.evidence.create`, `reader.memory.propose`, `reader.knowledge.propose` | The same 422 after the 404 gate. Each would release or re-prove a quote by text rules |
| Comment and thread routes | Accepted; they go through the annotation |
| New file-version routes, document note | Accepted |

**Models.** `{ documentType: 'file_version' }` is added to `WITHHELD_READER_DOCUMENTS` in the
same change that teaches the document gate the new type. The personal Assistant's
position, note, annotation and document reads and the projected reads in
`agents/personalModelSources.ts` all derive from that list, so they withhold it together.
Threads are withheld row by row, as for a snapshot. `directContentRootGrants` refuses a file-version
annotation by its own explicit check, so it does not depend on the list. The new `GET`
routes are entered as uncovered in `systemActions/personReadCoverage.json`, the writing ones in
`operations/routeInventory.json`.

### 4.5 Other readers of the table

A test pins two lists of files, so a new reader or writer has to state what it does with a
file version.

**List 1: files that name `reader_annotations`** or its schema object.

| Modules | File version |
| --- | --- |
| `reader` | This design |
| `projectResearch/repository.ts` | Reads Source items only |
| `retrieval/objectSourceConnections.ts` | No lineage, so withheld |
| `agents/directContentRoots.ts` | Refused explicitly |
| `ontology/entities.ts`, the schema | Definition only |

**List 2: files that call `contentResourceDefinition`, `contentReadSql`, `contentOwnerFilterSql`
or `contentOwnerOnlySql` with a type that is not a string literal.** The test finds these calls in
the source and compares the files with three groups. Callers of `contentDecisionFromDb` and
`contentOwnerFromDb` need no entry, because the guard is inside those two.

| Group | Files | File version |
| --- | --- | --- |
| Decides or changes access | `contentAccess/service.ts`, `contentAccess/demotion.ts`, `access/contentAccessQuery.ts`, `projectWork/taskActions.ts` | Guard, 4.3 |
| Can meet the type, gives no content | `access/contentAccessRegistry.ts`, `access/contentAccessSql.ts` | The definition and the SQL itself |
| | `contentAccess/audit.ts` | Writes a log row; its owner list is behind `listAccessLogs` |
| | `contentAccess/demotionReleaseClosure.ts` | Not called for a covered row |
| | `access/contentAccessInheritance.ts` | Copies grants; a file version has none |
| | `runtimeContext/gateway.ts`, `usage/attribution.ts` | Lock the row, or copy its owner and policy |
| | `askSpace/requestResult.ts`, `retrieval/contextReports.ts`, `agents/personalAccountRead.ts` | Ask whether the type exists. The first two then call `contentDecisionFromDb`; the third logs what was already released |
| | `crossSpaceRetrieval/egressNotificationPointers.ts` | Names ids a model received; 4.4 lets none through |
| | `publications/service.ts`, `proposals/egressReviewApplier.ts` | Refuse, because the type is not publishable |
| Takes the type from a closed set | `agents/directContentRoots.ts` | The set has the type; refused explicitly, as in list 1 |
| | `agentAttention/repository.ts`, `inquiry/problemReferences.ts`, `knowledge/claimEvidenceAccess.ts`, `knowledge/proposalAuthority.ts`, `memory/memoryAudience.ts`, `plugins/releaseGate.ts`, `projects/repository.ts`, `retrieval/sourcePolicy.ts`, `runtimeContext/retrievalProjects.ts`; in `sources`: `pdfOriginals.ts`, `retainedOriginals.ts`, `retrievalReleaseLocks.ts`, `postProcessing/repository.ts`; in `reader`: `readingRecords.ts`, `sourceVersions.ts`, `repository.ts` | The set does not have the type. In `reader/repository.ts` one call takes the document's type, for `selected_users`, which 4.2 refuses |

The callers that name the type literally, `contentReadSql("reader_annotation", …)`, are in
`reader/repository.ts` and `projectResearch/repository.ts`, both in list 1. Writers are pinned as
`reader` for content and `contentAccess/service.ts` for the policy columns.

## 5. API and protocol

Schemas go to a new `packages/protocol/src/readerFiles.ts`. Commands use the existing
operation core, idempotency keys and identity-only receipts.

| Route | Operation | Notes |
| --- | --- | --- |
| `GET /api/v1/reader/file-versions/:versionId/annotations` | read | `cursor`, `limit` (200, at most 500), `pages=from-to` (one-based, inclusive) |
| `GET /api/v1/reader/file-versions/:versionId/annotations/:annotationId` | read | One full annotation, for a link and after a write |
| `POST /api/v1/reader/annotations` | `reader.annotation.create` | The input becomes a union on `document_type` |
| `PATCH /api/v1/reader/annotations/:id` | `reader.annotation.update` | `expected_revision` is optional in the schema and required for a file version: 422 `expected_revision_required` |
| `DELETE /api/v1/reader/annotations/:id` | `reader.annotation.archive` | Input unchanged; takes no revision |
| comment and thread routes | unchanged | |
| `GET`, `PUT /api/v1/reader/file-versions/:versionId/position` | `reader.file_position.write` | Synchronous: no body is read, so no Job |
| `GET`, `POST /api/v1/reader/documents/file_version/:id/note` | `reader.document_note.create` | Resolved as in 3.2. `GET` keeps its envelope `{ note: { id, space_id, status } \| null }` |

```ts
ReaderFileAnnotationCreate = { document_type: 'file_version', document_id, annotation_type: 'highlight' | 'area' | 'bookmark',
  anchor: PdfAnchorV1, color?, label?, comment?: { body } }

ReaderFileAnnotation = { id, revision, annotation_type, color, label,
  parts: { page_index, page_label, rects }[], order: [sort_offset, sort_top],              // so that a client keeps a new one in place
  quote: string, quote_truncated: boolean,                                               // display quote, section 2.1
  shared: boolean, is_mine: boolean, author: { user_id, display_name },
  comments: { count, open: boolean }, created_at, updated_at }

ReaderFileAnnotationDetail = ReaderFileAnnotation & { anchor: PdfAnchorV1, quote_text: string }

ReaderFileAnnotationPage = { document: { file_id, version_id, ordinal, is_latest, open_path, can_share },
  items: ReaderFileAnnotation[], next_cursor: string | null,
  summary: { total, withheld_count, other_versions: { version_id, ordinal, open_path, count }[] } | null }

PdfPlace = { page_index, x, y, progress }
ReaderFilePositionWrite = { current: PdfPlace, dwelled, reset_furthest, client_at }
ReaderFilePosition = { current, furthest, updated_at, revision } | null, plus earlier: { version_id, page_index } | null
```

- `ReaderPdfOriginalSchema.original` and the Artifact detail each gain
  `file_version_id`, so a page that shows a PDF knows its annotation target.
- **Fields.** `quote` and `quote_text` are empty strings for areas and bookmarks.
  `comments.count` is the active comments in threads that are not archived; `open` is true
  when at least one open thread has an active comment. `display_name` is the member's name,
  never an id. The detail is 404 for an archived annotation, for one of another
  version, and for anyone whose level is below `full`.
- **Summary.** Present on the first page only, null afterwards. `total` counts the active
  annotations of this version the person may read in full, whatever `pages` says.
  `other_versions` leaves out the current version, versions the person cannot read, and
  versions without a visible annotation. The viewer adds the lower ordinals for
  "N annotations on earlier versions".
- **Paging.** The cursor is the last row's order key and is valid only with the same
  `pages`. An annotation added behind the cursor appears on the next load. Comment counts
  come from one grouped query per page, not one per row.
- **Invalid queries** are 422, after the 404 gate. `pages` is `<from>-<to>` in decimal digits
  with `1 <= from <= to <= 100000`; a range past the last page is simply empty. `limit` is an
  integer from 1 to 500. A cursor that does not parse, or was made with other `pages`, is
  422 `cursor_invalid`.
- **`pages=from-to`** returns every annotation with **any part** in the range: the rows
  whose `page_index` lies in it, and the rows on the page before `from` that have two parts.
  No third column is needed, because two parts are always consecutive. A
  two-page highlight can therefore come with two requests; the client merges by id.
- **Links.** `open_path` comes from `files` and always opens the named version:
  `/library/items/<item>?pdf=<snapshot>` or `/artifacts/<artifact>?version=<version_id>`. It
  has a query already, so clients set parameters through `URL` and `URLSearchParams`, never by
  appending text. `annotation=<id>` names an annotation. `page=N` is one-based as today, so
  it is `page_index + 1`.

### 5.1 Conflicts and replays

| Case | Answer |
| --- | --- |
| `expected_revision` is not the current one | 409 `annotation_changed`. The client reads the annotation again, keeps the person's input and asks |
| Sending again after that | A **new** idempotency key. The refusal is stored under the old one and would be repeated |
| Archiving an archived annotation | Success, no change, no new revision |
| Restoring | An update to `active` by the author, with `expected_revision`, as Undo does today |
| Restoring a bookmark whose page has a new one | 409 `bookmark_exists`, from the unique index |
| Creating a bookmark that exists | `INSERT … ON CONFLICT DO NOTHING` on the active-bookmark index, then the existing row's id in the usual 201 receipt. Its colour and label are not changed |
| Creating with a comment | Annotation, thread and comment in one transaction, or none. The receipt has `kind: 'annotation'` and that id |
| A comment on a file-version bookmark, in the create request or by `reader.comment.create` | 422 `bookmark_comment_unsupported`. Bookmarks of text documents keep their comments |

**Codes.** A plain `HttpError` loses its code in the Reader's operations (section 1). Every
refusal that a client acts on is therefore thrown there as `OperationRefusal`, whose
`{ code }` arrives in `error.metadata.code`:

| Code | Status | Thrown when |
| --- | --- | --- |
| `annotation_changed` | 409 | Above |
| `bookmark_exists` | 409 | The writer meets the unique violation of `uq_reader_annotations_file_bookmark`; the operation core then returns to its savepoint |
| `expected_revision_required` | 422 | An update of a file-version annotation without it |
| `bookmark_comment_unsupported` | 422 | Above |
| `reader_document_unsupported` | 422 | The rows of 4.4 |
| `anchor_invalid`, with `field` | 422 | A rule of 2.2 that the request schema cannot express, such as a quote whose length does not match its ranges |

What the schema itself refuses keeps the core's own 422, which names the field. The rules of
4.2 are thrown in `contentAccess`, whose operations already keep an `HttpError`'s code; there it
is 422 `annotation_sharing_not_allowed`.

### 5.2 Position

- Rules are those of `ReaderPositionStore`: later `client_at` wins, the furthest place only
  grows after dwelling, `revision` orders replies. A `client_at` more than five minutes in
  the future is 422, as today. An older write is a success that changes nothing.
- `page_index`, `x` and `y` follow the bounds of 2.2; `progress` lies between 0 and 1.
- `ReaderWriteReceiptSchema` gains the kind `position` and the field `accepted: boolean`, which
  is present exactly for that kind. `id` and `document_id` are the version's, and `accepted`
  says whether this write became the current place. `authorizeReceipt` gets a branch for it:
  after the document gate it requires `document_type = 'file_version'` and `id = document_id`,
  otherwise 404. There is nothing else to check, because the receipt names no other row.
- When the version has no position, `earlier` offers the page of the newest earlier version
  the person can read that has one.
- **The Reading list and Library search show one progress per item**: that of whichever was
  read last, the item's text or a version its active use shows, by `updated_at`.
  Today `progressForSourceItems` (`reader/positions.ts`) and
  `informationCenter/library/search.ts` each query `reader_positions` for `source_item`
  only. Both use one shared function in `reader/positions.ts`, which gets the items'
  versions from `files.versionsShown`, at most 500 items per call, and joins them only to this
  person's own positions. It works across Spaces, as search does. The numbers are the
  person's own, on items they can already see, so no further gate runs.

### 5.3 For later packages

**For 3.1.** Designed in [section 5.4](#54-reading-notes-31).

**For 3.2.** Designed in [section 5.5](#55-agent-search-and-proof-32).

### 5.4 Reading notes (3.1)

**One document.** Everything here groups by the resolver of the document note
(`reader/documentNotes.ts`): a file with all its versions and every Source item that shows or
showed it; without a file the item. An item whose file was taken away keeps the file it showed
last, so its marks and its note stay with that document. A snapshot belongs to its item, also for the document note,
which until now kept a snapshot's note apart; a note already bound to a snapshot is still found.
There is **one note per document and person**: the reading note, once it is written, *is* the
document note. The gathered view is a read and stores nothing.

**What is gathered.** `GET /reader/reading-notes` lists the documents of one Space in which something
is marked or about which the person wrote a note, the last touched first, and
`GET /reader/reading-notes/annotations` the annotations of one of them.
A document without annotations is listed for its note alone: otherwise a note begun in the reader has no
visible way to it in Notes, where it is one of many "Document notes".
Both show an active annotation when all of this holds:

1. The person can read it in full (`contentReadSql`, level `full`), and either made it or it is
   shared in a Project they read. One shared with a whole Space outside every Project stays in
   the document only: it is not the person's reading.
2. They can read its exact document now, as the person alone, by the document's own gate.
   Counts, titles and addresses come only from documents that passed.

A page takes its documents in one query and asks each kind of gate once for all of them. Only
Research reports, notebooks and a snapshot without an item have no gate for several; they are
asked one by one, at most those of the page. A page whose documents the person may no longer
read ends short and still has a cursor, sealed as in the file list, because it may stand on a
document that was left out. Which annotations belong to a document is answered only to somebody
who can read the document they name; for anybody else the list is empty. A document's note is
named, and lists the document, only while the person can open it. Annotations come in the order of
the document: the pages of the PDF by 2.3 across all versions, then those of texts by their
position. One from an older version names it.

Notes can show all Spaces at once. The view then asks each Space for itself; there is no read
across Spaces.

**The formal note** comes into being on *Start writing* (`reader.document_note.create`, as it
is) or on the first *Add to note*. It is private, in the place new notes of the person go, and
keeps its neutral title: a title is shown to everybody who sees the note, and the document's
name would tell them what the excerpts hide.

**The reference** is a block atom `readingExcerpt` in the Note body with one attribute,
`excerptId`. The quote is **never in the body**. It is in `reader_note_excerpts` (migration
0046), one row per insertion:

| Column | Meaning |
| --- | --- |
| `note_id`, `note_space_id` | The Note, whose removal for good removes the row |
| `created_by_user_id` | Who inserted it |
| `document_space_id`, `document_type`, `document_id` | The exact document: a version for a PDF. No foreign key: the reference outlives it |
| `annotation_id`, `annotation_type`, `color` | The annotation. No foreign key either |
| `quote_text`, `page_index`, `page_label`, `source_title` | The reference's own copy |
| `shared` | *Share excerpt* |
| `plain` | Converted by somebody who may not share the original |

`reader.annotation.note.add { annotation_id }` writes it. The server holds the document and the
annotation, checks that the person reads both in full at that moment, and copies quote, page and
title itself; a client sends none of them. It appends the atom through the Note writer, before a
last empty paragraph, in one transaction with the row. An annotation whose reference is already
in the note is not added twice. A note takes 500 references; one that was taken out of its body does not count. Later changes or the removal of the
annotation change nothing here.

**Who sees a reference.** `GET /reader/notes/:noteId/excerpts` asks the Note's own gate and then
decides for each reference. It is shown when one of these holds, and otherwise it answers
`{ id, hidden: true }` and nothing else:

1. the viewer inserted it;
2. the viewer can read the original now: an active member of its Space who passes its gate as
   the person alone;
3. it is `shared`.

`open_path` with `annotation` is given only by rule 2, so a shared excerpt opens nothing. An
excerpt id that is not one of this Note's, as after copying a block to another Note, is the same
neutral placeholder for everybody.

**Every other way a Note leaves** (search and snippets, versions, block references, an Agent's
tools and model context, digests, notifications, export, offline copies, publications) delivers
the body or its plain text, and those hold an opaque id at most. The one place that ensures it
is `stripNoteAtomPayloads` in the Note writer, which keeps `excerptId` and drops the rest;
`containsReference` makes the server derive the plain text itself instead of taking the client's.
So a new delivery path starts out safe, and none has to know the rule. The price: a quote in a
reference is not found by Note search and is not given to a model, also not for its author.
5.5 says what an Agent reads.

**The lineage rule.** `sourceLineageReadable` withholds a whole Note when one Source in its
lineage cannot be read. A reference **is not lineage**: it writes no `provenance_links` row, so
it hides itself and never the Note around it. Lineage stays for text that *is* in the body:
text captured before (`captureReaderExcerpt`), what an Agent wrote from Sources, and Notes
derived from such Notes. The function therefore needs no exception, which could be reached by
mistake; what changes is what counts as lineage, and its comment and
[BOUNDARIES](../BOUNDARIES.md) say so.

**Who may share the original** (`mayShareOriginal`), asked by the server in the transaction
that uses the answer, never taken from the client:

- a PDF: whoever manages a place through which they read this version (`FileUseWrites.manageable`),
  when no Source connection delivered the version;
- a Source item: whoever manages it, when no connection delivered it;
- everything else (snapshots, reports, notebooks, what a connection delivered): nobody.

Which row carries the connection does not matter (`deliveredByConnection`): the item, any capture of
it, the capture that holds the version, also in another item, or a version it was copied from.

**Locks.** Adding, sharing and converting hold the original and the Note in one transaction. The
Note's Project is locked first, among those of the document, because Projects come before files
(`lockReaderWriteTarget` takes the Note). A Note that is in another Project by then is a 409. The
original is held only for somebody who may share it when the request begins. Whoever gets that
right while the request waits gets a 409 `operation_conflict` and asks again; turning sharing off
needs no original and goes through.

`reader.note_excerpt.share { excerpt_id, shared }` needs write access to the Note and, to turn
it on, this right. Turning it off needs only write access and that the person sees the reference.
It is about these words alone and changes no access to the file or to its other annotations.

`reader.note_excerpt.convert { excerpt_id }` answers `text` to somebody with this right: the
editor then puts ordinary paragraphs in the place of the atom and saves as usual. To anybody else
it answers `marked`: the row becomes `plain`, which is shown as text with a source mark instead
of a quote block, and the rules above still hold. That text cannot be edited in place, because it
would have to be in the body to be edited, and there it would reach everybody.

**The pages.** *Reading notes* is a view of the Notes workbench beside *All notes*, not a page of
its own: the documents stand where the notes otherwise stand, and one of them opens where a note
opens. It is online only and lists each Space for itself; the Personal Space, which has the notes about the documents
of every Space, lists all of them. A document is shown by an icon for a PDF
or a text, not by its cover, which the list would have to fetch file by file. Its note has a line of its own
below it, in words, and opens from there. The note is called
"Document notes" for every document, because its title is read by everybody the note is shared
with and would name what the placeholder keeps to itself. A manuscript export prints a neutral
line in the place of a reference, also for its author. *Add to note* always means the note of
that document; choosing another Note is not offered.

**Reuse / Dependency Check.** No new dependency. Reused: the atom pattern of
`noteBlockReference`, the Note writer, the document note, the gates of `files` and the Reader, the
operation registry with receipts. Considered and refused: keeping the quote in the body and
removing it on each delivery path. There are more than ten such paths, and one that forgets leaks.

### 5.5 Agent, search and proof (3.2)

#### Proof and release of a quote

`files` reads page texts of a version in a process of its own, with the limits and closed options
of the cover process: `readPdfPages(db, config, version, pages)` gives for each page its text items, its
box and its count of pages. The untrusted PDF meets no address, secret or path of the server.
`reader/quoteProof.ts` builds the page text with `pdf_page_text_v1` and compares the slice at the
stored offsets with `exact`, and what stands around it with `prefix` and `suffix`, unit for unit; browser and server make all three with the same function.
When every part agrees, `anchor_state` becomes `verified`: exactly these words stand at exactly this place. An
annotation keeps its anchor for life, so it is proven once. An attempt that failed is kept too (`anchor_tried`: the rule, the expected version of pdf.js, and the day when
that version gave no answer, because the PDF could not be read or another version read it), so a quote that cannot be proven costs one attempt and not one for each read. Highlights
proven under the first rule, which did not ask what stands around them, are set back by migration 0048 and proven again when a model is next to be given them. An area or a bookmark has no quote:
it is proven when its page exists and has the same box. Proof runs before the transaction that uses it;
the write checks that the anchor is still the one that was proven. What is not proven stays
usable by the person and is left out for a model, which is told only how many were left out.

There is **one door** by which something of a file version's annotations reaches a model:
`reader/agentReading.ts`. It asks, in this order and in the transaction that releases: the Space's
model egress setting, held until the commit; the document gate for the person alone; the
annotation's own gate at `full`; `anchor_state = 'verified'`. It writes the release in
`agent_data_read_logs`. `WITHHELD_READER_DOCUMENTS` therefore stays as it is: the Assistant's older
projected reads have no proof and still give nothing of a `file_version`.

**Narrowing** (4.3). A Run that was given an annotation is a consuming Run. The guard names the actions that give its
rows to a model (`releasedBy`), and the exposure counts their Runs in `agent_data_read_logs` beside those of the Snapshots. `disclose`,
`read` and `validate` find the named Runs and outputs first and hand their closure
(`prepareDemotionReleaseClosure`) to `lockVersionForUse`, which now takes one `GateClosure` as
`lockForWrite` does. Projects, people, Rooms, Runs and outputs are then locked in the same pass as
the version, ahead of its file. A release holds the annotation shared until its record is
written and a narrowing holds it alone, so either the record is counted or the release sees the
narrower annotation. An exposure that changed in between is 409 `demotion_exposure_changed`, as before.

**A reference in a Note** (5.4) is given to a model only when `visibleTo` shows it to the instructing
person, that person reads the original now, its annotation is still there with the same quote and `verified`, and the
egress setting of the original's Space allows it. Everything else reads
`[A quote from a document is not shown here]`, the same line for every reason. A reference that
outlived its annotation cannot be proven and gets that line too. Note search still indexes no
quote; the person finds it by the search below. Only `reader.note.read` gives quotes. The ordinary Note reads of an Agent
keep their own grants and stay as 5.4 leaves them: they deliver the text of the Note, in which a reference is not named.

#### Origin

`origin varchar(16) not null default 'person'` (`person`, `agent`) and `origin_run_id varchar(36)`
on `reader_annotations`, `reader_comments` and `reader_note_excerpts` (migration 0047). `person` has no Run; an
`agent` row has one unless the Run was removed. It has no foreign key, because a panel's Run lives in another Space than the document. The API
returns `origin` and not the Run. The person stays the author in every case, so they
manage, share and remove what an Agent wrote. The client shows *AI-generated* on it.
An edit by the person keeps the mark: the words began with a model.

#### Search

`GET /reader/search?q=` answers for one Space `{ annotations, notes, next_cursor }`, for words of 2
to 200 characters. Annotations are the person's own and those shared in a Project they read, by the
rule and SQL of *What is gathered* in 5.4, matched in quote, label and comments. The cursor is sealed, here,
in the list of searchable texts and in what an Agent reads page by page. A comment counts
only when it is active. Each opens by `annotation=`. `notes` are the Notes of that Space which the
person can read, by title and text through the Note's own list. Titles and extracted text are searched by
the existing Library search alone; a hit there opens the reader with `find=<words>`, which fills the built-in
find of a PDF, because extracted text has no page numbers. Nothing is indexed anew: the lists are small and
filtered by person, and a separate index would be a second place that must learn of every revoked right.

The results stand below the documents of three searches, by one component: Reading, a Project's Materials and My library, each
for the Space and Project of its page. The first two have their own list by title, so they ask the Library search for `match=text`: material
read in full whose extracted text has the words, under the same rules, in a Project all that its Materials list. The person decided that the search covers titles, annotations, notes
and PDFs whose text is extracted; the field says so.

**Extract text so it can be searched** stands below the results and asks for one PDF or for all that are chosen. Each is the existing
command of its item (`source.item.queue` with `extract_text`), so authorization, the one job for each
original, the 100 MiB limit, the receipt and the refusal of a scan are those of one file; the page sends at most
four at a time. A batch command would only repeat these checks and need an answer for each part. `GET /reader/searchable-texts` lists
the PDFs that the person reads in full, 50 a page, of one Project's material with `project_id`, or those named by `ids`, with `none`, `queued`, `running`, `ready`,
`no_text` for a scan, or `failed`. What the person cannot read is left out, so an id tells nothing. No quota is used:
extracted text is not a file. A Project document that is not in the Library has no text to search.

#### The panel's questions

| Kind | From | What the model gets besides the rules |
| --- | --- | --- |
| `explain`, `translate`, `summarise`, `ask` | selected text | the passage, and up to 1,500 characters before and after it on the same pages |
| `explain`, `ask` | an area | the image of 7, the words whose centre lies in the area, the page |
| `summarise`, `ask` | the document | its page texts in order |

Each has the title, the page labels, the person's question of up to 4,000 characters, and earlier
questions and answers of this panel, at most 6 and 12,000 characters, which the browser holds and sends back.
No annotation, note, comment, other document or memory goes along.

- **The server builds the text.** The browser names the place: the version and the parts of the
  selection with its `exact`, or the rectangle. The server reads those pages, proves the quote and
  takes context and words itself, outside of the transaction that asks, and hands them to it alone. A selection that does not agree is `reader_quote_unproven`. Only the image
  comes from the browser: it hands it in as conversation input of the Personal Space (the existing store) when the person sends, and never for a
  model that takes none. The words of an area are placed inside their text item by their share of its characters.
- **Shown first.** `POST /reader/questions/preview` returns exactly the passage, the context, the
  words, the count of pages and characters, whether an image goes along, and who answers. The
  same function builds the Run's input, so the two cannot differ. Sending is a second act.
- **Limits.** A document of at most 300 pages and 200,000 characters; an image of at most 4 MiB, PNG only. Above that the
  panel says so and offers questions about a selection. Page texts are read only when asked for. A page without text is
  `reader_no_text`; an area on such a page can still be asked about when an image goes along.
- **Who answers.** The person's personal Assistant in their Personal Space on its current model.
  The panel lists the runtimes and models that the Assistant's own settings list and the choice holds for this
  panel; it does not change the Assistant. When the runtime does not report that it takes images
  (`prompt_capabilities.image`), an area sends only its words and the panel says so before sending.
- **How it runs.** One private, managed Agent Run (`reader_question`) without conversation, tools, work surface, memory or
  retrieval: the closed text task that work documents use already. It goes through the same budget, funding,
  provider and Host checks as every Run; one attempt, 300 seconds. Its empty directory is mounted read-only, so a runtime on a Host that cannot
  enforce that is not offered. Both closed kinds share `runs/closedAnswerRun.ts`. Before queueing and again right before the launch the server asks the document gate, the
  egress setting of the document's Space (`sourceVerdict`) and, for a document that only a Source
  connection delivered, that connection's consent for the model's destination. A refusal sends nothing.
  Content of another Space than the Personal one is entered in the egress ledger
  (`recordRunContentEgress`), as the Assistant's reads are.
- **Nothing is kept.** The text and the image are the Run's input until it ends. When the panel has the finished answer it
  tells the server to forget it; a job queued with the question does it one hour after it was asked, and also cleans again behind a question that was
  forgotten at once, because the end of a Run writes a little after its answer. A question that is still being answered then
  is looked at again every minute, and once more after its end. No person and no other part of the server can cancel that job, and one that failed for good is opened again within a minute
  until it is done. Forgetting removes the streamed text and the image, and
  of every row of the Run it leaves only the columns and JSON keys that `reader/questionForgetting.ts` names. Nothing stays that a model, a Host or a person could
  have written, not even one word: what is named stays only as a number, a yes or no, a time, an id of ours, the hash of the place, or one of a few values
  that the code lists, and no text is judged by how it looks. So stay who asked when, the document and the place, the code of a failure and the cost. The tables
  are those of the Run and its jobs (the one that forgets included), its route, control and policy decisions, what was planned to be sent, and what it cost. A name of a model stays only in the
  cost, and there only when it is known without the question: a Host offers it, or another Run that is no question used it. A column or key that is added later is
  therefore forgotten. The snapshot of what was sent is made anew as a valid one with its ids, times, state and counts, and nothing else of its schema. An id stays by its form alone, because only
  the server writes the fields that keep one, from its own rows (in the cost: the Run's profile and the job or step that ran it), so it can carry nothing of the question. A test puts a sentence, a long word and a short word into every text column and JSON key of these tables and every text place of the snapshot's schema, looks for them in every table
  of the database, and fails when a further table names the Run; another asks real questions and looks for their words everywhere. The model's provider keeps what its own terms say.
- **Shown to nobody else, and in no other read.** A Run of this kind is *withheld* (`withheldPredicate` of the Run's entity, B73): the one gate that every read of
  Runs asks answers no for it, to its owner and to oversight alike. So it is in no list, detail, trace, search, attention, export or read of the Assistant,
  before and after it is forgotten. What it cost is spending and no content: tokens, cost, model and time stay visible to whoever oversees the spending of that Space and
  count in every total, but the usage row names the Run, and what it could be found by, only to the person who asked. Its owner has the question's own reads, and may follow its turn and stop it (`getFollowedRun`), the first only while they can
  read the document. A job that names such a Run, the one that forgets it included, shows its payload, result, error and events to nobody, not on the home page and
  in no notice of a failed job (`jobs/withheldJobs.ts`). A test asks every GET route of the server for the words, as the owner, as an admin with full oversight and as the owner of the document's Space.
- **Citations.** The rules ask the model to write `[[p:N]]`, N being the number of the page in the
  file. The server reads them from the finished answer and returns those whose page was sent; any
  other is shown as nothing. A citation is `{ version_id, page_index, open_path }` and opens the page.
- **An answer is untrusted text.** The panel checks a page again before it makes a button of it. A picture in an answer is its words alone, so
  nothing is loaded, also not from this server. The name of a file in it, and a link to any place in this app, is its words alone too. A link to an outside address asks before it is followed, as in a conversation.
- **Text documents.** The text reader has no panel in this version; its selections have other anchors.
- **While it is answered** the words come through the turn stream. A question has no thread, so they are only in the memory of
  the server (at most five minutes) and forgetting drops them. When the stream is refused the panel asks for the finished answer until it is there.
  **Stop** cancels the Run.

**In the panel** (`components/pdf/questions/`):

- One button in the selection toolbar opens it; the task is chosen there, so that the toolbar stays small on a phone. An area and the
  whole document are chosen in the panel. Nothing of the PDF is read for a question before the person has said what it is about.
- It takes the place of the annotation panel, with a button to change between them. The place that is asked about is framed on its page. An area marked
  for a question is not an annotation.
- The preview is asked again when the place or the model changes, and Send is off until it is there. The panel says that earlier questions go
  along and shows them on demand; *Clear these questions* empties it. Closing the PDF does the same: nothing is stored in the browser.
- An answer can be corrected before it is saved. A citation is kept in saved text as "(p. N)" with the printed page number. The model is asked for
  plain writing, because annotations and references are plain text.
- The panel takes the keyboard when it opens and gives it back when it closes, and tells a screen reader when the answer is there.
- No shortcut key, and no question from an existing annotation, in this version.

**Saving** is the person's act and an ordinary write of the Reader:

- *Save as annotation*: the selection or area with the answer as its comment. The annotation is
  the person's, the comment has `origin = 'agent'` and the Run. The person may correct the text first.
- *Add to note*: a reference of kind `answer` in the document's note, holding question, answer and
  pages in `reader_note_excerpts`. It lives by the rules of 5.4 like a quote: the body holds only
  its id, whoever cannot read the document sees the neutral placeholder, and search and models get nothing of
  it. An answer about a whole document can be added only to the note.

The server accepts the Run's mark only for a finished question of this person about this document, and an annotation only on the very anchor that
was asked about (the Run holds its hash, of the place, the quote and what stands around it), which is why it is `verified` from the start. An answer of more than 20,000 characters has to be shortened first.

#### Agent actions

Six, in the pattern of the file actions (storage design, section 12). A turn is admitted by the
same `AgentTurns`: the person's own direct instruction, their personal Assistant for documents of no
Project, a conversation of the Project for its documents, the egress setting asked at entry and at
the end, tainted context refused for writes, one receipt for each request, replay judged again.

| Action | Does |
| --- | --- |
| `reader.annotation.list` | The verified annotations of one document with their comments, 50 a page |
| `reader.annotation.add` | `{ file_id, page, quote, color?, comment? }`: finds the quote on that page, exactly once |
| `reader.annotation.comment` | A comment on an annotation of the person that is private |
| `reader.annotation.note` | Puts an annotation into the person's note of the document |
| `reader.note.read` | The blocks of that note in order: position, block id, kind, the quotes that a model may have, and the revision. Not the person's own words |
| `reader.note.organise` | Orders the blocks of that note and puts headings between them |

- **Only when asked.** Unattended, delegated and scheduled Runs are refused (`assertDirectInstructionActor`).
  The tool descriptions say that the person must have asked for it in this message; no rule can prove what a sentence asks for, so the limit and the receipt are the second guard.
- **Only of the newest version** that the person reads. Annotations of earlier ones stay in the app: to comment on one or put it into the note is 409 `annotation_of_earlier_version`.
- **Twenty writes a turn** for the four that write, in every place.
- **Private.** What an Agent adds is private to the person; the action has no field for sharing and never makes
  a comment on a shared annotation: that would be read by the Project. The person shares it in the app. It comments on, and puts into the note, only
  the person's own private annotations (409 `annotation_shared` for their own shared ones, 404 for anybody else's).
- **A shared conversation** lists only annotations that are shared with the Project, and there the two note actions are
  refused, because the note is the person's own, and so is the comment (`reader_shared_conversation`): the annotation it would stand on is private. The quote of an added annotation is what the caller wrote, so its answer
  tells nothing new.
- **Quote to place.** Two writings are equal when the text that people read of them is (`pdfReadText`, which also makes the quote that is shown): a line that ends
  in a hyphen inside a word goes on behind the hyphen, a soft hyphen is gone everywhere, a ligature of letters is its letters (what stands for a word, a phrase or a sign stays), white space of any length is one space, and between Chinese or Japanese lines none.
  An empty line ends a paragraph and joins nothing. The hyphen itself always counts: at a line's end nobody can tell `exam-ple` from `well-known`, so both are shown, and have to be quoted, with it,
  in the browser and on the server alike; `quote_not_found` says so. Nothing else is equal:
  "not a" is not "nota", "1 2" not "12", "cafe" not "café", and no part of a ligature or of a letter with its mark is found
  (`reader/quotePlace.ts`). So a model may write the quote as it reads it. None is `quote_not_found`, several `quote_ambiguous` with their count; the Agent then gives a longer quote. The rectangles
  follow from the text items as in step 4 of 6.3, with each letter's place by its share of the
  item's width, because the server has no fonts to measure with; a line can be off by a letter at its
  ends. The annotation is `verified` from the start. A page that turns its text, or has vertical text, is refused as `quote_place_unknown`.
- **The words of the note** come from the Note reads that exist (`notes.get` names the same block ids), with the person's grant for them. A second way
  to them would go around that grant and around the rules for text from Sources. The note lies in the person's Personal Space, so a Run of another Space is named by the reference and not by the Note's version; reading its blocks
  and organising it work where the conversation is there too, and elsewhere answer `note_elsewhere`; adding an annotation to it works everywhere.
- **Organising** names every top-level block of the note once, by its position and the revision it was read at, and
  may put headings of up to 200 characters between them. A block that is missing or named twice refuses all, so nothing
  can be lost, and the Note keeps its earlier version.

Import is `file.import`, which exists. There is no action to remove, archive, share or edit.

**Reuse / Dependency Check.** No new dependency. Reused: the closed Agent Run of work documents with
`closeReadingContext`; the turn stream; the Assistant's model choice; the media store of conversations for the image; the cover
process as the way to read an untrusted PDF; the gates, the note reference and the operation core.
Considered and refused: a hidden conversation for the panel, because conversations are kept, listed and
summarised; a direct call to a provider, because the Assistant may have none and it would go around the Run's checks; a search
index of its own; an AI block in the Note body, because the body reaches everybody who reads the Note.

## 6. Viewer

### 6.1 Is native selection good enough?

**The browser's selection is, its mouse is not.** Measured on 2026-12-25 in Rainver's own viewer
in the built application, on the Library Reader page and the Artifact page (section 10.1), in
Chromium 143, Firefox 144 and WebKit 26, headless on Linux, 1280 × 900.

With the browser following the mouse on its own, three things went wrong in the first run:

| Drag | What the browsers selected |
| --- | --- |
| Released in the blank after a paragraph's short last line | Without that last line, in all three |
| Pressed or released between two words, in a file whose words are separate runs | From the start of the page in Firefox; a line too few in Chromium |
| Pressed 3 to 20 px beside a column (bare page, before) | Nothing or up to 69 lines |

So the engine follows every plain mouse drag over the page itself and only sets the browser's
selection (section 6.3, step 0). What is selected is still the browser's selection: it paints it,
copies it, and extends it by keyboard and by touch handles. With that:

| Drag | Result, each of the three browsers |
| --- | --- |
| 252 drags at 80 to 200%, half of them backwards, in two-column pages of whole-line and of single-word runs | None collapsed; all exactly the lines meant |
| Into the gutter, into the blank after a short line, from there, held above the window | Exactly the lines meant, none across the gutter |
| Held below the window | The same in Chromium and WebKit; Playwright's Firefox tells the page nothing of a mouse there |
| Left column into the right, onto the next page | Reading order; two parts; the text equals the browser's |
| 64 presses 3, 6, 12 and 20 px beside the column, at two speeds | Exactly the lines meant |
| 42 drags in a real two-column pdfTeX paper (pdf.js `tracemonkey`), 18 of them pressed beside the column | None collapsed, wrong or across the gutter |

A file whose text runs row by row across both columns still selects both: 11 rectangles for 6
lines. If real papers with bad order turn up often, character-level selection is the plan's next
step; it would produce the same anchor.

**What stays the browser's, and what that costs.** Only a plain drag of a mouse is followed (section 6.3,
step 0). Everything else that selects is native: the keyboard and assistive technology, a second or third click
and a drag that goes on from one, a press with a modifier key such as a shift-click, a finger, a pen, and a press
on text that does not stand upright in the window, which vertical writing never does. There the gaps of the first
table remain: a boundary beside a line may take in another column or leave a line out. The person sees what is
selected before anything is saved, and the anchor is always exactly that. A drag that selects by whole words after
a double click is the most likely to be missed; it is left until someone meets it, for following it means
rebuilding the browser's own word and line rules. A followed drag also ends where the page it began on is no longer
drawn: its text is gone from the document, and the selection stays as it last was.

**Browser tests must press on whole pixels.** A press between two physical pixels, which no
mouse gives, makes Chromium's own selection collapse in about one of ten drags.

### 6.2 Accuracy

In the same runs, on a Core i9-13900:

| Measured | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| One selection at zooms 0.8 to 2.5 and in turned views, farthest coordinate | 0 pt | 0 pt | 0 pt; 0.49 pt where the font cannot be measured |
| The same text on the eight page kinds: `/Rotate` 0, 90, 180, 270, a crop box, crop with rotation, negative origin, `UserUnit` 2 | 0 | 0.002 | 0; 0.37 where the font cannot be measured |
| The mark drawn on those pages at 70, 100 and 130%, against the text's known box | 0.18 px | 0.23 px | 0.18 px |
| Edges of 1,187 words against the font's own widths, in font sizes: median / 95% / worst | 0.007 / 0.020 / 0.033 | below 0.001 | below 0.001 |
| Edges of 2,248 words of the real paper against MuPDF | 0.007 / 0.040 / 0.110 | 0.004 / 0.043 / 0.120 | 0.004 / 0.043 / 0.120 |
| Marks against the text layer's box, after zoom, turning and 25 pages away and back | 0 px | 0 px | 0 px |
| Time a page is shown without its marks while zooming | 0 ms | 0 ms | 0 ms |
| Building the selection of a whole page, 108 lines (median of ten) | 7 ms | 4 ms | 13 ms |
| Drawing 500 marks of five lines on one page (median of ten) | 3 ms | 7 ms | 11 ms |

A font that the file does not carry is measured in the one pdf.js draws instead: 84 words of a
file with such text, and with spaces that have no character, were at most 0.10 font sizes off.
The browser's fraction remains for vertical and right-to-left text and for a font pdf.js does not
name; a page in vertical Japanese was looked at and lies on its ink. Arabic was not measured.

### 6.3 Selection to anchor

0. **Mouse drags.** The engine follows a drag of the primary button from the press to the release:
   it finds the line meant and the place between two letters nearest to the pointer, and sets the
   browser's selection from the press to there. The line meant is the nearest one, or rather the
   one at the pointer's height in the same column, so the blank after a short line belongs to it;
   the middle of a gutter belongs to the column where the drag began. Held above or below the
   window, the pages go on. A letter is what a reader takes for one, never half of a pair or an accent
   without its letter, and lines are measured again when the page is drawn for another zoom meanwhile. The press puts the
   keyboard into the pages, as the browser's own would. Touch, the keyboard, a second or third click, a press with a modifier
   key, a press on a link and one on text that is not upright in the window stay native.
   Merely moving the caret after the browser's own press did not work in Chromium.
1. On `selectionchange`, wait 100 ms without another, and never while the mouse button is held. Read **every** range.
2. For each touched page whose text layer is drawn, pair the text layer's spans with the page's non-empty text
   items by order. Spans are the children of `.textLayer` or `.markedContent` that are
   not themselves marked content or images. **Do not use `role="presentation"`:** pdf.js
   removes it next to links, which left 147 spans for 167 items in one paper. If the
   counts differ, refuse the highlight; never guess.
3. Offsets are the characters before each boundary, counted with a `Range` over the
   span, plus the item's start from the table of 2.1. Counting text nodes fails when a
   boundary sits on an element. Built-in find splits spans and does not disturb this.
   pdf.js draws no span for an empty item and a `<br>` after `hasEOL`, so a boundary can lie
   on a `<br>`, a marked-content element or the layer itself. Then the start moves to the
   start of the next non-empty item and the end to the end of the previous one, in item
   order. If the start is then not before the end, the page has no part. Last, trim white
   space as in 2.1. The page's text is waited for; where the page lies is read after that. A page
   whose text cannot be read is `unreadable`.
4. The item's transform, width and height give the line's place, whatever its angle. The position inside the
   item is measured with the font pdf.js draws it with, on a canvas, letters only; the rest of the
   item's real width lies between its words, or between its letters when it has one word. The font
   of the file, or the one that stands for it, is known by its name (`fontExtraProperties`). When that font is absent, or
   the text is vertical or right to left, use the browser's fraction.
5. Clamp to `view`. Join neighbours in text order when they overlap by half the smaller
   height and the gap is at most 1.2 heights. Split the overlap of two adjacent lines at
   its middle. Never sort rectangles to rebuild text.
6. More than two pages, 500 rectangles or 20,000 characters: say so and offer nothing.

The result is kept as data. The toolbar acts on it even if the page is recycled.

### 6.4 Overlay

- The engine places one `<svg>` inside `.canvasWrapper`, after the canvas and below `.textLayer`,
  sized 100% of the page. pdf.js keeps the wrapper while it draws a page again for another
  zoom, so the marks never go away in between.
- **Transform.** One call gives everything:

  ```text
  vp  = pdfPage.getViewport({ scale: 1, rotation: pageView.viewport.rotation })
  svg = viewBox "0 0 vp.width vp.height", preserveAspectRatio "none"
  g   = transform "matrix(vp.transform)"         // all six numbers, in order
  rect: x = x1, y = y1, width = x2 - x1, height = y2 - y1    // raw user units
  ```

  `vp.transform` contains the flip of the y axis, the offset of the crop box, `/Rotate`
  with the viewer's own rotation, and `UserUnit`. Nothing else may correct for them. The zoom
  is not in it: the SVG follows the page's box.
- **Pointer to page.** `vp` has scale 1, so a pointer offset in CSS pixels must be scaled first.
  One function does it, for hit testing, for the area tool and for the fallback of 6.3:

  ```text
  box    = page.getBoundingClientRect()                      // the page as displayed now
  local  = ((clientX - box.left) * vp.width / box.width, (clientY - box.top) * vp.height / box.height)
  [x, y] = vp.convertToPdfPoint(local.x, local.y)
  ```

  Without the two factors the point is wrong at every zoom, 100% included, because a browser
  shows a PDF point as 96/72 CSS pixels. The box is that of the page's element, not `pageView.viewport`,
  so the point and the drawn mark round alike.
- **When it draws.** On `pagerendered`, when the page is new or turned; **and at once in `setMarks`**, for each page that is drawn now and whose marks
  changed. A new highlight, another colour or a deletion must not wait for the next zoom.
  Both call the same function, which replaces the page's one SVG. Nothing runs on scroll.
- One path per annotation holds all its rectangles and has the opacity. An
  annotation never darkens itself, and two overlapping ones stay distinct.
- `mix-blend-mode: multiply` follows the **page's** appearance. Pages are white in both
  themes, so both use it. A later dark page mode maps the colour names again.
- The overlay takes no pointer events. A click without a selection is converted to user
  space and tested against that page's rectangles; the smallest hit wins, and another
  click takes the next. The PDF's own links go first. A swipe or a text selection over a
  mark is therefore never disturbed.
- Annotations are grouped by page once per change. The first request covers the pages
  around the opening one; the rest follow, one request at a time.

### 6.5 Tools

All of it is built. As built it differs or says more in this:

- A comment on selected text makes the highlight first and then opens its empty comment field, as in the text
  reader. The create request's own `comment` has no caller in the web app yet.
- `h` takes the colour used last, yellow at first. The writer can change the colour later; a label can only be given
  before the highlight is made.
- The browser's own selection is drawn by pdf.js. In Firefox pdf.js uses a backdrop filter that did not show, so
  the style sheet sets one tint for all browsers.
- An area has the colour used last and no first comment; it is saved at once, with a way to open it. Below the pages a line
  says how to mark one and has **Cancel**. An area too small to save is dropped and the tool stays on. The arrows move
  by 5 pt, and the box starts in the part of the page that is in view.
- The document note is opened from the panel's head, the toolbar being full on a phone. A bookmark has no colour.
- In immersive mode the panel closes, and opens again when it is asked for or a mark is pressed. The text reader keeps it hidden.
- The help lists every action for both readers and names those that work in one only, because a key taken by one
  is taken in both.
- "Go to page N" for an earlier version's page counts as moving, so that place is then saved.

- **Selection toolbar.** Five colours, comment, copy, and the way to the Agent's panel (5.5). It reacts
  to the settled selection, never to `mouseup`, so handles and the keyboard work.
  - With a fine pointer it floats by the existing `floatingToolbarStyle`. That function
    has the text toolbar's widths built in; it takes the width as an argument instead, and
    the text reader passes its own. The rectangle comes from `rectOf` (6.6), asked again on
    `updateviewarea`. When the selection's page is not drawn or is out of view, the
    toolbar docks.
  - With a coarse pointer it is always docked at the bottom, clear of the system's menu.
- **Area.** A toolbar mode for one area. Only while armed does its layer set
  `touch-action: none`. The area belongs to the page where it starts and is clamped to it
  while drawing. It needs 10 pt per side and 8 px of movement. Escape ends the mode;
  `pointercancel` drops the drag. Without dragging: tap two corners. With the keyboard:
  Enter places a box in the middle, arrows move it, Shift with arrows resizes it, Enter
  saves.
- **Panel.** `ReaderInspector`, its comment threads, drafts and filters are reused, in page
  order. Each entry is a button naming type, colour, page and quote, and jumps to its place.
  This is the accessible route; the marks are hidden from assistive technology. The bookmark
  list and the document note are here too. For the reuse to be right:
  - The inspector takes presentational entries `{ id, type, color, label, quote, place,
    author, mine, shared, comments }` and a set of capabilities per entry. An action
    without its capability is not drawn. Each reader builds the entries from its own DTO.
  - PDF entries never have "make evidence", "propose knowledge", "propose memory" or
    "adjust range", which the server refuses. Changing, sharing and removing exist only
    on the person's own.
  - `area` gets a name and a filter. The "unverified" mark is not shown for PDFs, where
    every anchor has that state. Comments show the writer's name instead of the user id.
  - The list arrives in pages. A draft or a selected entry is dropped as "gone" only
    once **all** pages of the current version have been loaded without it.
- **Immersive mode** is the existing focus mode, moved from `ReaderWorkspace` into a hook
  both use. It is only ever switched by the person.
- **Earlier versions.** A quiet line, "N annotations on earlier versions", opens the list
  of versions; each opens that version with its own annotations, still editable.
- **Pages without text.** Decided per page. The highlight action says why it is not
  available, and area, bookmark and note stay available.
- **Order at opening:** an explicit annotation, then an explicit page, then the saved
  position, then the first page. An explicit link does not overwrite the saved position
  until the person has read there.
- **Shortcuts** come from `readerShortcuts.ts`: `h`, `n`, `f`, `/`, `[`, `]` as in the text
  reader, plus `a` for area and `b` for bookmark.
  - Each action names the readers it works in. `area` and `bookmark` do nothing in the text
    reader.
  - Today a stored key map that lacks an action is invalid as a whole. With two new actions
    that would silently reset every changed shortcut. A missing action takes its default key
    when the person has not given that key to another action, and otherwise has no key until
    they choose one.
  - "No key" is stored as `""`. `validReaderKeyMap` accepts it for a configurable action and
    leaves empty keys out of the duplicate check; real duplicates stay invalid.
    `readerShortcutAction` skips actions without a key: today it turns any shifted key into
    `""`, which would then match them. Help and key hints say "not set".
  - `/` and `[` call the surface's `openFind` and `toggleOutline`.
- Targets are 24 px, or 44 px with a coarse pointer.

### 6.6 The public seam

`PdfViewer` keeps rendering, paging, zoom, find and outline, and knows nothing about
annotations or permissions. It keeps the `source` property the storage design gives it
(`{ byteLength(signal), readRange(start, end, signal) }`), its `documentKey` and its opening page.
`onTextSelection` is gone; there is one surface instead. The file store's viewer package built it
(`components/pdf/pdfSurface.ts`) with `pageCount`, `pageBox`, `pageLabel`, `goTo`, `place`, `onPlace`,
`openFind` and `toggleOutline`. The annotation engine added `onSelection`, `onPagePress`, `rectOf` and `setMarks`
(`components/pdf/annotations/annotationSurface.ts`), the tools `selectArea`, `pageAnchor`, `hasText` and `onCurrentPage`, and
the panel's questions `areaImage` (section 7).

```ts
interface PdfPageBox { view: PdfRect; rotate: 0 | 90 | 180 | 270; user_unit: number }  // 2.1 makes it the protocol's
interface PdfMark { id: string; color: string; selected: boolean; area?: boolean; parts: { page_index: number; rects: PdfRect[] }[] }

interface PdfSurface {
  readonly pageCount: number
  readonly pageBox: (pageIndex: number) => Promise<PdfPageBox>
  readonly pageLabel: (pageIndex: number) => string | null
  goTo(place: { page_index: number; rect?: PdfRect; x?: number; y?: number }): Promise<boolean>   // whether it got there
  focus(): void                                                                // puts the keyboard into the pages
  place(): PdfPlace
  onPlace(listener: (place: PdfPlace) => void): () => void                     // from updateviewarea
  // Settled; null when empty, with the reason when text is selected that cannot be marked.
  onSelection(listener: (selection: PdfAnchorV1 | null, refused?: 'too_long' | 'unreadable') => void): () => void
  onPagePress(listener: (press: { page_index: number; x: number; y: number }) => void): () => void
  rectOf(parts: PdfMark['parts']): DOMRect | null      // client pixels; null when no part is drawn and in view
  setMarks(marks: readonly PdfMark[]): void            // the full set; draws at once, 6.4
  selectArea(signal: AbortSignal): Promise<PdfAnchorV1 | null>                 // a later call ends the one before
  pageAnchor(pageIndex: number): Promise<PdfAnchorV1>                          // for a bookmark
  hasText(pageIndex: number): Promise<boolean>
  areaImage(area: { page_index: number; rect: PdfRect }, mostBytes: number): Promise<Blob>   // drawn anew from the PDF, 7
  onCurrentPage(listener: (pageIndex: number) => void): () => void             // the page that the page field names, at once and on change
  openFind(): void
  toggleOutline(): void
}
// PdfViewerProps: onSurface?: (surface: PdfSurface | null) => void
```

A jump is over only when `place` is where it led. Whoever moves the pages while its page is still
read ends it: it goes nowhere, and only where they moved counts as their place. A jump is held to its place for three seconds while pages above it get their real size: pdf.js
learns the size of a page when it first reads it, and WebKit does not keep the place by itself.

**Life of a surface.** One surface belongs to one opened pdf.js document.

| Event | What the viewer does |
| --- | --- |
| `pagesinit` | `onSurface(surface)` |
| "Try again" or "open" after the document closed, another `documentKey`, another account, failure, access lost, unmount | `onSurface(null)` **first**, then its listeners, timers, a pending `selectArea` (answers null) and the overlays are removed, then pdf.js is torn down |
| A new document after that | A **new** surface. The host calls `setMarks` again and restores the place it last heard |
| A call on an old surface | Does nothing: `rectOf` and `selectArea` give null, `place` gives the last place |

A failed range that the viewer itself repeats, with the drawn pages kept, does not end the
surface. Neither does "load again" after that: it asks for the missing parts of the same open
document. A new version found while reading (another `ETag`) closes the document and offers to open it.

**`PdfReader`** composes the viewer with toolbar, panel, position and note. It takes
`versionId: string | null`, `confirmAccess` (below), the viewer's props and what the host page
adds; `versionPath(openPath)` puts that page's own parameters on another version's address. On the Artifact page `versionId` is the address's `version`, or the Artifact's own
`file_version_id` without one. The Library Reader page, the Artifact page and later the Agent
panel use `PdfReader`; none touches pdf.js. It also takes `annotationId` from the address and
`annotationLink(annotationId, versionId)`, which gives the address of one. Without the second no link is offered.

- The file may already have a newer version than the one the host named. `FileSource.version()` tells the version
  from the `ETag` of the parts that were read, and annotations and place belong to that one.

- `versionId` is null while an upload is not committed. Reading, find and zoom work; the
  annotation tools and the note say that they become available after the upload, and no
  place is saved. After the commit the upload state names the version. The host sets
  `versionId` **without** changing `documentKey`, so the PDF is not opened again and the
  current place is saved from then on.
- When an annotation, position or note request answers 404 for the version, the marks, the
  list, the drafts and the selection are dropped at once and the tools disappear. That alone
  does not close the PDF, because an owner or admin may read the pages by oversight (4.1).
  `PdfReader` asks the host once, through `confirmAccess(): Promise<boolean>`, to read its own
  description of the document again. False puts the viewer in its "no access" state. True
  leaves the pages readable, with the line "Annotations are not available to you here".
- A PDF without a file version, such as a Run output, uses `PdfViewer` alone.

`components/pdf/annotations/geometry.ts` is pure and tested without a browser; the
display quote, page text and sort order live in `packages/reader-document`.

## 7. Region image for the Agent

Built in 3.2, in the browser, from the open document; never from the screen canvas:

```text
base  = page.getViewport({ scale: 1 })                 // includes /Rotate and UserUnit
r     = both corners through base.convertToViewportPoint, then min and max
scale = min(1568 / longer side of r, 300 / 72, sqrt(5,242,880 / area of r))
pad r to at least 200 px at that scale, inside the page, then compute scale again
vp    = page.getViewport({ scale, offsetX: -r.x * scale, offsetY: -r.y * scale })
canvas = ceil(r.w * scale) x ceil(r.h * scale)
```

1568 px is a setting of the model; the pixel limit is what pdf.js uses on phones. The
image shows the page as displayed, with the PDF's own marks and without Rainver's. It is
sent as PNG and deleted with the question. A picture over the byte limit is drawn again at 0.7 of its size. The panel shows
it whole, scaled down, with room around it and its size in pixels, so that a line which the area cuts is not taken for a picture cut by the panel. The text sent with it is every word whose centre lies in the
region.

Measured in Chromium: a strip on the eight page kinds gave the same picture, turned as the
page is; the cropped page's image equalled the uncropped one's in size and ink position. A
column of a paper was 1005 × 1250 px, 147 kB; part of a scan 1250 × 1250 px, 175 kB; a
10 pt square was padded to 200 × 200 px; a whole Letter page was 1212 × 1568 px. Rendering
took 2 to 15 ms. A phone was not measured.

**Quotes for a model.** The server's `unpdf` 1.6.2 (pdf.js 5.6.205) gave text identical to
the browser's on all 40 pages compared of the five two-column files, although the versions
differ. 3.2 can therefore prove a quote by extracting that page, comparing the slice, and
setting `anchor_state` to `verified`. A quote that does not match stays usable by the
person and is withheld from the model. Two samples with fonts that are not embedded
differed; the server was run without the character maps the browser has.

## 8. Reuse / Dependency Check

- **Existing repository capability found?** Yes: Reader annotations, threads, visibility,
  write fence, operations, positions, document notes, inspector, toolbar placement,
  drafts, shortcuts and focus mode.
- **Existing installed dependency found?** Yes: `pdfjs-dist` 6.5.438 (Apache-2.0) for
  viewports, text content, destinations and events.
- **Mature external option evaluated?** In the
  [survey](pdf-annotation-survey.md#31-reuse--dependency-check): the
  `react-pdf-highlighter` family (MIT), Hypothesis (BSD-2-Clause) and EmbedPDF
  (Apache-2.0). None is ported. Zotero reader, Readest and KOReader (AGPL-3.0) were not
  used as code.
- **Chosen approach:** extend the Reader; build the geometry and overlay on pdf.js.
- **Why:** the needed geometry is small, the published versions have the defects the
  survey lists, and a second viewer is forbidden by policy. No dependency is added.

## 9. What this needs from the file store

The [file storage design](file-storage-design.md#3-how-a-byte-is-authorized) defines everything
2.1 needs. This section says how it is used; the shapes are defined there.

**Rules relied on:**

1. A version is immutable, has a stable id and an `ordinal`, and `file_versions` has
   `unique (id, space_id)`. A purged file, its versions and its uses stay as rows; foreign
   keys are `NO ACTION`.
2. A use shows its `first_ordinal` and later versions only.
3. A file has one holder, so one Project or none, and that never changes.
4. A Source item can be used again with another file. That is a new use row, and the old
   one stays with the old file.
5. A trashed file has no active use. A restore brings back every use it lost, or none.
6. Writers lock Projects and people, then the rows the gates consult, then files. Going back is
   refused, so a transaction locks a version once (4.1).
7. A new version needs the manage right on every active use, and must be a PDF when one use is
   a Source item. A file used only as a Project document may get a version that is not a PDF. It
   has no PDF tools, and the annotations on its PDF versions stay reachable from the list of
   versions.
8. The Source site writes a raw snapshot for each version, so `pdf=<snapshot>` and
   `file_version_id` name the same bytes. An Artifact that a raw snapshot names is opened
   through the item's gate.
9. The viewer's `source` shape, its states per answer, and the change from an upload to the
   committed address without opening again. After the commit the upload state returns the
   version id and `open_path`.

**Facade calls:**

| Call | What this design does with it | Built in |
| --- | --- | --- |
| `readVersion(db, reader, versionId)` | The document gate for reading, always with `includeOversight: false`; null is 404. Its `project_id` and its `uses`, each with `visibility`, `access_level` and `open_path`, decide sharing and `can_share` (4.2) | 1.3b |
| `readableVersions(db, reader, fileId)` | `other_versions`, `earlier` and the list of versions in 6.5, also alone. Newest first, each with an `open_path` that opens that version | 1.3b |
| `lockVersionForUse(tx, { spaceId, userId }, versionId)` | Every write of section 5 and every guarded change of 4.3, once per transaction. It reads as the person alone. Null is 404; changed uses are 409 `operation_conflict` | **2.1** |
| `documentKeys(db, spaceId, …)` | The note resolver, after the document gate. Null for an item without an active file. The ids are never shown | **2.1** |
| `versionsShown(db, items)` | Reading progress, at most 500 items per call; an item without an active file is left out | **2.1** |
| `registerVersionDependent({ owner, purge })` | The purge of 3.4, after the file's lock and before its rows change. It locks no Project, person, account, endpoint or file | 1.2a |

The three calls marked 2.1 have no caller in step 1, so 2.1 builds them in `files` as its first
step, by the contracts there. Only `reader` calls `documentKeys` and `versionsShown`; an
import-boundary test pins that. If a shape changes, only the Reader's gate, lock, resolver and
progress functions change.

**Added in 3.2.** `lockVersionForUse` takes one `GateClosure` of further rows, which it locks before the
file, and `readPdfPages` gives the text items of pages (5.5).

## 10. Packages and acceptance

2.1 stays one package. 2.2 is divided: the drawing and selection core must be right before
more tools rest on it, and both halves need their own browser checks.

| Order | Package | Delivers | Accepted when |
| --- | --- | --- | --- |
| 1 | 2.1 Backend | **First** `lockVersionForUse`, `documentKeys` and `versionsShown` in `files`. Then the migration, `file_version` in gate, fence and writer, policy guard, list, detail, position, shared progress function, document-note resolver, purge dependent, protocol, typed web client, `file_version_id` on both PDF descriptions | API tests pass; existing Reader tests pass unchanged; nothing visible changes |
| 2 | 2.2a Engine | **First 10.1.** Then the shared pure functions, surface, selection, overlay, highlight, comment, panel, sharing, links to an annotation, position restore; both host pages on `PdfReader` | 10.1 is recorded as passed; a person highlights, comments, reloads and jumps back on desktop in three browsers and both themes |
| 3 | 2.2b Tools and touch | Area, bookmark, document note, immersive mode, earlier-version line, keyboard area, touch layout, load of a large file | The plan's first-version list is complete; the device checks below are run or listed as not run |

2.1 needs 1.3b (recycle bin, several versions, `readVersion`, `readableVersions`), which itself
follows 1.3a (existing PDFs have versions), and 1.2a (purge and its dependents). 2.2a needs
1.4b, because range loading changes how the viewer opens a file.

### 10.1 First step of 2.2a: the measurements in Rainver's viewer

Section 6 was measured on a bare page. Rainver's `PdfViewer` adds its own style sheet,
layout, find bar, lazy loading, page recycling and range loading. 2.2a therefore starts with
a minimal engine, selection to anchor and overlay without toolbar, panel or saving, inside
the **real `PdfViewer`** of the running application, on the Library Reader page and the
Artifact page. It repeats these in Chromium, Firefox and WebKit, with the same PDFs or ones
built the same way:

| Measurement | Must hold |
| --- | --- |
| Drags pressed on whole pixels, at least 150 per browser, zooms 80% to 200% | No collapsed selection |
| Two-column drags: within a column, backwards, ending in the gutter or below the window | Exactly the lines meant, no rectangle across the gutter |
| Left column into the right; onto the next page | Reading order; two parts; `exact` equals `Selection.toString()` after **all** white space is removed from both, because the browser's line breaks are not those of the page text |
| Presses 3, 6, 12 and 20 px beside the column | Exactly the right lines with step 0 of 6.3 |
| The same selection at zooms 0.8, 1, 1.5 and 2.5 and in a turned view | Each coordinate differs by at most 0.05 pt in Chromium and Firefox, 0.6 pt in WebKit |
| The same text on the eight page kinds: four values of `/Rotate`, crop box, crop with rotation, negative origin, `UserUnit` 2 | Each coordinate differs by at most 0.05 raw user units in Chromium and Firefox, 0.6 in WebKit |
| The drawn mark on those pages, at 70%, 100% and 130% | Each edge within 1 CSS px of the text item's known box, taken through the page's displayed box. A screenshot shows it on the ink |
| Click on a mark at 70%, 100% and 240% | Hits that annotation, and nothing 3 px outside it |
| A page with links; built-in find with marked hits while selecting | Spans and items still pair; offsets unchanged |
| **Range loading**: a file of at least 100 pages opened by a link to its last page while the rest is not loaded; then a jump to a page never drawn | The anchor equals the one from the fully loaded file, and marks are there when each page first appears |
| Overlay after zoom, turning, 25 pages away and back, and `setMarks` without any render | Present, once, within 1 CSS px of the text layer's box. The time without marks while zooming is recorded |
| Word edges against known glyph positions, horizontal text in embedded fonts, at least 500 words | Median at most 0.05, 95% at most 0.15, worst at most 0.30 font sizes. Fonts that are not embedded, vertical and right-to-left text: recorded, no limit |
| Building a selection of a whole page; drawing 500 marks of five lines on one page | Median of ten at most 100 ms each. The machine is recorded with the figures |
| Both themes, both host pages | Screenshots looked at |

**Result, 2026-12-25: every row holds in Chromium 143, Firefox 144 and WebKit 26.** The figures are in
6.1 and 6.2. The rest:

- Clicks: 140 per browser, on a mark at 70, 100 and 240% and 3 px outside each of its sides, on all eight page
  kinds. Every one hit or missed as it should.
- Links and find: spans and items pair, offsets and rectangles are unchanged with marked hits, and a
  drag over links selects their text.
- Range loading: a 120-page file of 12.1 MB, opened at its last page, had read 1.4 to 1.5 MB; its anchor equals the one after
  the whole file was read, and a page never drawn before had its marks when it appeared.
- Screenshots of both pages in both themes were looked at.

They did not hold at once. The first engine left the drag to the browser unless it was pressed beside a line; the
rows for exact lines then failed in all three browsers, as 6.1 tells. The engine now follows
every mouse drag. That uses the mechanism of step 0 for more presses; it is not character-level
selection, whose selection is no longer the browser's. Two more faults were found and repaired there: a
report in the middle of a drag, and in WebKit a jump that landed on the wrong place when pages differ in size.

The rows are kept as tests in `apps/web/src/__tests__/pdf-annotations.browser.mjs`. The real papers are not in the
repository; their figures come from a script that is not kept.

**Guides to update.** 2.1: `READER.md`, `DATA_AUTHORITY_MATRIX.md`,
`SECURITY_AND_ACCESS_BOUNDARIES.md`, `POLICY_ENFORCEMENT_INVENTORY.md` if a policy action is
added. 2.2: `READER.md`, `modules/library.md`, `ARTIFACTS.md` and the reuse index.

### Tests

*2.1, on the shared PostgreSQL:*

- Create, list, update, archive and restore for each type; each row of the table in 2.2
  refused, including two pages that are not consecutive, a rectangle that is empty after
  clamping, a wrong pair of type and target, and U+0000 and a lone surrogate in **each** stored
  text.
- The first comment and its highlight written together or not at all.
- The access table of 4.1, one case per row and for both use kinds, including the
  thread, comment and position routes; a use whose `first_ordinal` is above the version; a
  file with one readable and one unreadable use. An owner in each oversight mode who can open
  the PDF only by oversight gets 404 on every route of section 5.
- The guard, for **each** guarded entrance of 4.3, a Task link included: an admin who is not
  the author, a member without access, an author who lost access. Each gets 404. `selected_users`,
  `summary`, grants, a cleared or other Project, a personal file, a private document, a use
  shared as a summary, and a shared use that does not show the version get 422. Taking a share
  back works after the document became private to the author.
- Every operation of section 5 and 4.3 on a real transaction, so that a second lock pass, or a
  Project lock after the file, fails the test.
- A shared annotation disappears for a member when the document becomes private.
- A policy change racing a trash, and two writers on one annotation through both services:
  no deadlock, and a conflict or not found, never a visible row.
- Every row of 4.4: status, and no Job row after a refusal.
- Every row of 5.1. Each code arrives in the HTTP answer; the same key repeats a refusal and a
  new key succeeds. Two bookmarks at once: one row.
- Each invalid `pages`, `limit` and cursor of section 5. A replayed position receipt.
- Trash hides everything and restore returns it unchanged; purge leaves no row and keeps
  the note.
- 5,000 annotations through the cursor: each once, in order, with a constant number of
  queries per page. A range that starts on the second page of a highlight returns it.
- Order of areas and text on pages with every rotation and `UserUnit` 2.
- The note resolver: the text reader and the PDF at once give one note; the note
  survives removing the item, and using the item with a new file; two notes from before give
  the same answer every time; a receipt replays after a use changed and after another note
  became the document's, and not for a note of the same id in another Space.
- Reading list and Library search show the same progress after reading the PDF, the
  text, and a file of another Space.
- Model paths return no file-version annotation, position or note. The two lists of 4.5.
- Migration over a database with annotations of all four types.

*2.2, without a browser:* line joining, splitting, clamping, sort order, display quote
(ligatures, CJK, hyphen, `10²`, a page break, the cut at 300 inside a surrogate pair), page
text (empty items with `hasEOL`, U+0000, lone surrogates), boundaries on a `<br>`, the SVG
transform and its inverse at several zooms for every rotation with a crop box, stored
shortcut maps without the new actions or with an empty key, and a shifted key while one is
empty.

*2.2, in browsers*, beside `pdf-viewer.browser.mjs`, in Chromium, Firefox and WebKit with
synthetic PDFs built by the test: the rows of 10.1 as lasting tests, a scan; a new
highlight visible without a zoom; "load again" and a finished upload with marks and place
kept; a draft kept while the list still loads; touch emulation: a swipe over a mark scrolls
and an armed area does not; a reader by oversight keeps the pages without tools; screenshots
of the Reader and Artifact pages in both themes.

*On devices, by a person:* iPhone and iPad Safari, the installed iOS app, Android Chrome and
the installed Android app: long-press, handles across lines and columns, the system menu,
pinch zoom, blend mode when zoomed, and selecting elsewhere after closing a PDF.

### Invariants to pin

1. `reader` is the only writer of the annotation, thread, comment, position and note-binding
   tables, except that `contentAccess` writes the policy columns and grants, for a file
   version only through the guard. The lists of 4.5 are fixed.
2. No response of any module contains anything about a file-version annotation unless the
   document gate passed in the same request, for the person alone.
3. Order columns come only from the server and equal a fresh computation from the anchor.
4. `exact` equals the page text at its offsets; a mismatch is refused, never repaired.
5. No code changes an annotation's `document_id`.
6. File-side locks are taken before any Reader row is locked, and once per transaction.
7. A saved rectangle never crosses from one line to another, or leaves the page.
8. A file-version quote reaches a model only when the server has proven it.
9. Drawing never writes, and no handler runs on scroll.

## 11. Open product points

None blocks a package. Each has a conservative default already designed.

| Point | Default here | Recommendation |
| --- | --- | --- |
| Changing the extent of a highlight or area later | Delete and draw again | Add area resizing if people ask |
| May a Project owner remove a member's shared annotation? | No; only its author | Keep, as for text annotations |
| May an owner or admin who reads a PDF only by oversight see its annotations or make their own? | No; they see the pages | Keep; oversight is for looking, and they can be given access |
| An author who lost access to a shared document wants to take the share back | Not possible until access returns; members of the Project still see it | Keep; an owner can make the document private or remove it |
| Sharing with chosen people | Not offered for PDFs | Keep until needed; the tables allow it |
| Annotations when a personal PDF is copied to a Project | None follow | Later: let the person choose some to copy |
| Opening a new version without a saved place | Offer the old page, do not jump | Keep |
| Fixed colours | Yellow, red, green, blue, purple; meanings are the person's | Confirm the five |
| Reading notes: a quote in a reference is not found by Note search, also not by its author | Not found; the search of 5.5 finds the annotation | Keep |
| Reading notes: every document's note has the same first title | "Document notes", as before 3.1 | Keep, because a title would name the document to whoever the note is shared with; the person can rename it |
| Reading notes: an annotation goes only into its own document's note | No choice of Note | Ask whether a Project note should be offered |
| Reading notes: text converted without the right to share cannot be edited in place | Shown as text with a source mark | Keep; type it out to change it |
| Reading notes: excerpts of what a connection delivered cannot be shared | Not offered | Keep until a connection's terms can say so |
| The panel answers through another Agent than the personal Assistant | Only the Assistant's own runtimes and models | Add when people ask; another Agent brings its own instructions and place |
| A document over 300 pages or 200,000 characters | Refused with the reason; ask about a selection | Let the person choose a range of pages |
| May an Agent comment on a shared annotation? | No, because the Project reads it at once | Keep |
| Questions in the text reader | Not offered | Later, with its own proof |
| A person who never opened their Assistant has none to ask | The panel says so | Set one up from the panel |
| The Assistant's runtime keeps files of its own on the Host while it answers | They belong to this Run alone; Rainver does not check that the Host removed them | Look at this with the Host's clean-up of finished Runs |
| More than two pages in one highlight | Refused with a message | Keep; the format allows more |

## 12. Not verified

- No real phone or tablet. Headless Chromium did not select on a long press even on plain
  text, so touch selection is untested. In its touch emulation a swipe over a mark scrolled
  and selected nothing, an armed area did not scroll, and a cancelled one saved nothing.
- Chrome 148 and later, for which pdf.js has a separate path; only 143 and 145 were run.
- A drag held below the window in Firefox: Playwright does not tell the page of a mouse there.
- Fractional pixel ratios of a real screen, in Rainver's viewer. On the bare page positions on the
  pixel grid did not fail at 1.25, 1.5 and 2.
- The policy guard with its lock order, the note resolver and the shared progress function as
  written here. They were derived from the code and from pdf.js's source, not run.
- Real papers with a bad text order, a mixed scan, and OCR text layers. How often they occur
  is unknown.
- `issue19176.pdf` (`UserUnit` 72) has no text; only `UserUnit` 2 was measured with text.
- None of the device checks of section 10 was run. In a browser test the selection toolbar on a touch screen was reached through
  a selection that the test set, not by a long press; fingers moved only in Chromium.
- A screen reader was not tried.
- The cost of the shared locks of the files gate on a busy Project. The gate itself is measured in the
  [storage design](file-storage-design.md#3-how-a-byte-is-authorized): about 50 ms for each request.
