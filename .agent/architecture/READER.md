# Shared Reader

The Reader is an independent document interaction domain. It owns generic
document payloads, selection anchors, highlights, comments, bookmarks, comment
threads, keyboard behavior, and the inspector. It does not own source ingestion
or Project Research synthesis.

The server entry points are `/api/v1/reader/*`. Document resolvers are supplied
by Sources for `source_item` and `source_snapshot`, and by Project Research for
`research_report`. `research_notebook` is an ordinary Note: it uses the
`space_object` content-access gate and requires `full` access, the same as
Notes detail, and like it answers to the Note's Source lineage
(`sourceLineageReadable`) — in the document resolver and in `assertDocumentReadable`,
so its annotations (quote, anchor, label), comment threads, positions and document
notes are withheld by the same rule. Every resolver applies its domain permission checks before
returning content. Research reference resolution additionally applies source
consent and returns only `unavailable` for inaccessible references.

`reader_annotations` targets `document_type + document_id`; supported types are
`source_item`, `source_snapshot`, `research_report`, and `research_notebook`.
Annotation visibility, ownership, and document access are checked
independently: an annotation takes its document's Project scope, but its
visibility defaults to `private` even on a shared document and may be widened
by its author only as far as the document's own visibility (ADR 0013 decision
5). A viewer whose level on an annotation is `summary` (summary-mode Space
oversight) sees it listed with its quote, anchor, and label withheld; its
comment threads need `full` access, and commenting, evidence, and proposals
from an annotation need `full` access as the person alone, without oversight.
One version of a PDF is a document of its own kind, `file_version`; see
[Annotations in a PDF](#annotations-in-a-pdf). Annotations of an Artifact's text
and `/api/v1/sources/reader/*` do not exist.

The frontend `ReaderWorkspace` owns the document canvas, annotation layer,
selection toolbar, inspector, comment threads, shortcuts, and interaction
states. Library and Project Research are thin wrappers that supply their own
navigation, metadata, and domain actions.

### Workspace presentation and interaction contract

- Typography: the document pane is a CSS size container and the canvas fills
  it. Body text is 18px (17px when the pane is at most 560px), line-height 1.75,
  with 0.9em between top-level blocks. Text has an independent rem-based measure
  (36/52/68rem or full width) so changing font size does not widen the column.
  Full width is the default (also on Reset); only an explicitly saved width
  constrains the text. Media can use the entire canvas; images keep
  their intrinsic or declared width, scale down proportionally and have no
  viewport-height cap, framing border or text-hover padding. Tall diagrams
  remain readable inline and can still open in the existing lightbox. Paragraph
  hover changes paint, never geometry. Title sizes are subordinate to the
  reading hierarchy rather than inheriting source-page styles.
- Lead: a wrapper may pass `lead` (the shared `ReaderDocumentLead`) for the full
  title and source metadata. It renders outside the ProseMirror tree, so
  annotation positions are unaffected. If the body opens with the same title as
  an h1, that heading is the page title and only metadata is shown; if it opens
  with the same title at a lower level, the lead keeps a screen-reader-only h1
  so the Reader always has exactly one main heading. Library passes the article
  title; Research passes the research question.
- Inspector: closed by default, including on wide screens, and opened on demand.
  A saved explicit panel-open preference is retained. Below 769px it
  is an on-demand drawer (see the mobile client guide). The Reader also
  measures its own row: below 960px (Shell, Project navigation and side panes
  included) the inspector starts closed and overlays the text when opened
  instead of squeezing the column. Creating a comment opens it and focuses its
  field; a highlight, excerpt or bookmark never opens or selects anything — a
  toast confirms it with a View action that opens it. Wrappers show
  `ReaderPanelToggle`, which marks unsent drafts. Which panels were open is
  kept per browser in `rainver:reader-layout` (two booleans, on the logout
  keep-list); a phone always opens on the text.
- Docked panels: contents and notebook have pointer-captured resize separators
  with labelled vertical-separator semantics, current/min/max values and
  Left/Right/Home/End keyboard controls. Widths persist with panel-open state in
  `rainver:reader-layout`, validated to 200–360px (contents) / 280–480px
  (notebook). The visible maximum also reserves the text column; narrow overlays
  and phone drawers keep their existing sizing and expose no resize handle.
- Annotation lists: wrappers use `useReaderAnnotations` (document and list load
  independently). Only the latest list request for the current Space/document
  answers; a list that was in flight while this tab created or archived an
  annotation is discarded and fetched again. 401/403/404 clear the list and the
  document's drafts; other failures keep the confirmed list and offer a retry.
  A refusal advances an authority epoch, and so does the next successful read.
  Create and archive take the epoch when they start (wrappers pass the hook's
  `authority` as `annotationAuthority`); a response may change the list, select
  the annotation or report success only if the epoch, scope and access are
  unchanged. A create the server accepted before a refusal therefore stays out
  even after access returns; only a new authoritative read shows it. The hook
  itself ignores any list change while access is refused.
- Comment threads (`useCommentThreads`): only the latest request for the
  selected annotation of the current document answers; a list requested before
  a comment or resolve/reopen for that annotation completed is refetched. Each
  write applies only what it changed (a POST adds its comments, a status write
  sets the status), so a late POST snapshot cannot undo a resolve or the
  reverse; overlapping writes end with an authoritative reread. Loading and
  failure (with retry) are shown as such, never as "no comments". One status
  change per thread at a time.
- Access loss: a 401/403/404 for the annotation list or for the selected
  annotation's threads, or an authoritative list in which the selected
  annotation is gone or listed without its body (a summary-level viewer gets an
  empty quote and anchor), drops the selection, its quote and comments, any
  in-flight reads for it, and its draft. An ordinary failure (e.g. 500) keeps
  the selection and the draft for a retry. Summary-only annotations cannot be
  selected.
- Comment drafts (`commentDrafts.ts`) live outside the component lifecycle in
  this tab's memory only, keyed by user, Space, document and annotation. Leaving the
  Reader by any route (Shell links, browser history, programmatic navigation,
  document switches) keeps them; returning restores them with a visible
  "unsent comments" cue. Sending is claimed in the same store: a comment being
  sent shows as saving after leaving and returning and cannot be posted twice;
  leaving does not cancel it. Success removes the draft only if it still holds
  the sent text; failure keeps it for an explicit retry; when a send started by
  an earlier Reader instance lands, the threads are reread. Only Discard draft
  or a successful send removes a draft otherwise. Drafts and send claims are
  dropped on logout/401/other-tab logout (which also advances a session epoch,
  so a reply from the earlier session changes nothing), when the document or
  annotation becomes unreadable as above, after 24 hours, and beyond 20
  documents (least recently written first). Every removal notifies subscribers;
  reads never modify the store and already treat an expired draft as gone;
  expiry runs on a timer and again when the tab becomes visible or focused. A
  reload or closed tab loses memory, so the browser warns before unload while
  a live draft exists.
- Document versions and anchor placement: the payload carries `content_hash`
  (text) and `structure_hash` (hash of the canonical content tree as returned,
  i.e. after read-time normalization); new anchors record both. Placement
  (`components/reader/anchorResolution.ts`) uses only proofs: (1) the stored
  `tiptap_range` is used only when the anchor's `structure_hash` equals the
  document's and the range still holds the quote — a text hash never proves
  positions, so anchors made before structure hashes always relocate by text;
  (2) a quote that occurs exactly once is placed there; (3) a repeated quote is
  placed only when exactly one occurrence has the whole stored
  `before_context` immediately before it and the whole `after_context`
  immediately after it (an empty stored side means the document edge). A
  partial context match never decides. Anything else is unlocated: not
  painted, listed with quote and comments, with an explanation. Matching is
  whitespace-insensitive; all offsets are UTF-16 code units with no code-point
  conversion. Annotations and stored anchors are never rewritten when a body
  changes; a summary-level annotation (no quote) is never placed.
- Document content: stored documents are read through
  `@rainver/reader-document`'s normalizer, so an unsupported node degrades to
  text instead of hiding the document. The Reader schema shows bold, italic,
  strike, inline code, links, h1–h6, verbatim code blocks, nested lists, tables
  (with spans), block images and rules. Positive integer image width/height
  (at most 100,000px) survive normalization; arbitrary source styles do not. Every stored tree is normalized to
  that schema (`readerSchemaValidity.test.ts` checks it with the Reader's own
  extensions, `readerContentExtensions()`): inline code carries no other mark
  (links included), and a list item opens with a paragraph (a heading there
  becomes a paragraph; any other first block gets an empty paragraph in
  front). `image_policy` from the stored document reaches the client; the
  Library Reader loads remote images inline only when it is not `none`
  (Agent-authored reading is `none`). Content and policy are applied in one
  step from the current props: on a policy change the view is first cleared
  under the old policy, then the policy switches, then this render's content
  is drawn. The editor's previous document is never redrawn under a new
  policy, so no image URL is written to an `<img>` under a policy that does
  not belong to its document, in either direction. A policy-only change
  redraws the same document (positions unchanged) and, like a content change,
  clears the selection.
- Late replies: annotation/comment replies for a document the reader has left,
  or from an unmounted workspace, are dropped. Annotation creation is owned per
  call: a document switch releases the pending state at once, and an older
  call's completion cannot release or alter a newer one.
- Creating an anchor (`anchorForSelection` in `anchorResolution.ts`): the quote
  and its `before_context`/`after_context` (80 characters each) are taken from
  the Reader's own whitespace-collapsed text at the selected ProseMirror
  range — the same text the resolver searches — so they describe the
  occurrence actually selected. That collapsed quote is for comparison only:
  "copy" copies the selection as it reads (`TextSelection.selectedText`, line
  breaks, indentation and runs of spaces kept; blocks joined by a line break).
  `text_range` is a place in the server's normalized text, which can differ
  from the tree's text (trimmed code indentation, table `|` and list
  separators); it is set only when the whole normalized text is the Reader's
  text with whitespace collapsed (leading whitespace aside), so offsets
  correspond. A matching number of occurrences is not proof (a table
  separator can remove one match and add another) and is not used. Otherwise
  the range is set just past the end of the normalized text, which the
  server's check never verifies (the annotation is stored `unverified`);
  nothing places annotations by `text_range`. Repeated text whose
  surroundings are identical within the windows is unlocated in another
  version, never placed on the other occurrence. Existing anchors are not
  rewritten.
- Text index reuse: placement and anchor creation share one text index (the
  position map and its whitespace-collapsed text) per ProseMirror document
  object, held in a `WeakMap`. The Reader keeps the same immutable `doc` until it
  shows other content, so the object is the version: a drag, which fires one
  selection update per pointer move, and every placement pass of that version
  reuse it, and a new version always builds its own. The collapsed normalized
  text is cached by its exact string. Repeated-quote context is compared in
  place rather than by copying the text before each occurrence; the rules
  above are unchanged.
- Selection toolbar: positioned against the visual viewport, preferring below
  the selection on coarse pointers (native copy menus sit above), re-measured on
  scroll/zoom/resize and docked when no side leaves the selection uncovered. A
  press on it does not let a collapsing browser selection discard the stored one.
- Shortcuts (`readerShortcuts.ts` holds the help table; the handler is in
  `ReaderWorkspace`): ↑/↓, H, N, `[` contents, `]` inspector, `/` find in this
  document, F focus mode, Esc, `?`, and in a PDF also A for an area and B for a bookmark. The table names the actions
  that work in one kind of document only. Every one has a visible button in the
  Reader's tool row (touch has no keyboard). They are ignored during IME
  composition (`isComposing`/keyCode 229), in editable fields, with
  Ctrl/Meta/Alt, for already-handled events, for targets outside the Reader,
  with focus inside a dialog/menu/listbox, and while an active modal owns the
  page (the app is aria-hidden/inert, or a visible `aria-modal` is open).
  Hidden or unfocused non-modal overlays do not disable them. ↑/↓ act only from
  the page or the text, never with Shift or on inspector controls. Action keys
  ignore auto-repeat. Esc clears the selection/focus first, then closes a
  drawer or overlaid inspector, then an overlaid contents list, then focus mode.
- Transient paragraph selection can be toggled off by clicking/tapping the same
  paragraph, cleared from the document gutter or outside the Reader, or dismissed
  with Escape (including its native browser range). Toolbar and inspector
  pointer actions retain the quote until used; dismissal never archives a saved
  highlight or discards comment drafts.
- Paragraph focus is a quiet neutral wash, with no colored left rail or card
  outline. It identifies the keyboard reading position without changing text
  geometry; native selection uses a separate translucent accent. Saved
  highlights retain their annotation color and a selected highlight strengthens
  its fill rather than outlining each wrapped fragment. Toolbar elevation is
  subtle. Saved highlights use an inline wash and a fine 1px underline, with no
  vertical padding that makes wrapped lines look boxed. These treatments apply
  in both themes; interaction and anchor logic are unchanged. This is an
  adaptation to the user's dislike of side indicators, not a Readwise clone:
  its [public reading screenshots](https://readwise.io/read) show line-shaped
  highlights; its [September 11, 2026 changelog](https://docs.readwise.io/changelog)
  explicitly offers hiding the distracting paragraph indicator. Public marketing
  shots and the older 2022 demo do not establish every current interaction state.
- `MarkdownReader` (digests, summaries) renders the same surface inside cards at
  a fixed 15px; block hover offsets apply only inside the Reader column, and only
  for a fine pointer (`hover: hover`), so a tap never leaves a block lit.

Project Reader offers **Save selection to Project Notes** on the current
deterministically extracted original. It creates a private Project Note with
a source link and the original's Source lineage. The server verifies the
selection as contiguous text in the retained Reader document, using line breaks
between text blocks just as the editor does for paragraphs and table cells.
The Reader's **Citing notes**
panel opens the exact paragraph on an accessible Note. See the [Notes module
guide](../modules/knowledge-base.md) for the shared backlink contract.

### Retained Source reading versions

The Source Reader header's **Version history** opens a paginated list of retained
extracted snapshots (25 per page, newest first, timestamp with seconds, current
artifact marked). `GET /api/v1/reader/source-items/:itemId/versions` accepts a
nonnegative `offset` and lists eligible extracted snapshots only when the reader
has `full` access to both the snapshot and its Artifact.
`GET /api/v1/reader/source-items/:itemId/versions/:snapshotId` reads an exact
extracted snapshot or a snapshot stored with `snapshot_type=summary` and
`reading_role=analysis`. Reading the body requires `full` access to the snapshot
and goes through the Reader's current Artifact authorization, which also requires
`full` access. The `summary` storage type is independent of summary-only access.
When opening a specified version, Project Reader verifies that snapshot via
`snapshot_id` on the [Project records endpoint](#project-originalanalysis-record-contract-r1)
before requesting its body through the version endpoint. These are body
versions, separate from Reading method/prompt versions. No new storage or
migration is involved. A snapshot must belong to that item, and each request
rechecks the applicable parent item, Source consent, snapshot, Artifact and
originating Room gates.

Opening the dialog reads from offset 0. The dialog shows **Loading versions…**
while a page is pending and **No retained reading versions.** after a successful
empty result. **Load more** requests the next offset and appends the results.
On a temporary list read failure, the dialog shows the error and keeps any
versions already loaded. **Try again** repeats the failed offset.

Library keeps the selected snapshot in `?version=…`, preserving Project/origin
and return navigation. The retained body uses the shared Reader with its own
snapshot identity, image policy, declared syntax and provenance, a read-only
banner and **Back to latest**. It does not record a current-item open, change
the current Artifact pointer, mark the item read or rewrite annotations.
Current-item annotations/drafts are not shown or copied onto old bodies; new
annotations, Markdown conversion, document-note creation and reprocessing are
not offered there. A private position on the snapshot is independent of the
current item's position. Restoring an old version and visual diffs are not
part of this viewing surface. Missing/denied bodies never fall back to another
version while pretending the requested version was opened. If the specified
snapshot is missing, the Reader shows the missing-document state with
**Back to latest**. Selecting it clears `version` and loads the current item.

### PDF originals

A saved PDF is read in Rainver, without text extraction, an iframe or an external
preview. `components/pdf/PdfViewer.tsx` is the one viewer: Rainver controls over
pdf.js's display layer and `pdf_viewer` (`pdfEngine.ts`, loaded on first use). It
takes a `source` (`{ byteLength(signal), readRange(start, end, signal) }` of
`api/fileContent.ts`: `contentSource` for a content route, `localSource` for a local file)
and knows nothing about permissions.
It offers paging, page jump, zoom, fit width, selectable text, find, outline and
a page link; a scan without a text layer reads normally and says that find and
selection do not apply. The wheel with Ctrl or Command, a pinch on a touchpad and two fingers
zoom the pages around the pointer and not the app (`zoomGestures.ts`); the browser's own zoom stays
on the keyboard and outside the viewer. What a person keeps in a PDF is not the viewer's: `PdfReader` adds it around a stored
version ([below](#marks-comments-and-place-in-the-pages)). A PDF that is no stored version has the viewer alone.

- **Parts, never the whole file.** `pdfFeed.ts` hands pdf.js the parts it asks for, 64 KiB
  or a few of them at a time, without reading ahead. A 126.7 MB file of 600 pages shows page 1 after 1.83 MB. A
  file with a flat page tree or a damaged index needs more, and find reads the text of all pages.
- **A part that fails** is decided by its status. 401, 403 and 404 close the document with "no
  access"; 410 says missing; 416 and 422 say damaged; 412 or another `ETag` says that a newer version is
  there. None is repeated. A server or connection error is repeated twice; then the drawn pages stay
  and **Load again** asks for the missing parts of the same document.
- **`onSurface`** gives a host the open document (`pdfSurface.ts`): page boxes and labels, going to
  a place, the current place, find and outline, the selected text, presses on a page, and marks to draw
  (`annotations/annotationSurface.ts`). It gives null before that document is closed. Hosts never touch pdf.js.
- **While it uploads** a file can already be read, at `/artifacts/uploads/:uploadId`
  ([Project document originals](ARTIFACTS.md#project-document-originals)).

- `GET /api/v1/reader/source-items/:itemId/original[?snapshot_id]`
  (`reader/originals.ts`) describes the PDF to open: `original` is the exact
  snapshot or null, `text` how the text of exactly that version stands (a failure
  or a text of another version is never this one's), `text_snapshot_id` that text,
  `other_text` whether the item shows some other text this person may open, and `fetch` the state of a
  pending or failed download.
  `GET .../original/:snapshotId/content` returns that snapshot's bytes with
  `no-store`, answers `HEAD` and one byte range, and serves them through the
  [files module](../modules/files.md#serving). Its version must be one that the item's
  active use shows, else 404. Both recheck the item, Source policy, snapshot and Artifact on every
  request, under the same rule as reading the body. They grant no export.
  `GET .../original/:snapshotId/cover` gives a small picture of page 1 through the same check, or 404 while
  there is none; a Reading item names the snapshot to ask for in `cover_snapshot_id`.
  The text taken from a PDF is never more readable than that PDF is now, in the
  Reader, its versions, the Artifact detail and its export
  ([PDF text](../modules/sources.md#pdf-text-on-request)).
- `sources/pdfOriginals.ts` chooses the version. The current original is the
  item's newest raw capture only if that capture is a PDF; an older
  `raw_artifact_id` never opens a PDF that a newer page replaced. A text snapshot
  finds its PDF through its `raw_source_snapshot_id`. A missing file answers 410
  and unreadable bytes 422; neither falls back to another version.
- Library and Project reading open the PDF first. **Text version** keeps the
  extracted body with its annotations; `?view=text` selects it. An earlier
  version's or an Agent's text stays offered as **Other text version** while this
  version's own is missing, pending or failed. A page link
  carries `pdf=<snapshot>&page=N`, or `&annotation=<id>`, so it stays on the version it was copied from;
  an impossible page opens the nearest real one.
- An item with a source address but no text opens as an empty Reader document,
  so an unextracted original remains reachable.
- PDF Artifacts, including task outputs, use
  `GET /api/v1/artifacts/:artifactId/content`. A Source's raw capture is read there
  through the same item and version checks as above; see
  [Project document originals](ARTIFACTS.md#project-document-originals).

`apps/web/pdfjsAssets.ts` serves the worker, character maps, standard fonts and
image decoders from Rainver under a path carrying the installed pdf.js version, so
the worker always matches the library. No PDF data or font request leaves Rainver.

### Annotations in a PDF

People keep annotations, comments, a reading place and a note for **one version of a stored file**
(`document_type = 'file_version'`, `document_id` = the version's id; [ADR 0043](../decisions/0043-file-version-annotations.md)).
Both descriptions of a PDF name it: `original.file_version_id` of a Source item's original, and
`file_version_id` in the detail of an Artifact. Nothing is written into the PDF, and nothing moves to
another version or into a copy.

**Gate** (`fileVersions.ts`). `readableFileVersion` asks `files.readVersion`: some active place shows
this version and gives the person a full read of it. It always asks for the person alone. An owner or
admin who sees the pages by oversight gets 404 for all of this. Every write holds the version first
(`holdFileVersion` → `files.lockVersionForUse`), once per transaction, before any row of the Reader is
locked; its answer is the document gate of the write fence.

| Route | |
| --- | --- |
| `GET /reader/file-versions/:versionId/annotations` | In the order of the pages. `limit` (200, at most 500), `cursor`, `pages=<from>-<to>` counted from 1: everything with any part in the range. The first page has `summary`: the total, how many the person may only know of, and other readable versions with annotations |
| `GET …/annotations/:annotationId` | One, with its anchor and whole quote |
| `POST /reader/annotations` | `highlight`, `area` or `bookmark`, optionally with a first `comment`; both are written or neither |
| `PATCH`, `DELETE /reader/annotations/:id`, comment and thread routes | As for a text. A change names `expected_revision` |
| `GET`, `PUT …/position` | The person's place. Without one, `earlier` offers the page of the newest earlier version that has one |
| `GET`, `POST /reader/documents/file_version/:id/note` | The document's note, below |

The text routes of a document answer 400 for this type, and what takes a quote by the rules of a text
(range, Evidence, Memory and Knowledge proposals) 422 `reader_document_unsupported`, before a Job.

- **Anchor** (`PdfAnchorSchema`, checked further in `pdfAnchor.ts`): one or two pages that follow each
  other, rectangles in unrotated PDF user space, and for text its range and the raw page text with some
  context. The server brings rectangles that lie up to one unit outside back onto their page and rounds
  them. The state is `unverified` until the server has [proven the quote](#proof-of-a-quote). It computes `quote_text` for reading and
  the order columns (`@rainver/reader-document`: `pdfDisplayQuote`, `pdfOrder`); no client sends them.
- **Private or shared with the Project.** A new one is private, in the Project of its file.
  `content.access.update` can set `space_shared` when a place shared in full with the Project shows this
  very version (`can_share` in the list), and `private` always. Chosen people, a summary, grants or another
  Project are 422 `annotation_sharing_not_allowed`. Only the author changes, shares or removes one; readers
  of a shared one may comment. If the document becomes private, its shared annotations are hidden with it
  and keep their state. `writeAuthority.ts` registers the
  [guard](SECURITY_AND_ACCESS_BOUNDARIES.md#types-with-a-guard) that enforces this wherever access is decided or changed.
- **Codes** a client acts on, in `error.metadata.code`: 409 `annotation_changed` (another revision) and
  `bookmark_exists` (a removed bookmark returns to a page that has a new one); 422
  `expected_revision_required`, `anchor_invalid` with `field`, and `bookmark_comment_unsupported`. A person
  has one bookmark on a page: making it again gives the one there is.
- **Place.** By the rules of every reading position, but synchronous and without hashes, since a version
  never changes. The receipt says with `accepted` whether the report became the current place.
- **Life.** In the recycle bin everything is hidden, and a restore returns it unchanged. A purge deletes
  annotations, comments, places and the file's note bindings in its transaction (`fileContributions.ts`);
  the notes themselves stay.
- **Models** get it through [one door](#proof-of-a-quote) only. Every other read of an Agent gives none of it:
  `WITHHELD_READER_DOCUMENTS` names the type, discussion threads are withheld
  row by row, and `directContentRootGrants` refuses such an annotation. `boundaries.test.ts` lists the files
  that could meet one, so that a new one has to say what it does with it.
- **Origin.** Annotations, comments and references carry `origin` (`person` or `agent`) and `origin_run_id`, which the
  API does not return. The person stays the author. What a model wrote is marked *AI-generated*, also after the person edited it.

### Proof of a quote

`files` reads the text items of pages in the limited process of the covers (`readPdfPages`, [files](../modules/files.md#pages-for-the-server)).
`quoteProof.ts` builds the page text as the browser does and compares, unit for unit, the quote at the stored offsets and the 80 characters before and
after it. When every part agrees and the pages have the anchor's boxes, `anchor_state` becomes `verified`, for good, since a version never changes. Areas and
bookmarks need only the page. What is not proven stays usable by the person and is left out for a model, which is told how many were left out.
A proof that failed is written down in `anchor_tried` with its rule and pdf.js version and not repeated by the next read; a PDF that could not be
read at all, or that another pdf.js version than the expected one read, is tried again on another day. Whoever changes the rule changes its name there and resets `verified` in a migration, as 0048 did.

`agentReading.ts` is the **one door** by which annotations of a file version, or quotes from a Note's references, reach
a model (B73). In the transaction that releases them it asks the Space's model egress and holds it, the document gate for the
person alone, the annotation's own access in full, and the proof; then it records the Run in `agent_data_read_logs`. The Runs
recorded there count when a shared annotation is made private: they are named, and their outputs join the exposure, as those of the context Snapshots do
(`releasedBy` of the guard, `prepareDemotionReleaseClosure`).

### Marks, comments and place in the pages

`components/pdf/PdfReader.tsx` puts these around the viewer, the same on the Library and Project reading
pages, on an Artifact's page and on an upload under way. It takes the version's id, or null while an upload has
none: then the pages can be read, and the tools say that they come after the upload. The version it works on is the one
that the file's `ETag` tells, which may be newer than the page's own description.

- **Selecting** (`components/pdf/annotations/`). A mouse drag over upright text is followed by Rainver, not by the browser,
  so that a gutter, a margin or the space under a short line takes the line meant. Touch, the keyboard, a double
  click and turned text stay the browser's. The settled selection becomes an anchor in the coordinates of
  the page, the same at every zoom and turn. A toolbar offers five colours, a comment and a copy. Text over more than two
  pages, or without readable letters, can only be copied, and the toolbar says so. Tab leads from the pages to the toolbar and the
  arrow keys along it; afterwards the keyboard is in the pages again. The colours are tokens (`--annotation-*` in `index.css`), the same in both
  themes because a page is white in both.
- **Areas** (`areaSelection.ts`). A toolbar button or `A` waits for one area: drawn, tapped or clicked at two opposite corners, or
  placed with Enter, moved with the arrows, resized with Shift and an arrow, and saved with Enter. Escape or **Cancel**
  ends it. What is too small, or on a page that is not there, marks nothing, and the hint below the pages says so. Until then every press on the pages belongs to it, so a finger does not scroll and no link opens. An area stays
  on the page where it began, has at least 10 pt a side, and stands in the order of the pages beside the closest text.
- **Bookmarks.** One of each person for a page: the button or `B` sets it on the page that the page field names, and takes it
  away again. It has no colour, no comments and no mark on the page.
- **Pages without text** keep areas, bookmarks and the note; the panel and the keys for a highlight say why text cannot be marked.
- **Marks** are drawn on a layer of their own over each page and never written into the file. Pressing one
  selects it; where several lie, each further press takes the next. An area is drawn as a frame.
- **Panel.** `ReaderInspector`, as in the text reader, in the order of the pages. It takes presentational entries
  (`InspectorEntry`), and what a PDF cannot do (Evidence, proposals, range changes) is not drawn. Its
  writer can change the colour, share it with the Project, make it private and remove it. Undo brings it back from the revision that the
  removal's receipt names, and says so when somebody else's change made that impossible. Making
  one private first names who has already read it. `useAnnotationComments` keeps comments and unsent drafts for both readers. The
  annotations around the opening page are read first, then all others; until then no draft counts as orphaned. A list that is read again
  replaces the one before, but for what was made or removed here meanwhile.
  The document note is opened from the panel's head.
- **Other versions.** Annotations stay on the version they were made on. A line in the panel counts those on earlier
  versions and opens the list of these versions, each with its own address; there they can still be changed. A version that is
  not the newest says so in the panel.
- **Focus mode** is that of the text reader (`readerFocus.tsx`), and it also hides what the host page has around the PDF
  (`data-reader-frame`). It is never switched on by itself. The panel closes with it and comes back after it; asked for meanwhile,
  it opens all the same.
- **Where it opens:** a linked annotation, else a linked page, else the person's saved place, else page 1. Without a place in this version, the page read in the
  newest earlier version is offered in a line, and nobody is taken there unasked. The place is saved
  only after the person moved the pages, and after a link only once they have got there and stayed
  (`usePdfPosition.ts`, with the delays of `useReaderPosition`). A place that the person did not reach never replaces it:
  only a report of pdf.js counts, and only after the person moved the pages or when it is of the page that a jump asked for.
  One function decides that for every report, and the list above the hook names every way the pages come to stand somewhere, each with a
  case in `usePdfPosition.test.tsx`. A jump while no page is in view gets nowhere, also not later. Jumps from the panel therefore go through
  the hook (`go`) and not to the surface. The place belongs to the version and
  the Space: in another Space the same open pages go to what is linked or saved there.
- **Keys** are those of the text reader except the paragraph focus, with `A` and `B`; `?` shows and changes them.
- **Touch.** With a coarse pointer the selection toolbar is docked at the bottom, away from the system's own menu, and every
  control is at least 44 px. A swipe over a mark scrolls, and two fingers zoom the pages, except while an area is marked.
- **Refused.** When the list or the place answers 401, 403 or 404 for the version, marks, panel and drafts
  go at once, and nothing more is written, not even on leaving; a new annotation that fails makes the list ask again. The page then asks one time whether the file itself may still be read: if so, the pages stay
  with a line that says annotations are not available, and otherwise the PDF closes.

### Questions about a PDF

A person asks their personal Assistant about selected text (explain, translate, summarise, ask), an area (explain, ask) or the
whole PDF (summarise, ask). The [design](../plans/pdf-annotation-design.md#the-panels-questions) has the reasons.

| Route | |
| --- | --- |
| `POST /reader/questions/preview` | Exactly what would be sent, whether a picture goes along, who answers and who else could |
| `POST /reader/questions` (`reader.question.ask`) | Queues it |
| `GET /reader/questions/:id` | State, answer, the pages that were sent and those cited |
| `POST …/:id/forget` (`reader.question.forget`) | Removes what was sent and answered; 409 `reader_question_working` while the Run has not ended |
| `POST …/:id/save` (`reader.answer.save`) | As a comment on a new annotation at the asked place, or as a reference in the document's note |

- **The server builds the text** (`questionText.ts`): it reads the pages, proves the selection and takes the context itself.
  Preview and Run use the same function. Of an area the browser sends the picture, drawn anew from the PDF
  (`annotations/regionImage.ts`), and only to a runtime that says it takes images; otherwise the words of the area go alone and the panel says so.
  Question admission and remote Host dispatch share the pending PNG check in the Conversation Input service.
- **The Run** (`questionRun.ts`, `runs/closedAnswerRun.ts`) is private, lies in the Personal Space and is closed: no tools, memory,
  conversation or retrieval, a read-only empty workspace, one attempt, 300 seconds. Document gate, the model egress of both Spaces and the
  consent of a Source connection are asked when it is queued and again before the launch. Budget, funding, provider and Host checks are those of every Run.
- **Nothing is kept.** The panel asks the server to forget as soon as it has the answer, and the job `reader_question_forget` does it one hour after the question.
  While the Run still works, and once more right after its end, the job looks again after a minute. Nobody can cancel it (409, `NEVER_CANCELLED_JOB_TYPES` in
  `jobs/repository.ts`), and one that failed for good is opened again every minute (`reopenQuestionForgetting`, the scheduled task `reader_question_forget_reopen`).
  The Run stays as a record without its words: only what `questionForgetting.ts` names survives, so a column or JSON key added later is forgotten, and of that
  only numbers, times, our ids and values the code lists, never a text that only looks like a code. Its jobs, decisions, plans of what to send and cost are treated the same.
  Until then the Run is *withheld* (`withheldPredicate`, `ontology/entities.ts`): no list, detail, trace or attention read shows it, to nobody; its owner
  follows and stops its turn by `getFollowedRun`. Its jobs say nothing either (`jobs/withheldJobs.ts`). The words that arrive meanwhile are only in memory (`streaming/conversationDeltaBus.ts`), and forgetting drops them.
- **Refused** with `error.code`: `reader_model_withheld`, `reader_source_withheld`, `reader_quote_unproven`, `reader_no_text`,
  `reader_document_too_long`, `reader_document_unreadable`, `reader_image_missing`, `reader_no_responder`, `reader_no_answer`,
  `reader_answer_place`, `reader_question_invalid`.
- **The panel** (`components/pdf/questions/`) opens from the toolbar, the selection toolbar and the annotation panel, in whose place it stands.
  It shows what is sent before **Send**, and one act never does both. Up to six earlier questions of the panel go along, and it says so. Citations
  of pages that were sent are links; any other is left out. Of the links the model writes only an outside address can be followed, after a question; every other, also a path of this app, is its words. An answer can be edited before it is saved. The text reader has no such panel.
- `server/test/readerQuestions.browser.ts` runs it in the real pages against a synthetic Host; no model is called.

### What an Agent can do with annotations

`agentOperations.ts`: `reader.annotation.list`, `.add`, `.comment`, `.note`, `reader.note.read` and `reader.note.organise`, only in the
person's own direct turn, admitted as the [file actions](../modules/files.md#agents) are, only on the newest version, twenty writes a
turn. What it adds is private and marked. It finds a quote itself (`quotePlace.ts`): on the named page, exactly once, else
422 `quote_not_found` or `quote_ambiguous`. Which writings are equal is one rule, `pdfReadText` of `reader-document`, which also makes the quote that people read.
It writes only to the person's own private annotations: 409 `annotation_shared`, `annotation_of_earlier_version`; of anybody else's it is told 404. In a conversation that others read it lists only what is shared with the Project, and comments and the note are refused.
Nothing removes, archives or shares. See [System actions](SYSTEM_ACTIONS.md#annotations-and-the-note-of-a-document).

### Searching annotations and the text of PDFs

`GET /reader/search` finds words in the quotes, labels and comments that a person may see, and in the titles and text of their Notes
(`annotationSearch.ts`), for one Space. `GET /reader/searchable-texts` lists the PDFs they read in full with the state of their extracted
text (`searchableText.ts`). Both take a `project_id`. They stand below the search of Reading, of a Project's Materials and of
[My library](../modules/information-center.md#information-library). Extracted text has one search, My library's; the other two ask it for `match=text`.

### Reading position, appearance and reading tools

**First screen of a source item.** The text leads: when the material has text
and nothing is running, failed or waiting on consent, "Read again" is a quiet
line rather than a card; the Agent-provided notice keeps its warning sentence
visible and folds its source links into "Sources (n)"; the literal-Agent-text
choice ("Show as Markdown", see
[Source material processing](SOURCE_MATERIAL_PROCESSING.md)) sits in that
notice. Lists are indented on the reading side (`padding-inline-start`, so
right-to-left text indents on the right); a top-level list keeps its indent on
top of the hover block's inset, so markers stay inside the column on a phone
(checked in pixels at 320/390px by `reader-journeys.browser.mjs`).

**No text, no position.** A document without readable text (metadata only,
not prepared, preparation failed) shows no reading percentage or progress
panel, loads and saves no position and offers no back/reset; when its text
arrives (same document, new version) the position starts. A short real text
that fits on screen is read through (100%) — a different case.

**Scope.** Everything below belongs to `ReaderWorkspace`, so it applies to every
document shown in it: Library source items (`source_item`) and Project research
reports (`research_report`). A PDF has a position API of its own ([above](#annotations-in-a-pdf)). The position API and its gate also accept
`source_snapshot` and `research_notebook`, and the Source history surface now shows `source_snapshot` with its own
position. No web Reader surface shows `research_notebook` (a Note opens in the
Notes editor), so no position is recorded for it. Reading-list progress, previous/next and "mark read and next" are Library
features over the unified Reading list (source items only). An item's progress there and in Library
search is that of whichever the person read last, its text or a version of the PDF it shows
(`readingProgress` in `positions.ts`).

- **Document body for the personal Assistant** (`GET /api/v1/reader/documents/:type/:id`,
  `reader.documents.get`, `modules/reader/personReads.ts`): the browser route is
  the shared entry and keeps its body and effect (a Source item read marks it
  opened, with `origin` for B54). The Assistant's model read and the person's
  card (`PersonReadInput.model` / `redisplay`) resolve the same document with
  the same gates, parse and fallback, no file read inside the read's
  transaction and nothing marked opened (`inlineReaderDocument`): the card from
  inline bodies only; the model also from a Source item body kept in a file,
  which the account read prepares before each attempt's snapshot opens, on
  that read's own connection — no transaction open on it, holding only the
  person's Assistant lock, never a second connection of the pool, which a full
  pool would never give while every other holder waits for that lock
  (`PersonReadEntry.prepareModelRead` → `prepareReaderFiles`, the writers'
  sealed preparation, run by `withRepeatableRead`'s `beforeAttempt(attempt, db)`,
  so an attempt run again after a serialization failure or a moved body pointer
  prepares the files its own snapshot names, never reusing an earlier
  attempt's) and the read uses only as sealed. Preparation is bounded and
  comes after the cheap refusals: in the Space the selector reads, never for
  a selector withheld before reading, and only once the passage selector parses
  (`passageQuery`), the launch may still read (`launchReads`, the same
  predicate the snapshot checks locked), that Space still has the person as an
  active member and its model egress on (`sourceVerdict`) and the item, then each body version whose file
  would be read (the extracted Artifact, or the snapshot the Reader fell back
  to, each through its own gate as the person alone with its whole Source
  lineage), is released to this launch's model as the read's row would carry
  it (`ModelPreparationGates.released`: the delivery's own
  `personalSourceRelease`, unlocked, recording nothing; `prepareReaderFiles`'
  `admit`, judged before that version's file is opened). A refused version's
  file is never read and stops the preparation; the read's row then names that
  version (`inlineReaderDocument`'s `candidate`), so the snapshot withholds it
  as `source_not_released` whether its file exists, is missing or its body is
  inline, while the person's own Reader still shows it; the model's preparation
  is sealed and kept even when the item then resolves to no document (an open
  body that does not parse, its fallback refused and no excerpt:
  `prepareReaderFiles`' `unresolved: "keep"`), so the read names the refused
  version rather than an earlier one it gave — otherwise no
  file is read and the snapshot refuses or withholds exactly as before; one
  document, each version's file read once, at most `READER_BODY_FILE_MAX_BYTES`, and once
  a file cannot be read no fallback file after it is read (`stopAtUnreadable`:
  the document is withheld whole then). What the preparation read, gave or
  refused is bound to the version it was read for — its Artifact, the snapshot
  whose body it is, and the path (`ReaderFilePreparation`'s `bodyKey`), never the
  path alone: two versions naming one file are prepared and judged each for
  itself, and a version the sealed preparation did not capture is
  `ReaderPreparationStale` though another version's file sits at that path. The card is
  re-read through that gate (so it sees a revocation) and given the document's
  type, id and title alone — never its text; a Source item whose shown body is
  in a file and that has no excerpt to fall back on is given its own title,
  read under the same Reader gates, and a Source snapshot whose body is in a
  file its body Artifact's own title, the one the Reader shows for a body that
  names none (`inlineReaderDocument`'s `title`). The model is
  given a document from any Space the person is an active member of whose own
  model egress setting is on — the Personal Space, a Team or a Household alike,
  by the person's own Reader gate and that switch, judged live at each read with
  no disclosure (ADR 0013, 2026-12-06 amendment); a non-Personal Space's
  document is recorded in that Space's egress ledger, announced by pointers to
  its members under its live notification setting and pinned with its reader
  authority, as any read of that Space is, and a continued context stops once the
  switch is off, the person's Source access or membership ends (`personReadsDb`
  "gives the model a Team Space's Reader document"). The person's Reader gate is
  the Reader's own, read as the person alone in full: a Source item through the
  Reader's document gate (`sourceItemReaderBodyReadClause`, the release's `reader`
  item gate) — so a reader the Source's consent names is given the body whether
  or not they ever subscribed, as the Reader opens it for them, but never a Space
  owner or admin through the consent's admin admission (oversight) — and the body
  version through its own gates in full; the model read, its file preparation and
  a continued context (queue and bind) judge that same gate, and no other read's
  item gate changes (the Library's `sources.items.get` still follows
  subscriptions). Each member's content egress notice of such a read is a Reader
  body group (`EgressGroup.reader`, notices marked `reader_groups` 1): its item,
  Artifact and snapshot are shown to a member only when that member reads them as
  this read's release does (`readerBodyRootsReadable`: the Reader's item gate, the
  Artifact with its whole Source context and the snapshot with its connection's
  consent, in full, no oversight) — when the notice is written, read back and
  judged as told — so a named reader who never subscribed is told and a member who
  reads only the Artifact's summary, or the snapshot's row without its Source's
  consent, is not; an earlier build's unmarked notice is judged so when its
  receipt proves a Reader body read (`personReadsDb` "gives a Team Reader body to
  a reader its Source's consent names who never subscribed"; without such a
  receipt — none linked, or its Run since deleted with its ledger — it keeps the
  general gates it was written under). Within one Run a Reader body group is
  counted as told only by an earlier Reader body group of the same whole root
  (the item and the very body version shown), and never tells or is told by a
  group of the general gates, so a general read and a Reader read of the same
  item are each announced in either order and each withdrawn only by its own
  gate (`personReadsDb` "announces one Run's general-gate reads and Reader body
  reads"). A research Note section's notice holds its Note (`space_object`)
  alone, which no Reader body gate judges: it is written as a general-gate
  group, as an earlier build's notice of it is recovered, so within one Run it
  tells and is told by either and by the Note's general read (`personReadsDb`
  "classifies a Team research Note section") — and only a Source item's or a
  research Note section's: its type, id, title and one passage of its plain text in whole characters
  (`readerPassage`, `modules/reader/passage.ts`: `text_offset`/`text_limit` in
  UTF-16 code units, default 8,000, at most 16,000, cut shorter where its
  serialized form would outgrow 16,000 characters — measured only at
  whole-character ends — but always at least one character, so a character of
  two code units is given whole even at `text_limit` 1 and an offset inside one
  starts at it; every passage before the end moves on), its `text_version` and
  `next_text_offset` while text remains — never `content_json`, hashes, version
  ids, Source URI or reading state. `text_version` is keyed with the instance's
  master key over the item, the body version shown and that version's revision
  (an Artifact's or snapshot's `access_revision`, or the excerpt's
  `excerpt_revision`; for a research Note, `notes.version`); a passage after the
  first must name it, and is refused (409) once the text changed, so passages of
  two texts are never joined. That refusal is the entry's `modelRefusal`
  (`PersonReadEntry`): `entryDelivery` tells it only after the document's own
  Reader gate, the shown body version's own gates and the whole Source release
  let the document through, and before anything is collected — so with the
  Source closed to this model, a Note drawn from a Source it may not receive or a
  body file that cannot be read, an earlier, current or made-up `text_version` is withheld
  exactly as a fresh read is (a lost Reader gate is the same 404 for every
  version), and a refusal it does give delivers, logs and pins nothing
  (`personReadsDb` "refuses reading on a changed Reader text (409) only after …").
  A snapshot or research report selector is withheld before reading. An item
  whose shown body is in a file is given that file's text as the preparation
  sealed it, its `text_version` also keyed on the text of that file alone —
  the one the version shown parses from, never another file read on the way
  to it (a file rewritten in place at the same path refuses reading on); it is
  withheld as `unverifiable_source` — never given the fallback version — when
  the file could not be read (missing, not a regular file, over the bound) or
  was never read, but only once the item's own Reader gate, the version the
  read resolved (its Artifact and snapshot through their own gates) and the
  whole Source release let the document through
  (`PersonReadEntry.modelRowUnverified`, judged by `entryDelivery` after the
  release, the row attributed to the item and that version): with the item's or
  that version's Source closed to this model it is withheld as
  `source_not_released` whether the file exists, is missing or the body is
  inline, and no file is read, so nothing tells the model whether a file it may
  not receive exists. An attempt whose preparation did not hold what its
  snapshot shows — the body version moved after it sealed
  (`ReaderPreparationStale`, marked on the preparation as `stale`; the version
  the snapshot resolved is kept as the row's `candidate`), or a gate that
  skipped it (the Space's egress, the item's or the version's Source) opened
  before the snapshot — and that would withhold the document as unverifiable is
  run again, prepared anew, while attempts remain (`PreparationUnsettled`); only
  the last withholds it, judged on the version its own snapshot resolved: one
  whose Source is closed is withheld as `source_not_released` in any attempt,
  never retried for it (`personReadsDb` "prepares a file-backed Reader body for the
  model again before every attempt", "prepares a file-backed Reader body for
  the model only for a model the item's Source may reach", "binds a prepared
  Reader body to the very version it was read or refused for", "binds a
  prepared Reader body to its snapshot as well as its Artifact and path"). Its pins are
  an inline body's (the Artifact's `access_revision` covers `storage_path`, not
  the file's bytes): stored body files are write-once. No writer rewrites one
  in place — extraction's raw snapshots, Custom Source outputs and materialized
  Run files each go to a new path named by a fresh id, a Reader document
  version is a new inline Artifact (`storeSourceReaderArtifact`) and moves the
  item's pointer, and retention removes a file (which then cannot be read and
  is withheld) — so a body's bytes change only with its pointer, which the
  pins and every attempt's preparation follow. A rewrite at the same path is
  outside that contract (an out-of-band change on disk): reading on across it is
  refused and the next read gives the new bytes, but a context continued from
  before it is judged by the pins alone (`personReadsDb` "gives the model a
  Personal Space Source item's Reader text kept in a file"). Account reads
  are made by Web Runs only; a Web turn's read of such a body — given or
  withheld — in the personal Session that WeChat continues marks that Session
  as any account read does (`personal_web_retrieval`), so the WeChat side skips
  that turn's reply and refuses the next WeChat message as Web-only; a withheld
  read records no Source and reads no file. That shared-Session gate is checked
  on a synthetic Session (`personReadsDb` "keeps a file-backed Reader body read
  on Web off the WeChat side of the shared personal Session"), and end to end
  through the WeChat bridge over a synthetic iLink transport (`roomsDb.suite`
  "simulates the WeChat bridge end to end around a Web Reader body read", and
  "refuses a WeChat personal reply at the bridge's preflight"): a WeChat message
  received through iLink becomes a personal turn whose reply the bridge sends; a
  second message's turn, linked to its receipt by the bridge, finishes with its
  reply unsent; after a Web turn of that same Session reads a file-backed Reader
  body, the bridge's check before sending refuses that pending reply (the receipt
  settled `skipped`, nothing sent) — and a reply already planned and claimed
  before the Web read is refused by the per-part preflight's fresh read (settled
  `failed`, never replayed); the next WeChat message starts no turn and is
  answered by the Web-only notice alone, word for word, no send carrying the body.
  That is a simulation (no real iLink, phone or account); a real WeChat
  round-trip, and a Room's own Reader body path, remain unverified. A research Note section is
  pinned on its Note through the Note's own gate in full (`ownGated`
  `space_object`, as `notes.get` reads it: its Space, its access and every Source
  its provenance names releasing it to this model), so a Note drawn from a Source
  this model may not receive is withheld and a new such link stops a continued
  context; an edit of the Note does not by itself stop one (its root pins access,
  not text), only reading on across it (`personReadsDb` "gives the model a
  Personal Space research Note section's Reader text"). A Source item is
  pinned on the Source item read as the person alone in full (`own` gate, which
  for a full delivery also pins `source_items.excerpt_revision`: migration 0053's
  trigger advances it on every in-place change of the excerpt by any writer and
  never rewinds it, so an excerpt changed and later restored still stops a
  context) and on the shown body version through its own gate in full
  (`ownGated` artifact and snapshot, without oversight), so revocation, a changed
  body or a Source that stops releasing it stops a continued context at the
  queue, the bind and history. A receipt without `reader_body_projection` 1
  (`READER_BODY_PROJECTION`) stops its Run (`personReadsDb` "gives the model a
  Personal Space Source item's Reader text one passage of whole characters",
  "pins a Source item's excerpt given as its Reader text"; `readerPassage.test.ts`).
- **Reading position** (`reader_positions`, `modules/reader/positions.ts`,
  `useReaderPosition`): private per person and document, never shared, never
  read status. `GET/PUT /api/v1/reader/documents/:type/:id/position` pass the
  document's own Reader gate on every call. The GET is shared with the Web
  personal Assistant (`reader.documents.position`, `modules/reader/personReads.ts`):
  same gate, body and refusals; its model receives a position only from the
  person's Personal Space (a Team's is withheld whole, so its ledger and notice
  never name the document), progress and times only, never the quote, text before
  it, offsets or hashes, and a Source snapshot's or a research report's position
  never reaches it — a snapshot's position, none or refusal alike, decided from the
  selector before the Assistant's read touches the document or position, while the
  browser and the person's card keep it (see [agents](../modules/agents.md)). The
  person's own document Note association (`GET .../note`, `reader_document_notes`,
  `ReaderDocumentNotes.get`) is shared the same way (`reader.documents.note`): the
  browser keeps its body; the model gets only the Note's id and status, from the
  Personal Space alone, never a Source snapshot's, attributed to the document and
  the Note through their own gates at summary level. The person's annotations of
  a document (`GET .../annotations`, `PgAnnotationRepository.listAnnotations`) are
  shared too (`reader.documents.annotations`): the browser keeps its body; the
  model gets, from the Personal Space alone and while its model egress is open,
  each annotation's type, quoted text, label, colour, anchor state and times —
  never its anchor, owner or sharing, nor a Source snapshot's or a research
  report's — each only while the person reads it in full through its own gate
  (pinned to `reader_annotations.access_revision`, migration 0051) and the
  document through its own gate in full, its lineage walked through the
  document so a Source that does not release it to the model withholds it.
  The list pages by `limit`/`offset` when asked (`{ items, limit, offset }`);
  for the model alone, an annotation whose quote does not fit even alone is
  read by `annotation_id`, one passage of its quote at a time (`text_offset`,
  `text_limit`, `text_version`; the browser route ignores these keys).
  An annotation's discussion threads (`GET /annotations/:annotationId/threads`,
  `PgCommentRepository.listThreads`) are shared the same way
  (`reader.annotations.threads`): the browser keeps its body; the model gets,
  from the Personal Space alone, each thread's id, status and times with its
  comments' text and times, never their authors. Each thread and comment given
  is pinned as itself at its generation (`readableReaderDiscussionRoots`,
  `access_revision` of `reader_comment_threads` / `reader_comments`, migration
  0053: a thread's archive and restore, a comment's text and status), so
  archiving one thread or one comment alone stops a context given it, and so
  does restoring it or rewriting the comment since, even with no check between.
  A Source item's retained
  versions (`GET /source-items/:itemId/versions` and `.../versions/:snapshotId`,
  `ReaderSourceVersions`) are shared too (`reader.source_versions.list`,
  `reader.source_versions.get`) in any Space the person reads: the browser
  keeps its bodies and refusals; the model gets each version's id, capture time
  and whether it is current, and an earlier version's text one passage at a
  time under the item's Reader gate and the version's own snapshot and Artifact
  gates, refused (409) once that text changed.
  A Source item annotation records the body version it quotes
  (`body_version_json`, migration 0052: the extracted Artifact, the extracted
  snapshot fallback, or neither for the excerpt) as a proof bound to its quote
  (`proof: quote_range_v2`, `quote_sha256`; an earlier build's `quote_slice_v1`,
  checked with a `slice` that truncates or clips its range, is never taken as
  stored but judged again on the inline body of the Artifact it names at its
  `utf16` range, and proves nothing for the excerpt, a range of another unit, or a
  body that cannot be re-read so). Create sends `document_version`;
  the server reads the body the Reader actually shows (the same visibility,
  parse and fallback choice, inline bodies only, never a file inside the write
  transaction) and records the proof only when the claim names exactly that
  version and the quote is that body's normalized text at the anchor's range.
  Range replace records it only when the new quote is that slice of the
  hash-checked document at its new range. Otherwise the annotation is kept for
  the person with no proof. That version is pinned through its own gates and
  closes the annotation's Source lineage; an annotation without a proof, with a
  version recorded before quotes were checked (no `proof`), or with a proof of
  another quote is withheld from the model. A report carries the document
  version it was measured on (`content_hash`, `structure_hash`), the place
  (`block_index`, `pm_pos`, `text_offset`, ≤200-char quote, ≤80-char text
  before), its progress fraction and the time it was measured.
- **Server rules.** The server reads the document's current version through
  the Reader resolver without recording an open (`getDocument(…,
  { recordOpen: false })`); a report on any other version is not applied
  (`accepted: false`), however late its time, so a tab left open on an old
  version cannot take the position back or undo a reset. A stored position
  from an earlier version is replaced by the first current-version report.
  Within a version: `current` follows the latest `client_at`; `furthest` grows
  only from a report that `dwelled` (5 s at one place) and never drops on
  rereading; `reset_furthest` sets it to the current place, also backwards,
  and wins over reports measured before it. Concurrent first reports insert
  once (`ON CONFLICT DO NOTHING`, then the same transaction locks the row and
  applies the other). The version check and the write are one transaction
  with a fixed lock order: the document's own content row `FOR SHARE`
  (`source_items`, `source_snapshots`, `project_research_reports` or `notes`),
  then the position row `FOR UPDATE`; the current version is read on that
  transaction after the first lock. Content writers update that row (the
  canonical `saveSourceReadingDocument` locks it `FOR UPDATE`), so a rewrite
  either commits before the request (and the report is judged against it), or
  commits while the request waits (a 409, and the next try is judged against it:
  no writer locks a second time, which could be in another order), or
  waits until the position is stored; writers never lock positions, so the
  order has no cycle. Every stored change increments `revision`. `client_at`
  is the clients' own clock: it orders reports of one version, a clock more
  than 5 minutes ahead is refused, and a clock up to 5 minutes fast can still
  outrank a correct one — a tie-breaker, not proof of real order across
  devices. Each write reads the current document once (the cost of a document
  read per save, at most every 1.5 s while reading).
- **Client.** Each measurement is an immutable snapshot of document, version
  and session epoch (`sessionEpoch()` in `lib/sessionResidue.ts`); a send uses
  only the snapshot, so a place measured before a document switch or a new
  version goes out with its own version (and the server then decides). A run
  is per document version: a new version of the same document starts a new
  run. Replies are shown only by increasing `revision`, so out-of-order
  replies cannot roll the display back; a reset the server did not accept is
  reported as not set. A 401/403/404, or the end of the session (logout,
  401, another tab's logout), clears the shown position, disables its
  actions, makes every reply in flight change nothing and sends nothing more —
  including on leaving. An ordinary failure is shown ("position not synced")
  with an explicit retry of the same write — measurement, its time, dwell and
  reset — reported like the original action (a retried reset says whether it
  was set); a pending failed reset is not replaced by a later ordinary
  failure, and the next stop also retries ordinary reports. A superseded
  report shows that a newer position was saved. A stale document version
  asks the person to reopen the document and stops reporting from that version.
  An ordinary position load failure leaves the text readable and shows a
  dismissible alert with “Try again” outside Focus mode. The button retries
  the saved-position read for the current document and runs the usual restore
  decision on success.
  The progress panel's explicit reset can still send a write while the read
  is pending or has failed. Reports go 1.5 s after scrolling stops,
  again after the dwell, and on `pagehide` / hidden tab / leaving the document
  with `keepalive`: the browser may complete it after the page is gone, but
  that is best effort, not guaranteed. Automatic reports wait for a successful
  position read and a restore decision, so opening never saves "the top".
- **Restore.** With no saved place or a place saved at the start (zero progress
  and text offset), the Reader stays put. Otherwise it waits for fonts to be
  ready or 1 s to elapse, then for the next animation frame. When both content
  and structure hashes match, the Reader first uses an in-bounds `pm_pos`.
  Otherwise it searches for the full saved quote in the displayed text if the
  trimmed quote is at least eight UTF-16 units long. It accepts a unique
  occurrence or exactly one occurrence with matching preceding text, considering
  all matches. For repeated quotes, a saved context shorter than 40 UTF-16 code units
  also requires the occurrence to be at that offset from the start. When
  location fails on the same version, the Reader falls back to the saved
  fraction of the scrollable height.
  Across versions, the Reader jumps to the located position when it finds a match.
  If location fails, it stays put and offers "Go to about the same point"
  or reading on from where the person is. A wheel event, touch movement, pointer
  press or scroll key before the initial jump skips it and offers "Back to where
  I was". After automatic placement, Reader surface resizes (for example, from
  late images or fonts) reapply it for up to 4 s, ending early on the same user
  input. The progress bar shows the current place and a furthest marker;
  the progress panel shows sync state and keeps going back and the explicit
  reset separate.
- **Appearance** (Aa): Smaller text and Larger text step through 14, 15, 16,
  17, 18, 19, 20, 22, 24 and 26 px. Auto uses 18 px, or 17 px when the
  reading pane is at most 560 px wide. From Auto, the buttons set 17 or 19 px
  respectively. Line spacing offers Compact, Normal and Relaxed. Column
  width offers Narrow, Medium, Wide and Full width. Typeface offers Sans and
  Serif. Page colour offers Match app, Light, Sepia and Dark for the reading
  pane only. Restore defaults resets all five settings to Auto, Normal,
  Full width, Sans and Match app. The popover also contains the separate,
  per-document Automatically highlight selected text toggle, off by default.
  On opening a Reader, the pane and controls use the current tab's cached
  appearance or the defaults during the read, with no loading indicator.
  The loaded settings apply unless the person has already made a local
  change. An invalid response falls back to the defaults. A failed request
  leaves the current appearance in place without an error message.
  Size, spacing, width and typeface apply at once as column custom properties.
  Page colour applies at once to the pane through `data-reader-theme`.
  The preferences are stored in the person's user settings
  (`reader.appearance`, scope `user`, through `ScopedSettingsStore`;
  `GET/PUT /api/v1/reader/preferences/appearance`), so they follow the person
  across devices and Spaces. Changes are saved 0.5 s after the last change;
  a failed save says so and keeps what is shown.
  The person's Web personal Assistant reads the same value through its
  `reader_appearance` account selector (`ReaderAppearanceSettings.forUser`;
  see [agents.md](../modules/agents.md#account-personal-assistant)).
- **Contents** opens from the Reader toolbar or the configurable shortcut
  (default `[`), including when the document disallows annotations. Focus mode
  hides the panel.
  It lists non-blank top-level body headings in document order, indented by
  level, and shows “This document has no headings.” when the list is empty.
  While open, it marks the last heading at or before the reading position near
  the top of the pane as current. Selecting a heading scrolls the reading pane
  to it and sets the active block for keyboard navigation. The overlay closes
  after the jump and the docked list stays open.
  Contents docks on the left at a Reader row width of at least 1180 px and
  overlays the text below that. Opening it as an overlay closes the inspector.
  Toggling the inspector open as an overlay (Reader row below 960 px) closes
  Contents. Resizing the row can leave both panels open, and creating a comment
  can open the inspector alongside Contents.
  Until the user explicitly opens or closes the inspector in the current Reader
  instance, `ResizeObserver` closes both panels whenever it measures a row width
  greater than 0 and below 960 px. Selecting an annotation whose body is available
  opens the inspector and closes Contents if Contents is in overlay mode.
- **Find in this document** opens from the Reader toolbar or the configurable
  shortcut (default `/`). It trims the query and finds up to 1,000
  non-overlapping literal matches within text blocks, including across
  formatting marks. It lowercases the query and document text using the default
  locale. If lowercasing changes the length of the document text, it searches
  the original text with the already-lowercased query.
  The first match is shown automatically. Enter and Shift+Enter in the search
  field and the next and previous buttons cycle through all returned matches.
  The count includes them all. At most 300 matches are painted around the
  current one.
  Escape in the search field closes the bar and restores the pane's scroll
  offset from when the bar opened. The close button and the toolbar toggle
  clear the highlights without restoring that offset. The bar sits above the
  scrollable pane. Its placeholder distinguishes it from Reading list search,
  which searches titles, summaries and sources.
- **Focus mode** toggles from the Reader toolbar or its configurable shortcut
  (default `F`). It hides Shell chrome, Project navigation and side chat (all
  marked `data-shell-chrome`), what a host page has around a PDF (`data-reader-frame`), the Reader header and banner, the restore notice,
  Contents and the inspector. The Project area layout uses one column. The
  document lead, any open Find bar and the dimmed Reader toolbar stay visible.
  The research report's separate contents and references sidebar also stays
  visible where its layout shows it.
  Exit from the toolbar or floating **Exit focus mode** button, press the same
  shortcut again, or press Esc when no earlier Escape action takes precedence.
  Exiting restores normal layout with the current panel state and responsive
  rules. Both toggles keep the same scroll pane. If its width changes, the
  position hook restores the reading place from an available pre-reflow text
  anchor. Leaving the Reader clears focus mode. Reopening starts in normal
  layout with the usual panel preferences and saved reading-position restore.
- **Code blocks** have a **Copy code** button that copies the stored text
  exactly. The button briefly shows **Copied** or a message to copy the text
  manually on failure, then returns to **Copy code**. The button is a widget
  outside the document tree, so quotes, anchors and block indexes exclude it.
- **Images** rendered as `<img>` open larger in a dialog when clicked or when
  focused and activated with Enter or Space. The dialog uses the image's
  existing address and can be dismissed with its **Close** button. An image
  shown as a link stays a link, so enlarging never requests an image the policy
  withheld.
- **Annotations**: the selection toolbar and the selected annotation offer
  copy. The notebook starts on **All**. It shows filter buttons with counts
  when there are at least two choices besides **All**, drawn from types
  present in the list and **Not located** when any annotations are unlocated.
  If the selected filter becomes unavailable, the list shows **All**.
  The notebook shows an unlocated count and badges the affected rows.
  Selecting an unlocated row opens its details without a document jump.
  Selecting a located row scrolls its passage to the centre and briefly
  flashes it. With reduced motion, the jump is instant and the passage gets
  a static outline. Removing an
  annotation offers Undo, which is real: the server restores the archived row
  (owner only, `PATCH status: active`, and only while the document is readable
  — creation's rule) with its comment threads; an unsent draft is not
  restored. Undo requires the Reader, session, document and annotation
  authority that removed it. Evidence and proposal actions keep their meaning:
  evidence is saved directly, proposals wait for review.
- **Motion and focus**: smooth scrolling, flashes and transitions are off under
  `prefers-reduced-motion`; every Reader control has a visible focus ring.
- **Touch and narrow screens**: under `(pointer: coarse), (max-width: 768px)`
  the Reader's tools, header, selection toolbar, find bar, contents,
  inspector, popovers and the Reading list (`.reading-touch`) get 44 CSS-pixel
  hit areas, buttons, links and text fields alike, by one rule in `index.css`, set in px so a smaller root font cannot shrink them; the shared
  `Button` is unchanged. Popovers (Aa, progress) are placed inside the visual
  viewport, at most 320px wide, and scroll when taller than the room left;
  checked at 320px and at 640 CSS px (a 1280px window at 200% zoom — an
  equivalent layout width, not browser zoom).
- **Performance budget** (low-end phone, emulated as Chromium 390×844 with 4×
  CPU throttle — a proxy, not a device; set before measuring): for a
  2,000-paragraph article, open ≤3 s, scroll frame p95 ≤50 ms, find (~1,000
  matches) ≤400 ms,
  place measurement p95 ≤8 ms. `reader-journeys.browser.mjs` measures it and
  warns on timing exceedances without failing the run. Its matrix open-time
  budget also warns; memory and functional assertions still fail.
  Decorations are rebuilt only when the document or what they show changes,
  not on selection changes.
  A second case measures selection, placement and annotation on the same
  article with 200 stored anchors (unique, context-proved English and Chinese,
  ambiguous, missing), at 1440×900 with 4× CPU throttle; budgets, declared
  before measuring, warn only: longest main-thread task during a 40-step drag
  ≤100 ms, pointer-up to toolbar ≤200 ms, Highlight to painted ≤500 ms, open
  to placed annotations ≤3 s. It asserts which anchors are placed (all 160
  provable ones, no ambiguous or missing one) and that the drag becomes one
  annotation with context; `READER_INTERACTION_OUT` writes the timings and every
  placement so two builds can be compared.

SourceItem document reads accept `origin=project` alongside `serendipity` and the
default `library`. Project-origin opens remain private skimmed state and do not
feed the personal interest profile. Completion binds Sources’ retained-body revision. The first extracted body,
metadata rescans and raw snapshot hashes preserve completion; a genuine later
body change invalidates it. Sources database guards keep this meaning for older
writers during rolling upgrades. Unconnected shared saves are readable through
the existing content/Project ACL regardless of who originally saved them.

Reading list progress: `ReadingService` attaches the viewer's own
`reading_progress` (current, furthest) to the source items of the page it has
already authorized, read from `reader_positions` through
`ReaderPositionStore.progressForSourceItems` — an explicit Reader → Information
Digest read boundary (B33): only the caller's rows, only for listed items, and
it never changes read state.

Library's wrapper preserves the incoming project/serendipity origin when a
re-extraction reloads the document. Reading navigation allows only local bounded
return destinations: personal reading, Project reading, Sources candidates or
settings, the research reading-list tab, and fixed personal/Project daily editions.
Edition links use the snapshot’s scope/date, not article time or the browser’s
current day. Project edition links carry their actual `projectId` context;
`readingReturnTo` compares it with the destination (not SourceItem ownership).
The whitelist reuses `safeAppPath`, accepts only canonical paths and exact query
shapes with real calendar dates, and rejects extra query, fragments, encoding,
external paths and Project mismatches. Undated legacy edition entries remain
valid. The return label for either edition is Daily editions / 每日版.
The Library Reader clears its body, annotations and tools during render when
the session, user, Space or Project context changes. A different day within
the same scope refreshes the briefing navigation and keeps the open article.
Old briefing and document replies cannot restore the earlier scope. Reading
list neighbours and return positions stored in the tab require the same user,
Space and list address. Older entries without a user are ignored.
Reader extraction results/failure details fallback, header metadata, Inspector
selection/comments/actions and notebook copy use the shared browser locale catalog.
Annotation/open-thread counts use i18next plural rules (English one/other; Chinese
uses the same count wording for every number). User-authored text and recorded
server error details retain their original content.
A panel (`.reader-inspector`, annotations or questions) scrolls in `.reader-inspector-body`
and ends above a strip in which Shell’s floating buttons stand, as the assistant beside a note does. The
phone's drawer covers them together with the navigation bar, and is never lower than they reach.

Agent-assisted Source collections can supply literal source text or Agent synthesis
with supporting links. Both retain the Agent-provided/unverified label; synthesis
is explicitly distinguished from original text. Repository overviews identify
README/documentation as their basis. These use existing extracted Reader artifacts
and permissions. Link-only results show an explanation and original-source link,
not fabricated content. Existing metadata-only Source policy is not widened.

Reader's Sources wrapper observes the unified [material processing](SOURCE_MATERIAL_PROCESSING.md)
operation instead of invoking extraction jobs itself. Queue/progress/cancel and
Source-wide text-storage review use existing Run/Source authority. New URL saving
and old-link preparation use the same control and writer. The shared execution
picker lives in `apps/web/src/components/agents/AgentExecutionPicker.tsx`.

## Exact topic-update confirmation

The Library SourceItem route may carry `change=<immutable topic change id>`. It
keeps the same canonical Reader document/annotation resolvers and offers an
explicit localized confirmation for that update. The action goes to the existing
Reading state API with `topic_change_id`; the server checks the actual item's
full-content/Source consent and the topic's owner/Project read access atomically
with the per-user acknowledgement. Opening a document, confirming an old update,
or marking its ordinary material state does not acknowledge a different update.
This transport changes neither document content nor its global read/body revision
or annotation anchors. A fabricated/stale/inaccessible change identifier returns
not found and cannot confer access.

批注引用导出由 Reader 工具栏提供：点击后重新读取当前文档的授权批注列表，
只导出 active 且正文可读的引用、类型、标签、颜色及创建时间为 JSON。
不读取评论线程，不使用缓存正文/标题，不导出锚点、成员身份或不可读批注。
切文、卸载、会话变化或批注权限世代失效后，不触发下载；失败可再次点击。
下载动作不表示浏览器已将文件成功写入磁盘，因此不显示虚假的保存成功提示。

Reader 的键盘执行、帮助及已绑定动作的提示共用 readerShortcuts 动作表。
帮助弹窗可在本浏览器重设高亮/评论/区域/书签/目录/批注栏/查找/专注的单键，也可清空（显示“未设置”）；
已保存的键位表缺少某个动作时，该动作取默认键；默认键已被用户分配给其他动作时则留空。
只接受无修饰的英文字母和 [ ] / ; , .，按 event.key 遵循当前布局。
重复或无效键拒绝保存，默认键不再执行，可恢复默认；方向键、Esc、? 保留。
输入框、IME、已处理事件和模态保护在改键后仍有效。无新增远端设置或依赖。

可选自动高亮默认关闭、切文关闭；在 Aa 中主动开启，仅对鼠标/触屏结束的
原生非空文本选区创建高亮，不把点击整段或复制本身当成创建动作。
文档必须明确 can_annotate 且批注列表已完成读取；服务端仍执行完整写权限校验。
复用标准创建及归档/恢复生命周期，不引入独立写入接口；自动创建后的撤销
失败保留入口、成功才关闭。默认选择和复制保持无写入。


### Quote range replacement

The inspector can adjust a located quote using two draggable boundary controls,
keyboard arrows and explicit 44px fine-step buttons. These build previews with
Reader's own ProseMirror positions; directional UTF-16 snapping traverses emoji
without splitting surrogate pairs. Until Save, the original annotation remains.
Cancel has no write; once saving begins Cancel/Escape cannot pretend to undo the
accepted request. Errors keep preview and original for retry. Overlap remains
separate annotations, not a merge. Unlocated quotes cannot be guessed.

`PATCH /reader/annotations/:id/range` accepts a strict protocol request naming the
prior quote/anchor and shown content/structure hashes. The shared document-version
lock (also used for reading position) precedes the annotation CAS. Current author,
document readability and active status are required. Stale edits return409; labels,
visibility, threads and annotation identity are not changed. A new anchor remains
unverified until normal actual-tree relocation proves it. Late/unowned responses
never update a new editor; access refusals clear the preview.

### Independent document notes

`GET/POST /reader/documents/:type/:id/note` resolves a private per-user association.
A PDF and the text of a Source item that shows it have **one** note: it is bound to the file (`file`) and
to the item it was opened from, and found through the file or any Source item that ever showed it. With
several bindings the file's wins, then the oldest, so the answer is always the same; an unavailable note is a
409 and never replaced by another. It stays with the file and with the item when they part.
GET creates nothing. Explicit POST is serialized per person/document and reuses
canonical Notes creation with access-owned Personal Space resolution. The note is
private, separate from quote annotations, with no copied article title/text. Its
body, editing, revisions, folders, sharing and deletion remain Notes-owned.
Reader stores only `reader_document_notes` (typed document or file in its original Space,
owner, Note id and Note Space). Each read checks both current document and Note
access. Rename does not break the association; deleting a document cannot cascade
into the person's note. Deleting the Note root removes only the binding. No
implicit Project sharing or widening of the generic `note_links` endpoint occurs.
The Reader dialog requires confirmation before creation and opens the existing
Notes editor in its actual Personal Space. In Notes the note is found under
[*Reading notes*](#reading-notes), with its document. Lost responses reconcile via a fresh
GET; unmount, scope/ABA and session changes drop stale links.


### Reading notes

What a person marked and the notes they wrote, gathered by document, and references to it in Notes. The
[annotation design](../plans/pdf-annotation-design.md#54-reading-notes-31) has the reasons.

- **Gathered** (`reader/readingNotes.ts`): `GET /reader/reading-notes` pages the documents
  of one Space, the one last annotated or written about first, and `GET /reader/reading-notes/annotations` the
  annotations of one, pages before texts, each in its own order. A document is there for its annotations or
  for its note alone, then as the newest version of its file. Shown is what the person
  can read in full, made themselves or shared in a Project they read, on a document they can
  read now as the person alone (`documentAccess.ts`, one question per kind of document for a
  whole page). `documentKeySql` groups as `ReaderDocumentNotes` binds. Nothing is stored. The
  cursor of the documents is sealed (`sealPlace` of `files`), as every reader list's that leaves
  out rows after finding them. Asked about a document the person cannot read, the annotations are
  empty, and a note that they cannot open now or that is in the trash is not named and lists nothing.
- **The note** is the document note above; a retained version of an item's text now shares it.
- **References** (`reader/noteExcerpts.ts`): `POST /reader/annotations/:id/note` creates the
  note when there is none and appends a `readingExcerpt` atom through the Note writer. The
  server copies quote, page and title into `reader_note_excerpts`; the request can name none
  of them. Removing the annotation or the file changes nothing there.
- **Who sees one**: `GET /reader/notes/:noteId/excerpts` shows it to whoever inserted it, to
  who can read the original now, and to every reader of the Note when it is `shared`; to
  others it is `{ id, hidden: true }`. An address comes only with access to the original.
- **Sharing and converting** (`PUT /reader/note-excerpts/:id/sharing`,
  `POST /reader/note-excerpts/:id/convert`) need write access to the Note. To share, or to turn
  the reference into ordinary text, the person must also manage the original
  (`mayShareOriginal`: a Source item, or a place that shows this version of a PDF, and
  `deliveredByConnection` finds no connection at the item, a capture or an origin). Otherwise `convert` marks the row `plain`: shown as text with its
  source, still hidden from who may not read the original. `lockReaderWriteTarget` takes the Note's
  Project in one phase with the document's Projects, before the document; when the Note is in another
  Space, both Spaces are locked in the order of every release across Spaces
  (`lockSourceRetrievalReleaseBatch`). A right to share that came while the request waited is a 409.
- To a model a reference shows its quote only in `reader.note.read` and only through the door above; everything else that
  reads a Note says nothing of it. The gathered view has no person-read entry for the Assistant.
- **An answer** that the person added from the [panel](#questions-about-a-pdf) is a reference of kind `answer`: question, answer and
  pages are kept in `reader_note_excerpts` under the same rules.
- **In the pages**: *Reading notes* is a view of the Notes workbench
  (`modules/knowledge/ReadingNotes.tsx`), online only, each Space for itself. The note of a document
  has a line of its own below it, *Document note*, which opens it. That note is in the Personal Space, whose
  list therefore has the documents of every Space, each asked for itself. Opening a note
  keeps the list it was reached from, which tells whose note is open. Both Readers offer *Add to note* on a selected annotation
  (`AddToNoteButton`), also on one of another person. `?annotation=` selects and shows it in
  the text Reader as in the PDF Reader, once, so a later choice stays.
- **In a Note** (`components/editor/ReadingExcerpt.tsx`): one request per open Note, asked
  when a reference is on the page and again when the person returns or the Note changes; a
  refusal takes the quotes off the screen. One that is hidden, belongs to another Note or was
  refused reads the same. A trusted device opens personal Notes in its own editor, also while it is
  connected, and keeps no quote: that editor asks too, and says that a quote is shown online only
  without a connection or when the server does not answer. The clipboard, the saved body and a manuscript export carry no quote.
  A reference is selected, dragged, moved and removed as a whole
  ([Input and reading](../modules/knowledge-base.md#input-and-reading)); that never touches the annotation or `reader_note_excerpts`,
  so undo and an earlier version of the Note show the quote again.
- `server/test/readingNotes.browser.ts` runs this in the real pages over the real API.

### Final responsive/interaction acceptance additions

Reading-list article navigation has an optional browser-local swipe preference.
Only top-level prose (paragraphs/headings) accepts short horizontal touch gestures;
vertical pan and pinch remain native. Tables, code, media, links, existing text
selections, long presses, multi-touch/cancel and stale scope/session gestures never
navigate. It follows the existing full-access neighbour/cursor sequence and never
marks read. `useReaderArticleSwipe` owns listeners, not another navigation store.

The position hook keeps a pre-reflow text anchor when the Reader's width changes,
then restores its exact same-structure PM position; a previous pixel offset is not
a reading place after wrapping. Height-only changes do not trigger this restore.
Observers/animation frames are per document/version/session and stop on revoke or
unmount. Portrait/landscape/portrait preserves paragraph and saved annotation.

Extended performance acceptance uses synthetic short20/long2000-paragraph texts
with0/20/200 annotations, three samples per cell, Chromium390×844/4×CPU. Budgets
are declared before measuring: each open<=3000ms, GC-retained JS heap<=128MiB,
10 SPA document replacements after GC grow<=16MiB. JSON reports every sample and
per-cell p50/p95 (3 samples, not a large statistical study). This measures browser
JS heap, not device RAM or physical phone speed. Actual tab zoom200% is tested via
an ephemeral Chromium extension's `chrome.tabs.setZoom`, verified by getZoom=2,
1280→640 CSS width/devicePixelRatio1→2/visualViewport.scale1/CSS zoom1. The profile
and extension are isolated temporary test artifacts, never a user's browser.
Light/dark gallery captures normal, hover, focus, selection, pending/disabled,
failed save and saved highlight. Delayed synthetic image completion after restore
also retains the same text anchor. Native mobile selection/keyboard and assistive
technology still require real-device acceptance; AX/layout proxies are not that.

### Project original/analysis record contract (R1)

`GET /api/v1/reader/source-items/:itemId/records?offset=0` is a read-only,
Project projection (`project_id` is required for a global material referenced by
a Project Following) with 25 authorized records/page and max offset10000.
It returns `original`, `original_availability` (retained/not_retained/unknown),
and `items` with snapshot/artifact IDs, role (original/analysis/legacy_analysis/
unknown), captured time, declared provenance format, originating Run and original
snapshot reference. Pagination returns `truncated=true` rather than an invalid next
offset when the explicit history bound is reached. There are no body text, private counts or hidden titles in
this projection. Full parent/Source/snapshot/Artifact/Run/dependency checks precede
exposure; denied records are omitted. The returned snapshot can be read using the
existing `documents/source_snapshot/:id` resolver. This GET neither records an
open nor starts work, mutates current pointers or changes private reading state.
Project Reader payloads also expose the role of the artifact actually shown.

Original availability is independent of the requested page. `retained` requires
a currently readable deterministic original. Old/custom/metadata/raw snapshots,
an existing body pointer, or an inaccessible possible original yield `unknown`,
not a claim that the original never existed. `not_retained` is used only for
authorized analysis-only history with no possible-original record or pointer.
The existence check returns no inaccessible snapshot identity, title or count.
Analysis reads require both current retention/capture policy and consent for the
frozen actual destination on every contributing Source, even without an original.

Old item links continue showing their own legacy body and anchors. A deterministic
retained original is a separate snapshot reference, not a silent replacement of
that legacy body's identity. Existing `/versions` remains extracted-body history;
new analysis summary snapshots do not enter its body-version sequence. The
Project Reader switches between original and analysis versions through these
records (`ProjectReaderTools`). Records list texts and analyses, so a saved PDF
without text yields `unknown` here; the Reader calls the original available while it
has that PDF open. See [Library](../modules/library.md#project-reading-four-views-r5).

R4 private Project investigations are ordinary private `source_snapshot` analysis
versions. Their operation returns the exact report snapshot and supplied-original
snapshot; Reader does not select a newer original on report open. Current Source,
Project/purpose, original/history and actual-egress gates remain authoritative,
including Artifact exports. Original and report keep separate annotation/position
identities. Opening either does not favorite or start an investigation.

### Problem-bound research reports

Bound reports reuse `projectResearch/reportAccess.ts` and the P3 full call
content gate in both document resolution and annotation/document access checks.
A withdrawn Source, unreadable Thread/initiating Run or retained input therefore
cannot be bypassed through `/reader/documents/research_report/:id` or reading
position/annotation APIs after the report page refuses content. No partial
cached synthesis is reconstructed. Unbound historical reports retain their
existing Project/reference contract. Safe Operation status and Stop are reached
through the problem workspace records, not a relaxed Reader content gate.

Bound Research report resolution and annotation reads enforce the report call
gate, including originating Thread/Run and current Source access. Research
archive artifacts use the same provenance checks through the canonical Artifact
ACL and full-content gate; opening an archive ID cannot bypass a withheld report.


### Write operations (operation core)

The Reader write URLs are formal core adapters (human session
only, explicit `Idempotency-Key`, strict input, no Agent visibility, no approval
mapping), registered in `server/src/modules/reader/operations.ts` and
`operationRoutes.ts`. The proposals URL serves two proposal kinds:

| URL | Operation | Writer |
| --- | --- | --- |
| `POST /reader/annotations` | `reader.annotation.create` | `PgAnnotationRepository.createAnnotation`; in a PDF `PgFileAnnotationRepository.create` |
| `PATCH /reader/annotations/:id` | `reader.annotation.update` | `updateAnnotation` (author only; Undo restore) |
| `DELETE /reader/annotations/:id` | `reader.annotation.archive` | `archiveAnnotation` (author only) |
| `PATCH /reader/annotations/:id/range` | `reader.annotation.range.replace` | Reader write Job → `replaceAnnotationRange` |
| `POST /reader/annotations/:id/comments` | `reader.comment.create` | `PgCommentRepository.createComment` |
| `PATCH /reader/comments/:id` | `reader.comment.update` | `updateComment` |
| `PATCH /reader/comment-threads/:id` | `reader.thread.update` | `updateThread` |
| `POST /reader/annotations/:id/evidence` | `reader.evidence.create` | `createEvidence` (candidate Evidence) |
| `POST /reader/annotations/:id/proposals` | `reader.memory.propose` / `reader.knowledge.propose` | `createProposal` (pending proposal only) |
| `PUT /reader/documents/:type/:id/position` | `reader.position.write` | Reader write Job → `ReaderPositionStore.write` |
| `PUT /reader/file-versions/:id/position` | `reader.file_position.write` | `ReaderFilePositionStore.write`, without a Job |
| `PUT /reader/preferences/appearance` | `reader.appearance.set` | `ReaderAppearanceSettings.set` |
| `POST /reader/documents/:type/:id/note` | `reader.document_note.create` | `ReaderDocumentNotes.create` (canonical Note writer) |

- Proposals: the body's `proposal_type` selects the operation through the shared
  `registerActionSplitAdapter` (`discriminant: 'proposal_type'`); the value stays
  in the body, so each strict schema refuses any other kind with no write.
  `memory_create` carries gate class `belief_reach`, `knowledge_create`
  `exposure`; both use policy action `proposal.create`, every other Reader
  command `reader.write`. Proposal review/apply is unchanged (B10, ADR 0003):
  no active Memory or accepted Knowledge is written here.
- Admission: `resolve` binds the authority-free target lineage
  (comment → thread → annotation → document); `authorize` runs the Reader target
  fence below, before the person is locked (`domainAuthorizationFirst`: Projects come before people),
  and refuses a changed lineage. Domain 400/409/422 refusals are
  cached as `operation_conflict`/`operation_invalid_input` (domain `reader`)
  without reflecting server text; 403/404 are `operation_not_found`.
- Receipts are identity/kind only (`ReaderWriteReceipt`), never a quote, comment
  or position. Every fresh or replayed release reruns the current document gate
  and the annotation/comment/thread, Evidence, proposal, note or Job identity as
  the person alone; lost access replays as `operation_not_found`. A note's receipt needs one of the
  document's bindings to name that Note, not that it is still the one chosen. The web client
  rereads bodies through the ordinary Reader GET readers.
- Reader target fence (`writeAuthority.ts`, also used by direct repository
  callers): discovery, then `lockReaderDocumentClosure` (`provenance.ts`), the
  document-version row and annotation/thread/comment rows, rediscovery, then
  `assertDocumentReadable` and the annotation's own `full` decision (an author's
  own archived annotation passes so Undo works; the writer still enforces
  authorship). For a version of a PDF `holdFileVersion` stands in for the closure, the version row and
  the document gate. The closure is exactly what the document gate consults: retained
  Source bodies and their Source/connection/channel/subscription locks; for a
  research report, its operation, research call Thread, requesting Run, typed
  input references (Note/Thread, Task and its grants, Artifact) and Source
  items/channels; and, level by level, the research operations that produced
  any Artifact in the closure (bounded at 200 nodes). If the same document root
  only moved its retained-body pointers while the writer waited, the new
  closure is pinned once; any other change is a conflict. Report reads keep
  per-reference `unavailable`; the closure never denies a whole report for a
  cited reference.
- A file-backed Reader body is read from one open handle, checked to be a
  regular file there, and read at most `READER_BODY_FILE_MAX_BYTES` (64 MiB)
  plus one byte (`readHandleBounded`); a larger body is unreadable (`null`),
  never buffered whole.
- Body-reading writers (position, range) never read a file inside a
  transaction. The operation queues one `reader_document_write` Job
  (`max_attempts=1`) and returns 202. The handler uses the Source dispatch start
  fence: it prepares the document's file-backed bodies outside any transaction
  under the Job effect credential and seals them, then one short settlement
  transaction locks this Job's current claim row, re-runs the fence and the
  current-version check, and calls the canonical writer with only the sealed
  bodies. A body pointer that moved after preparation is never read
  (`ReaderPreparationStale`, a 409): a range replacement reports `conflict`;
  a position write, whose access and claim checks already passed, reports
  `stale_document` and writes no position row (the report was not measured on the
  version the document now has). A lost
  claim writes nothing; an unknown outcome is not repeated. Results are status
  only (`applied`, `not_accepted`, `stale_document`, `conflict`, `invalid`, `unavailable`),
  suppressed from generic `/jobs`, and released by
  `GET /reader/write-requests/:jobId` to the requester under current document
  access. Direct pool callers may still prepare first via
  `readerFilesOutsideTransaction`; inside a transaction a missing preparation is
  an error.

### Internal DB writer transaction boundary

Annotation creation/update/archive, comment creation/update, thread update,
annotation-derived Evidence and proposal submission own a short transaction when
called with a Pool and join a caller transaction (including the operation core)
through `withQueryableTransaction`. Admission, row writes and inherited grants
commit or roll back together. Comment authorship alone no longer authorizes
editing after document or annotation access is lost.

### Document and annotation dependencies

`documentAccess.ts` owns document and retained-version read admission.
`writeAuthority.ts` uses those gates in the existing lock order and registers
the PDF annotation policy guard beside its lock callback. Repositories call
that lock path before mutating annotations or comments.
