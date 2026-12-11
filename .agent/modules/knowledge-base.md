# Module: Knowledge Base

## Status
Knowledge is a first-level product module.
Backend has the canonical schema,
`/api/v1/knowledge` API, and proposal apply handlers. Frontend: `/knowledge` is a thin
entry that redirects to the last-used workspace (default `/knowledge/notes`);
`/knowledge/home` is an **optional** overview hub, never the forced landing. Sub-areas
(Notes / Wiki / Sources / Cards / Domains) switch via an in-header breadcrumb switcher
(`Knowledge / Notes ▼`) — there is **no** Knowledge scene sidebar or tab strip, so each
workspace owns its own layout. Notes is a working-knowledge workspace (configurable
collection tree + open-note tabs, create / edit + links/backlinks); Wiki is the KnowledgeItem browser under
`/knowledge/wiki`; Sources lists evidence; Cards does not schedule reviews; Domains
(`/knowledge/domains`) mounts the Focus Area list and detail. The backend
supports source list/create/get/update/archive and item-source link CRUD;
the web client exposes Sources as list-only evidence browsing. There is
no automatic generation, assessment, or card-generation path.

### Frontend information architecture
- **Knowledge** is first-level; **Notes** are working knowledge; **Wiki** is powered by
  `KnowledgeItem`; **Sources**, **Cards** and **Domains** are Knowledge sub-areas.
- `/knowledge` opens the last-used workspace by default (Notes on a fresh client); the
  overview is reached intentionally at `/knowledge/home`, not forced on every visit.
- Cross-section navigation is the breadcrumb switcher in `KnowledgeSectionHeader`
  (last-used section persisted via `rememberKnowledgeSection`, excluding `home` and
  `domains`).
- The Notes collection tree is **local to the Notes workspace** and loaded from the backend,
  never a third-level global nav tier. PARA (Inbox / Projects / Areas / Resources / Archive)
  is only the default initialization template for a space. `NotesPage` claims
  `notes/*`, and the open note is read from the path, so the tree + tabs stay
  mounted while switching notes. The center list paginates folder contents and
  search results. Its summary query omits the rich-text JSON and plain-text
  body. Opening a note loads its content through the detail reader. While a note is open, desktop search shows results beside the
  editor. On narrow screens, the search button opens a results pane over the
  editor and choosing a note closes it. Changing folders, search terms, or the
  scope starts on page one.
- Global and Project Notes use the available edit pane width. The title,
  sticky toolbar, ordinary editable paragraphs and embedded blocks share the
  same left and right gutters. Tools wrap within the column on phones.
  Reading mode retains its centered document column and 72ch prose measure.
  A read-only Domain appears as secondary text.
- The shared editor keeps an unsaved title and rich-text body in session
  storage for the current account, Space, and note. Reloading the tab restores
  the draft after a successful note read. Browsers that restore a tab's
  session storage may also restore its draft. The existing authenticated-state
  cleanup clears drafts on sign-out, a session-expiring 401, cross-tab sign-out,
  or account switch. A pending save stays as a draft in its original Space
  when switching Spaces before it is sent.
- The editor retains the submitted snapshot and its idempotency key until it
  can reconcile the action receipt with the current note. This lets a reload
  or retry recognize its own committed revision after a lost response or
  failed read-back. Edits made during the save can advance only to the
  version from that receipt. A later server revision still requires conflict
  review when there is a newer local edit. History restore uses the displayed
  version and cancels any pending autosave when the user confirms discarding
  the draft.
- Saves use the draft's original note version. A version conflict keeps the
  draft editable and pauses autosave. **View latest version** reads the current
  server title and body, and **Copy draft text** copies plain text. Edit the
  draft to incorporate the server changes you want, then select **Save merged
  draft** to retry against the version displayed. A newer server edit will
  require another review.
- A Note or Wiki item can be filed into a Domain from its own detail surface.
  The `focus_area_id` read projection shows the current classification, including
  no Domain; the existing Focus Area endpoint enforces the owner/ownerless
  readable-content write rule. Filing does not change content access or the
  Note/Wiki write lifecycle (ADR 0015).
- The Web personal Assistant shares the browser's Domain list, detail and
  contents reads. Contents preserve the Projects and objects cursors and use
  the reader's existing visibility for each object. Model delivery attributes
  the page to the Domain and the Projects and objects it contains, subject to
  their Source policies and the source Space's egress settings.
- The Wiki list reads 80 items per page using the item reader’s `limit` and
  `offset`. Selecting all statuses sends `status=all`; omitting `status`
  still selects active items. Changing an applied filter starts on page one.
  Active-only text searches without other filters use ranked retrieval.
- Wiki detail and Knowledge Sources lists reset with their user/Space/object
  scope and discard earlier responses. A not-found response from an item
  command or its relation read clears the previously shown item and relations;
  a Sources request failure is presented separately from an empty list.
- `NotesPage` and `NoteEditor` are **route-agnostic**. The page takes a
  `NotesSurfaceScope` (`basePath`, `tabsScopeKey`, `renderHeader`) and the editor
  takes `noteId`, the optional route fragment, a related-link path resolver
  and `onNoteResolved` as props — no `useParams`, no `useOutletContext`. There is exactly one note editor implementation; a second
  note surface mounts this one rather than growing its own.
The tree lists active titles and visible placements via `GET /api/v1/knowledge/notes?view=tree`. Its 1,000-entry pages advance by the last note ID and carry no body or excerpt. `collection_ids` scopes the tree to a subtree and `note_id` refreshes one entry after a capture. The center pane retains its separately ordered, searchable pages.

Local recovery checkpoints the document synchronously on the first edit. Further edits keep a bounded journal of changed top-level blocks and title changes in the same tab's session storage. The next checkpoint includes the outstanding save and preserves conflict recovery.

#### Input and reading

In the open note, type `/`, `／`, or `、` in an empty top-level paragraph
to open the insertion menu, then type to filter block and template choices.
Use the arrow keys and Enter, or use **Insert** with touch or a pointer.
While an input method is composing, Enter and Escape remain available to
confirm or cancel the composition. Outside composition, Escape dismisses the
choices and preserves the text.
Concept (2W2H), Research, and Meeting insert editable headings and fields into
the current note. They are optional and use the same undo and autosave as
direct edits.

Regular paste recognizes Markdown syntax in a plain-text clipboard and turns
it into Notes blocks and marks. Rich HTML keeps supported formatting.
Ctrl/Cmd+Shift+V pastes literal text. An HTML excerpt gets a linked source
beneath it when the clipboard's CF_HTML header carries a valid HTTP(S)
`SourceURL`. Standalone links keep their original destination without
an added source. URI lists, page tags, and quotation citations do not
establish the copied page's address.
The source link is part of the note body and does not create a Sources object
or assign Source lineage.

**Read** presents the current title and body with editing controls hidden and
text selection and links available. Switching back keeps the editor instance,
including unsaved text and undo history. **Contents** lists document headings
in reading and editing modes. In editing mode the jump moves the caret to
the start of the heading. In reading mode the heading receives focus. Use
the return control to restore the previous scroll position. Outline state
belongs to the open note and does not change its route or saved block links.
Passage actions require a selection wholly within the current Note's authored
body. Dialog text, embedded previews, and live query rows are excluded.

In Global or Project Notes, **Read → Export saved HTML** downloads a
standalone manuscript from a fresh full-content read of the saved Note.
The file contains the saved title, authored rich text and source links;
open it offline or use the browser's Print / Save as PDF. Embedded block
previews and live query results have their own access rules and appear
as labelled placeholders. Unsaved changes remain in the editor.
With two or more open notes, **Read → Compile notes** lets the reader name
a manuscript and pick notes in chapter order. The exported HTML includes
a linked contents list and print page breaks between chapters. Each selected
note gets a fresh scoped read. If a chapter is unavailable, the dialog stays
open so the reader can change the selection and retry.

#### Saved Note queries

In Global or Project Notes, use **Insert → Note query** to add a query where
you want it in the body. **Edit query** sets an optional owning Project,
an optional exact folder, Active or Archived status, a keyword, and List or
Table presentation. The conditions combine. **Apply filters** updates the
block and the ordinary Note autosave saves it. Use a dedicated Note to collect
saved queries, or keep a query alongside the text it supports. Project Notes
hosts use the same form. Select the Project or folder explicitly when results
should stay within that scope.

Use **Copy block link** on a saved query and **Embed note block** in another
Note to reuse the definition. A live link follows changes to the original
block. A version link pins its saved definition and still evaluates against
current data and permissions. The embedding Note and the referenced Note
must both be currently readable under their respective read gates.
The query atom stores just its filter definition, view, and stable block ID
in Note drafts and revisions. Rich copy and cut carry the validated definition
and its origin and Space. Paste outside that origin or Space drops the query
block. An accepted paste gets its own block ID. Results live in memory and
stay out of the document, search text, revision history and clipboard. Old notes load through
the existing editor and need no migration.

`POST /api/v1/knowledge/notes/query` evaluates `host_note_id`, optional
`project_id` and `collection_id`, `status` (active or archived), and `q` (up to
200 characters). It returns `items` containing note ID, title, excerpt and
status, plus `has_more`. The response is private and has no HTTP cache.
Evaluation checks current full access and Source lineage for the host, then
runs the existing Notes visibility, status, folder, owning Project and
keyword predicates in a read snapshot for the requesting account and Space.
Project filters also require Project access. A keyword matches a literal
substring in the title or in searchable plain text. Body-only matches require
full content access and readable Source lineage. A title match can still
return a row when its Source lineage is unreadable, with an empty excerpt.
The host check selects only eligibility, and the result projection reads only
ID, title, summary and status. The response has at most 20 items, using one
extra row to detect truncation without a total. This caps returned rows, while
keyword matching and lineage checks for body-only candidates may examine more
rows. Folder queries use folder order. Other queries use recency with stable
ID tie-breaking. The four-second timeout applies to individual SQL statements.

The Pulse weekly review uses the same endpoint with `host_note_id` omitted,
`project_id` required, and `collection_id: null`. It reads shared Notes in the
owning Project across all dates and prioritizes Notes with a role before recency. Project and
Note access are evaluated for the requesting person, and unreadable Source
lineage withholds excerpts. See [Weekly review on Pulse](../architecture/PROJECT_WORK.md#weekly-review-on-pulse).

Visible query blocks revalidate on foreground activation, local Note change
notices, and after 15 seconds between polling reads. Focus and visibility
events from the same activation are coalesced. Simultaneous requests in one
editor session share an in-flight read when the host and filters match.
Embedded queries refresh after the source block passes its own revalidation,
including a conditional 304. Reading mode uses the same live results.
The last authorized result stays visible during background revalidation.
Refusals, failures, hidden tabs and access scope changes clear the result.
Server-side permission changes without a browser notice are picked up at
revalidation. Query links open through the ordinary Notes route with its own
access check.

#### Block references

In Global or Project Notes, type `((` followed by words from a title or body.
Choose the source Note, then a saved paragraph to insert a live block reference.
The active-note list exposes `can_read_content` from the existing full-access
and Source-lineage projection. Only eligible titles appear in this picker.
Selecting one fetches its current detail in the same Space. The picker uses
text from nonempty top-level blocks with unique persisted IDs and excludes
blocks containing references. The excerpt is transient. For all three shortcuts, arrow keys focus a result
and Enter activates the focused button. Enter in the editor starts a new
paragraph. Tapping a result selects it. Editing the query in the paragraph
picker searches Notes again. Escape preserves the typed text. A standalone
paragraph query is replaced by the reference. In a paragraph with other
content, only the query is removed and the reference follows the top-level block. Composition defers the picker until commit.

Put the caret in a saved top-level block and use **Copy block link** for a
live reference or **Copy block version link** for the saved revision. In the
destination Note, use **Embed note block** and paste that link. The optional
version field pins a link to a specific historical revision. The same
editor supports references in both Global and Project Notes. **Open source**
jumps to the live block or opens the exact historical block above the source
Note's editor. The historical view never restores a revision. Invalid pinned
links and out-of-range or non-integer version overrides show an error.

The atom stores its own stable `blockId`, the source Note ID and block ID,
and either a revision number or null for live reads. Notes and their revisions
keep pointers throughout save, undo, draft recovery and rollback. Preview
content stays in the viewer and never enters the host Note's text, search
projection, selection actions or revision history. Rich clipboard copy and cut
serialize a same-origin, Space-scoped block link with the live or pinned
pointer. Pasting into Notes in the same Space validates the link and gives the
new embed its own block ID. Pasting into a different Space drops the embed
and keeps ordinary selected text. Existing Notes without
block IDs gain them as they are saved. Historical revisions keep their
original IDs, if any. Fixed references reuse retained Note revisions and
remain available after the source block changes or is removed from the live
body, subject to the current source Note's access and lifecycle.

`GET /api/v1/knowledge/notes/:noteId/block-reference?block_id=…[&version=…]`
returns one block from the current body or the requested revision. It checks
current Note visibility, full access and Source lineage in one read snapshot
and audits every cross-owner response that delivers content through the
standard detail-read audit. Responses use `private, no-store`. The viewer
keeps the response ETag with the in-memory preview. A matching conditional
read returns an empty 304 only after resolving current authority and block
availability. That response delivers no content and adds no audit entry.
The Web personal Assistant's `notes.block_reference` calls the same reader
for the current or pinned block, attributes the result to its source Note,
and applies the Note's Source policy and source Space's egress settings
before model delivery. Refreshing its card rechecks current access.
Missing, deleted, archived and unauthorized content, ambiguous IDs and
blocks containing references share an unavailable state. Resolution is
same-Space and single-hop. Open previews revalidate on focus, visibility
changes and every 15 seconds while visible. They keep the current block
during visible background revalidation, replace it on a changed response,
and clear it on refusal, failure, a hidden tab or a change of scope.

#### Project notes surface

`/projects/:projectId/notes` mounts the same `NotesPage`, pinned and hoisted to
that Project's `system_role = 'project'` collection. There is no separate
notebook editor. The editor toolbar can copy a link to a saved top-level
block at the cursor. The link retains the current Notes route and uses
`#note-block-<blockId>` to locate the block after the existing authorized
note load. The editor highlights the located block with a ProseMirror
decoration. An absent block leaves the note open and shows a notice.
Typing `[[` or `@` in the shared Notes editor offers accessible notes from the
existing active-note search. Choosing a result inserts an ordinary rich-text
link and saves it with the body. A normal click on a same-Space Notes link
in the body or an embedded preview navigates within the current browser tab.
Project Notes applies its project destination rules and preserves block anchors.
The Backlinks panel loads paragraph references
through `GET /api/v1/knowledge/notes/:noteId/block-backlinks`. Project Notes
uses the pinned Project folder's visible subtree to choose the destination
for paragraph Backlinks, incoming and outgoing Note entity links, and Relations. A Note placed anywhere in that subtree
opens inside Project Notes with the saved fragment. Other readable Notes
open in global Knowledge Notes. A temporary folder focus only narrows the
tree and search, and can still open a related Note from elsewhere in the
pinned subtree. The destination performs its ordinary authorized read.
The bounded read
finds same-instance Notes links (including copied project block links) in current saved bodies,
checks note visibility, full access and Source
lineage in one read snapshot before applying the 100-result limit or returning titles and excerpts, and links back by stable block ID.
Wiki items, Reader source items, Inquiry threads, Tasks, Artifacts, active
Active Room conversations and open Project files offer **Copy link for Notes** and
**Citing notes**. Paste the copied link into a Note paragraph and save it.
The destination reads citations from the currently saved body and uses the
same stable block link as Note-to-Note backlinks. It opens the referencing
Note and highlights the paragraph. Links use the current Space's canonical
routes. External origins, historical Reader versions and foreign Spaces do
not match. Opening or refocusing the panel rereads current permissions.
The server gates both endpoints before returning a Note title or excerpt
and applies the 100-block cap after Note ACL and Source lineage checks.

`GET /api/v1/knowledge/block-backlinks/:kind/:id` serves Wiki and Inquiry
(`object`), Reader (`source-item`), Tasks (`task`), Artifacts (`artifact`),
and Room conversations (`conversation`). The Projects API owns file
authorization at `GET /api/v1/projects/:projectId/folders/:folderId/file/note-backlinks?path=…`.
It checks the active file through ordinary Folder reads and rechecks the
Folder's current Project ACL in the backlink snapshot. File citation links
accept either order for the `folder` and `path` query parameters. Graph and
backlinks share the copied Inquiry and Room link forms. Inquiry starts with
`?thread=<id>`. Room starts with `?room=<id>&conversation=<id>`. Both accept
trailing parameters and a fragment. IDs use their canonical URL encoding.
Reordered required parameters and alternate percent encodings do not match.

**Relations** in the shared Global and Project Notes editor opens the current saved
Note's read-only one-hop graph. The graph and its keyboard-accessible link list show
outgoing links and incoming backlinks. Select an object to open it, or a paragraph
to open its Note at the saved block anchor. Sources and Claims with structured
links open details inside the panel. The panel initially shows 12 relations and
can expand to the authorized projection's cap of 60. Closing the panel releases
the graph renderer.

`GET /api/v1/knowledge/notes/:noteId/relation-graph` returns a local
`GraphProjection` in a private, non-cacheable response. The root requires an
active Note with full read access and readable Source lineage. In one
repeatable-read snapshot the producer checks the same gates for linked Notes,
reuses the paragraph backlink query, and batches distinct endpoint IDs through
the full-content and Source gates before applying the edge cap. Research-bound
and release-gated Artifacts also pass their existing dependency checks. Saved links to Notes, Wiki, Inquiry, Reader source items,
Tasks, Artifacts and active Room conversations can appear as outgoing citations.
Project file references continue to use the file backlink surface, which
requires checking the file on its owning host. Embedded Note block pointers use
their dedicated reader and live or pinned version controls.
The Web personal Assistant's `notes.relation_graph` shares this projection.
Its delivery attributes each displayed node to the underlying Note or other
record, including block excerpts, and applies Source egress to those records
before the graph reaches the model.

**Save selection to Project Notes** is available on the current extracted
original in Project Reader. The jot operation atomically creates a private
Note in the Project collection with the selected text, a Reader link and pinned
Source lineage. The original artifact and live item access also gate reads
of the Note and inherited Note lineage, including search candidates and Agent
retrieval releases. Release locks include the pinned original artifact. The
receipt carries the Note identity.
The jot operation matches a contiguous selection in the rendered original,
including newlines from hard breaks, paragraph boundaries and table cells.
The existing manually authored `note_links` remain available in the same panel.
`NotebookChatPanel` lives beside the shared editor on the
Project surface.

Project membership is by placement in that collection subtree, while governance
ownership remains the note's single `space_objects.primary_project_id`.
The first placement into a Project binds an unowned note through the Project
writer gate. Cross-Project placement is the explicit scope-only share described
below; ordinary note and folder moves cannot cross a Project workspace boundary.

Project collection reads follow the Project ACL, including descendant folders,
so the global Notes tree does not reveal private Project names or structure.
The Notes tree loads all pages of active notes in its current scope.
Existing workspaces can be opened by Project viewers; creating the workspace or
mutating its folders and note placements requires Project writer authority.
Folder moves check the full ancestry for cycles; there is no 64-level cutoff.
Project ownership also follows the full ancestry to the nearest Project folder,
with visited-node tracking so corrupt historical cycles cannot loop forever.

#### Hoisting

Hoisting makes a chosen folder the temporary tree root:
its subtree is the whole surface, and — the part that matters — the **note query
is narrowed with it**, not only what is drawn.

- Entered and left from the folder menu (`Focus on this folder`) and from the
  bar the tree shows while hoisted.
- The hoisted subtree is computed client-side (`hoistedCollectionIds`) and sent
  as `collection_ids` on `GET /knowledge/notes`. `collection_id` (singular)
  still means "one folder's contents in the user's manual order";
  `collection_ids` means "restricted to this set of folders". A caller can
  pass `project_id`, `collection_ids` and `include_project_notes=true` to
  include both Project-owned and placed Notes in one paginated response. The
  ordinary Note and collection read predicates apply to every result. Existing
  callers that omit the flag still intersect the filters.
- Searching in the header searches the **whole surface** — the hoisted subtree,
  or the Space when not hoisted — rather than only the selected folder, and
  results carry the folder they live in.
- Open-note tabs are keyed by hoist root (`rainver:notes-tabs:<scope>:<root>`),
  so tabs opened inside one root do not follow the user into another.
- `system_role = 'project'` folders are marked in the tree as workspace roots,
  so it is visible where hoisting is meaningful.
- Hoist state is **session-scoped, per surface**
  (`rainver:notes-hoist:<scope>`, `sessionStorage`) — it is a working
  posture like the open tabs, not a durable preference, and it is deliberately
  not synced across devices.

## Purpose
**Knowledge** is the unified, human-browsable long-term content module. It is split
into subdomains by *lifecycle*, not just by view:

- **Notes** — *working knowledge*: evolving meeting/design/research/thinking notes,
  edited freely via direct CRUD (no proposal gate). Table `notes`.
- **Wiki** — *canonical knowledge*: stable concepts, definitions, structured pages,
  graph relations and evidence. Review-gated and versioned. Table `knowledge_items`.
- **Sources** — external references / evidence. Table `sources`.
- **Cards** — schema only (`cards`, `card_review_states`, `card_reviews`).
  No server module, no review API, and no FSRS runtime. Knowledge › Cards
  does not schedule reviews.

Notes and Wiki are **related but not the same**: Wiki is not merely a different view
of Notes. The working/canonical split is the reason they are separate models — folding
freely-editable notes into the proposal-governed `knowledge_items` table would break
its "everything here was reviewed" guarantee, so Notes get their own lightweight model.

Capture / Activity is *raw material* upstream of all of this and is not Knowledge.

Backend and API naming uses `knowledge`; space-specific product labels are
presentation concerns. Knowledge is distinct from Memory: Memory is agent
context; Knowledge is durable content for people to inspect, revise, relate, and reuse.

The API path is `/api/v1/knowledge`;
canonical table names are `space_objects`, `notes`, `note_collections`,
`note_collection_items`, `knowledge_items`, `sources`,
`knowledge_item_sources`, `claims`, `claim_sources`, and `object_relations`.
Wiki proposal types use `knowledge_*`, claim proposal types use `claim_*`,
object relation proposal types use `object_relation_*`, and
`claim_candidate_packet` is the review packet bridge from retrieval artifacts
into child claim/object-relation proposals
(notes are not proposal-gated).

## Layers

| Layer | Table | Write path | Role |
|---|---|---|---|
| **SpaceObject** | `space_objects` | owned by concrete object write path | shared space-scoped object root for common metadata |
| **Note** | `notes` | direct CRUD | working knowledge that evolves freely |
| **NoteCollection** | `note_collections` | direct CRUD | space-scoped folder tree for organizing notes |
| **KnowledgeItem** (Wiki) | `knowledge_items` | proposal → approval | canonical, versioned knowledge |
| **Source** | `sources` | direct CRUD | provenance / evidence |
| **KnowledgeItemSource** | `knowledge_item_sources` | direct CRUD | wiki item ↔ source evidence |
| **Claim** | `claims` | proposal → approval | global semantic atom attached to `space_objects` |
| **ClaimSource** | `claim_sources` | proposal → approval with claim writes | claim ↔ evidence/source-policy path |
| **ObjectRelation** | `object_relations` | proposal → approval | canonical FK-backed cross-object graph over `space_objects` |
| **Card** | `cards` | schema only; no runtime writer | declared review-card table |
| **CardReviewState** | `card_review_states` | schema only | declared per-user scheduling table |
| **CardReview** | `card_reviews` | schema only | declared review-history table |

Notes on the wiki layers: `source` is **not** a KnowledgeItem type — it is the `sources`
table. `answer` **is** a canonical KnowledgeItem type (a `question` item and its `answer`
item are linked with a generic `related_to` relation; there is no dedicated `answers`
relation type). `ObjectRelation` is the governed cross-object graph;
`KnowledgeItemSource` is item↔source evidence; the two must not be conflated.
`ProvenanceLink` records accepted lineage into memory/policy/knowledge targets.

Reads apply the reader's current access to everything a row names, for every
entry (browser routes and the personal Assistant share them): a claim's
evidence row shows only when its cited object (with a Note's Source lineage),
its typed reference (`run_event` by its Run's body, `source_ref_run_id`) and
every Source connection it carries are readable, and its quote, locator and
metadata only at full level (`claimEvidenceAccess.ts`); an item's
`source_refs` only for readable sources; an item's Source links
(`/items/:itemId/sources`) only when the item and the Source are readable, their
quote, locator and note only at full level on both, recording the detail read
except when the person's card shows it again; a relation's `evidence_summary` only
when its ends and source claim/object are readable in full, and a relation,
object link (`/entity-links`, `/object-relations`) or backlink with a Note end
only when that Note passes its Source lineage (`relationAccess.ts`). An item's
backlink read requires its `itemId`. The personal Assistant's model channel
additionally releases a row only when every Source connection it carries (a
cited Source object's metadata, a Note's lineage, a claim's evidence) lets the
person and the Run's Agent read it and consents to the Run's model destination.

Wiki pages read canonical backlinks through `object_relations`. Notes also expose
direct working-note links through `note_links`; those links are not canonical graph
authority and are not projected into retrieval edges.
Note link reads include current endpoint titles after the existing checks on both objects.

### Notes vs Collections

Collections/folders are organization *views*, not sole ownership, and a note may appear
in many. The `note_collections` tree is space-scoped and user-configurable; PARA is seeded
only as the initial folder template. A note still belongs to global Knowledge, never to a
separate per-project note system.

`note_collection_items` stores `space_id` and uses composite foreign keys to ensure
collections and notes belong to the same space. `note_collections.parent_id` is also
constrained by `(parent_id, space_id)` so folder trees cannot cross spaces.

#### Placements

`note_collection_items` is unique on `(collection_id, note_id, space_id)`, so
a note may sit in more than one folder. Reads and reorder address a placement.
Do not collapse those rows into one folder:

- `NoteSummary.placements` is `[{ collection_id, sort_order }, …]` in placement
  order. `notePlacementsJoin` projects only placements whose inherited Project
  is readable by the viewer. The same check applies to collection filters.
- The tree draws one row **per placement**, keyed `${collection_id}:${note_id}`.
  Selection, the context menu and reordering all address that row.
- `PATCH /knowledge/notes/tree/reorder` note updates carry
  `{ note_id, from_collection_id, collection_id, sort_order }`. `from_collection_id`
  is what identifies the row. Do not match on `note_id` alone: that moves every placement
  of a note to one folder, destroying the others.
- Adding a placement is a **separate action** from moving one:
  `POST /knowledge/notes/{id}/placements` (Alt-drop in the tree) versus the
  reorder above. `noteWriter.moveNoteToCollection` replaces every placement and
  backs creation and an explicit `collection_id` on a note update;
  `addNotePlacement` adds one.
- **Owning-entry invariant** (`notePlacementInvariant.ts`): a live note bound
  to Project A keeps at least one placement inside A's own folder subtree,
  from its first moment; a note outside every Project may start unfiled (a
  jot with no context) but never loses its last placement to a removal. A
  cross-Project share's entry in B does not count. Every writer that removes, moves or
  rewrites placements — `DELETE /knowledge/notes/{id}/placements/{collectionId}`,
  the tree reorder, `collection_id` / `primary_project_id` on a note update,
  folder delete, share revoke, and restoring a deleted note (a trashed note
  holds no folder back, so its folders may be gone; the restore names a
  `collection_id` or is refused) — locks the note's `space_objects` row first
  (ascending id order), then its placements, does its work and checks the
  final state in the same transaction. A violation is 422
  `code: note_owning_entry_required` with `note_id`, `owning_project_id`,
  `affected_note_count` and the two actions that actually help:
  `move_within_owning_project` (or `move_to_folder` for an unbound note) and
  `delete_note`. The client turns it into a dialog offering exactly those.
  Losing a note is a different decision from taking it out of a folder.
- A note created with `primary_project_id` and no `collection_id` is filed in
  that Project's notes folder (`ensureProjectNotesFolder`); one filed outside
  its Project is refused by the same invariant.
- `DELETE /notes/collections/{id}` moves the folder's subfolders up to its
  parent (so they stay in the same Project subtree) and drops its placements;
  it is refused with the same 422 when a note would be left without its entry.
- Adding and dragging answer alike when the folder already holds the note:
  409 `This note is already in that folder`. The reorder checks before its
  `UPDATE`, because the unique `(collection_id, note_id)` row it would land on
  is otherwise a 500; a batch that swaps two placements is not a collision.
- A folder cannot be moved under itself or under any of its descendants
  (422). Nothing in the database stops a cycle, and a folder in one has no
  path to the root, so every note below it disappears from the tree.

#### Cross-Project placement

A note's Project is single-valued (`primary_project_id`) and the content read
gate treats it as a hard AND, so placing a note in a second Project's folder is
meaningless unless that Project's members can read it. Both halves happen
together or neither does:

- `POST /knowledge/notes/{id}/placements` into another Project's subtree returns
  `409` with `code: note_cross_project_share_required` and the owning project
  id. The client turns that into a confirmation naming what it does, then
  re-issues with `share_with_project: true`, which creates the placement **and**
  a `space_object_project_shares` row.
- The tree reorder path refuses outright and has no confirmation — a drag must
  not be able to change who can read something.
- `GET /knowledge/notes/{id}/shares` lists the Projects a note reaches, and
  `DELETE /knowledge/notes/{id}/shares/{projectId}` withdraws one, taking the
  note's placements inside that Project with it and nothing else — the owning
  Project's entries stay, so A still finds the note and B no longer reads it.
  Reorganizing A's folders never touches B's entry. Both are surfaced on the
  note itself, behind a `Shared` status-bar chip that appears only once a note
  is actually shared. The list filters target Projects through the caller's
  Project read ACL, so access to the owning Note cannot reveal a private target
  Project's id, name, or sharing metadata.
- A share is read-only for the receiving Project. Note edits, rollback, delete,
  jot append, and link create/delete require writer authority in the Note's
  `primary_project_id`; the read-scope share never supplies that authority.

The access semantics — scope only, never a grant — are in
`architecture/SECURITY_AND_ACCESS_BOUNDARIES.md`.

#### Quick capture

`POST /knowledge/notes/jot` takes an **optional** `target_id`:

- **With one** — one note per object and Project scope, appending on repeat, and
  the `note_links` edge recorded in the same call. The server resolves the
  existing linked Note even when the client omits `note_id`; a transaction-level
  advisory lock serializes concurrent first captures for the same target.
- **Without one** — `project_id` is required and the text appends to that
  Project's `inbox` note, created on first use in the Project's notes folder.
  The inbox is resolved by `project_role = 'inbox'`, never by title, so renaming
  it does not silently start a second one; a transaction-level advisory lock
  on the Project serializes concurrent first captures, which otherwise each
  create an inbox and displace the other's role.

Neither always-append nor always-create is right on its own: one inbox would
bury ten papers' annotations together, and a note per thought turns the tree
into fragments.

This inbox is the jot's destination, not capture's. The shell's single capture
entry sends Project destinations to marginalia and raw material (see
[assistant-capture.md](assistant-capture.md)). The inbox note is still what a
contextless `POST /api/v1/knowledge/notes/jot` appends to.

The jot resolver is owner-dimensioned. `noteForJotTarget` passes `null` for the
owner, which matches only unbound, non-`private` notes: both kinds of note are
linked to the same object and the caller can read their own, so without the
split a jot from an evidence card would append team material into a note no
teammate can see. The `private` exclusion is the belt: a marginalia binding is
cleared when its note is archived or moved, and "unbound" alone would then read
as "team note". Marginalia passes its owner instead, and resolves on the binding
columns rather than the link — those columns are also its unique index, so
deleting the link (which the note editor offers) cannot leave the next capture
inserting a row the index rejects.

Reading-list cards offer capture only where the material already has an
`object_id`, and say why when it does not — material becomes a `space_objects`
row when it passes triage, so the absence is a state with a remedy rather
than a missing button.

## Owns

- Cross-object block backlinks (`GET /api/v1/knowledge/block-backlinks/:kind/:id`
  and the Web personal Assistant's `knowledge.block_backlinks`) use the same
  server read. It checks the target's current access and returns citing Note
  blocks only when the person can read those Notes and their lineage.
  The model release records both the citing Note and the requested target.
- `Note` model (working-knowledge layer; direct CRUD through `knowledge/noteWriter.ts` `withNoteWrites`)
- Derived-Note Source lineage: `knowledge/noteSourceLineage.ts` `inheritNoteSourceLineage` copies other Notes' lineage provenance (`source_item`/`source_snapshot`/`extracted_evidence`, and the Note, Artifact or Memory entries they were drawn from) onto a Note written from them, through the canonical `writeProvenanceLinks`, in the caller's write transaction (used by the plugin `notes.draft` save and Project Research write-backs). Each inherited entry pins the Source connections the text was derived under (`evidence_json.source_connection_ids`, unioned with the inputs' whole live lineage by `lineageConnectionIds`; an input whose lineage cannot be verified refuses the write), so `source.item.update` rebinding or clearing an item's connection does not drop the original Source's policy
- Note body reads answer to Source lineage: `getNoteRow` (detail, revisions, links, shares and the single-Note mutation gate) returns nothing to a viewer a lineage Source no longer admits (`sourceLineageReadable`: a Note's canonical lineage, `objectSourceLineage`, through every Note, Artifact, Memory entry or Source record it was derived from, each Note on that chain keeping its captured-text gate `noteCaptureReadableTargets`; an unverifiable lineage withholds); the Reader `research_notebook` resolver and annotation/comment/position gate, Project Research notebook reads and prompt context (`discoverNotebookChat`, rechecked at every provider attempt of a queued Run) apply the same rule (`sourceLineageReadableTargets` per Note); a notebook-chat write-back inherits its context Notes' lineage (`inheritNoteSourceLineage`; an in-place notebook-chat or Ask-AI edit re-pins the target Note's own lineage with `includeTarget`), notebook-chat and Ask-AI edits from directly selected excerpts add pinned `source_item` lineage (`recordNoteSourceItemLineage`; not written when it cannot be kept), and a monitoring comparison excludes any Note with Source lineage as its baseline, also when merging an already terminal result. Lists keep the otherwise visible summaries. Body matches and body hashes require readable Source lineage as well as full Note access; a body search and block backlinks check every Note with any provenance edge (a Note derived from a Note, Artifact or Memory entry included), not only those with a direct Source-record edge.
- `NoteCollection` / `NoteCollectionItem` models (space-scoped Notes folder tree)
- `KnowledgeItem` model (canonical wiki layer)
- `Source` model (independent provenance/evidence layer)
- `KnowledgeItemSource` model (item↔source evidence links)
- `ObjectRelation` model (proposal-gated canonical cross-object graph)
- `NoteLink` model (`note_links`, direct working-note UI links)
- Overview counts (`PgKnowledgeRepository.summary`, `GET /api/v1/knowledge/summary`)
- `/api/v1/knowledge` read and proposal API for wiki items; `/api/v1/knowledge/notes`
  + `/api/v1/knowledge/notes/{id}/links|backlinks` direct CRUD for notes;
  `/api/v1/notes/collections` direct CRUD for the Notes collection tree;
  `/api/v1/knowledge/sources` direct CRUD; `/api/v1/knowledge/items/{id}/sources`
  item-source link CRUD; `/api/v1/knowledge/claims/candidate-packets`;
  `/api/v1/knowledge/summary`
- Knowledge proposal apply handlers for wiki, claim/object-relation writes, and
  Claim Candidate Packets
- Object Schema Registry / object profile routes: owner/admin proposal routes
  for `object_profile_create`, `object_profile_update` (including draft
  activation), `object_profile_deprecate`, and `object_profile_archive`;
  member-visible registry reads; object-schema export/import; and deterministic
  object-schema suggestion scans. These routes and appliers write only registry
  rows/proposals/artifacts, never canonical Knowledge, Memory, Claim, Project,
  relation, or retrieval projection rows. The **storage** behind them belongs to
  the `ontology` module (B12I): the paths stay under `/api/v1/knowledge/` and
  `PgKnowledgeRepository` delegates to `PgOntologyRepository`. The client-visible
  URL stays under those paths.
- Note → Knowledge promotion (`POST /api/v1/knowledge/notes/{id}/promote`,
  `GET .../promoted`): a selected passage becomes a normal knowledge-item
  proposal, and the originating Note is recorded as a `provenance_links` row
  with `source_type='note'`. Nothing bypasses the proposal gate, and the Note
  keeps its content.
- `POST /api/v1/knowledge/notes/jot` (create-or-append a note plus its
  `note_link` in one call) and `GET /api/v1/knowledge/objects/{id}/note-links`
  (what notes cite this object; the note `backlinks` route is note-keyed on
  both sides and cannot answer it).
- Frontend Knowledge module (breadcrumb switcher, Notes workspace, Wiki/Sources/Cards/Domains, overview hub) under `apps/web/src/modules/knowledge/`
- Relation and evidence-link records backed by database rows, not only Markdown links

### Current Sources frontend

Backend source capability is ahead of the visible frontend: `knowledge` routes
support source CRUD and item-source link CRUD, but `apps/web/src/api/client.ts`
currently exposes `knowledgeSourcesApi.list` only and `SourcesPage` is a list view. Treat
this as current product scope, not as missing backend support.

The Sources list API matches `q` as a case-insensitive literal substring of
the source title or URI. The Claims list API uses the same matching for the
claim title and readable claim or subject text.

## Does Not Own
- Raw capture (activity module)
- Agent runtime output storage (runs/artifacts modules)
- Long-term agent context injection (memory module)
- Project taxonomy or Project Folder structure
- Spaced repetition scheduling
- Feynman or Reflection assessment dialogue flows

## Knowledge vs Memory

| Aspect | Memory | Knowledge |
|---|---|---|
| Primary audience | Agent context | Human browsing and review |
| Runtime use | Eligible only through governed Runtime Context acquisition | Must not automatically enter an accepted Delivery |
| Shape | Scoped context entry | Typed item with versioning and relations |
| Write path | Proposal -> approval -> active memory | Proposal -> approval -> active KnowledgeItem |
| Promotion | N/A | A Knowledge write does not create Memory. |

Knowledge items must not be auto-injected into runtime context. A Knowledge write does not create Memory.

## Retrieval Substrate

The shared retrieval engine (`server/src/modules/retrieval/`) is generic.
A domain registers an adapter. Do not fork the engine. Knowledge registers
`knowledge/retrievalAdapter.ts` for `KnowledgeItem`, `Note`, `Source`, and
`Claim`. Memory, Inquiry, Projects, and Sources register adapters for their
own object types. The Knowledge adapter owns the Knowledge-specific SQL and
the visibility revalidation gate. A viewer whose
effective `access_level` is `summary` receives stored summaries only — detail
bodies, list `content_preview` slices of the body, and retrieval text are
withheld. See
[CONTEXT_AND_RETRIEVAL_LAYER.md](../architecture/CONTEXT_AND_RETRIEVAL_LAYER.md)
for the engine/adapter boundary and the full retrieval + context-layer
architecture. The Object Schema Registry foundation is served under the
Knowledge paths but owned by the `ontology` module: `space_object_profiles`
registry rows are read in the current space, and owner/admin proposal routes
create, update/activate, deprecate, or archive object profiles through
registered proposal appliers. The registry stores
bounded declarative field schemas, extraction hints, retrieval hints, relation
hints, and UI labels/config under fixed retrieval `object_type` values. Object
schema export/import serializes registry definitions; import creates draft
object-profile proposals and never activates definitions directly. This registry is
object schema config only; it does not add retrieval object types or write
canonical Knowledge, Memory, Claim, Project, relation, or retrieval projection
rows. Follow-up retrieval/context-layer work is tracked in
[unimplemented-from-guides.md](../plans/unimplemented-from-guides.md#23-source--retrieval-leftovers).
Canonical lifecycle ownership:
KnowledgeItem writes are proposal-gated. Notes and Sources are direct CRUD,
and retrieval projection rows are derived indexes that can be rebuilt from the
canonical tables.

The projection indexes:

- `KnowledgeItem` title, slug, aliases, content/plain text, excerpt,
  item status, visibility, owner, Project Folder, accepted object relations, and
  item-source evidence links.
- `Note` title, plain text, excerpt, status, Project Folder/project associations where
  present, and working `note_links` rows.
- `Source` title, URI, raw text, summary, status, and item-source links.
- `Claim` title, subject text, claim text, status, visibility, owner, claim
  relations, claim-source evidence links, and object relation edges. Final
  viewer-facing claim snippets after revalidation come from `claim_text` only.

Extracted markdown links, wikilinks, source references, and alias matches are
retrieval evidence or suggested retrieval edges only. They must not create an
accepted `ObjectRelation` unless a user accepts the existing object relation
proposal flow.

Create-safety is advisory duplicate detection for review and proposal creation:
`exists`, `probable_duplicate`, or `unknown`. It explains why a create may match
an existing object, but it does not make retrieval projection authoritative and
does not silently block canonical writes.

Full-space retrieval reindex is a maintenance operation exposed at
`POST /api/v1/knowledge/retrieval/reindex`. It rebuilds derived projection rows
for the caller's space and requires space owner/admin authority. The rebuild
runs in one transaction, serialized per space: a failure part-way leaves the
previous index and its embeddings intact.

## Activity-First Input Boundary

Raw user input, session content, file imports, web captures, and run outputs enter Activity, Run, or Artifact first. A Knowledge write follows:

```
Activity / Run / Artifact
-> knowledge proposal
-> proposal acceptance
-> active KnowledgeItem / ObjectRelation
```

Agent-generated knowledge never becomes active without proposal approval.

## Knowledge Kinds

`KnowledgeItem.knowledge_kind` is restricted to these canonical Wiki kinds:

| Kind | Purpose |
|---|---|
| `concept` | A definition, idea, or named concept |
| `lesson` | Learned principle or takeaway |
| `procedure` | Repeatable steps or operating procedure |
| `decision` | Decision record or rationale |
| `question` | Open question |
| `answer` | An answer to a `question` item (linked via `related_to`) |
| `summary` | Digest of an Activity, Run, Artifact, or Source |

`source`, `idea`, `experience`, and `reflection` are **not** canonical Wiki item types.
`source` is the `sources` table (provenance/evidence). Ideas, experiences, and
reflections are working-note / activity concepts and belong in **Notes** or **Activity**,
not the proposal-governed `knowledge_items` table. (Daily-capture "experience"
candidates land as canonical `summary` KnowledgeItems.)

The default `knowledge_kind` for the create proposal is `concept`. Some kinds may later
gate on assessment flows (e.g. a Feynman/Reflection gate); do not block the
create path on them.

## Proposal Types

- `knowledge_create` creates an active KnowledgeItem.
- `knowledge_update` creates a new version, not an in-place overwrite. The
  applier locks the target item row (`FOR UPDATE`), so two accepted updates of
  one item cannot both read it active and leave two active heads; the second
  reads the first's supersession and is refused (422).
- `knowledge_archive` archives an item.
- `object_relation_create` creates a relation only within the same space.
- `object_relation_delete` removes or archives a relation.

These proposal types are supported by `ProposalApplyService`. They remain review-gated and are not direct-write API operations.

`knowledge_create` sets `owner_user_id` to the proposal creator. Ownership cannot be assigned to another user through the Knowledge API; sharing is managed through the content-access API.

Proposal creation is viewer-aware, and proposal apply performs defense-in-depth
authorization again. Malformed, internally seeded, or system-created
proposals cannot update, archive, relate, or archive relations involving another
user's private or selected-user Knowledge without canonical access. Agent/run
provenance is not treated as human ownership authority.

## Read Visibility

Knowledge reads are viewer-aware:

- `space_shared` is readable by any authenticated member of the current space.
- Project Folder-scoped content also requires its folder's Project to be live and
  readable (`projectFolderReadAccessSql`): inside a personal Space the folder imposes
  no further restriction; in a shared Space the reader must be the Project owner or an
  active Project member. There is no finer Project Folder-role narrowing.
- `private` has owner base access and never consults grants; private content
  cannot omit its owner.
- `selected_users` requires an active grant in `content_access_grants` for an
  ordinary non-owner reader.
- An active owner/admin may receive the Space's immutable read-only oversight
  level over otherwise-hidden rows. Oversight does not grant Knowledge mutation,
  relation-apply, publication, proposal-approval, or access-policy authority.
- `space_shared` grants may upgrade a named reader's summary disclosure to full;
  a `selected_users` grant's level is authoritative for that reader.

Private or selected-user rows require `owner_user_id`. Unauthorized reads
return 404 and must not reveal existence.

`GET /api/v1/knowledge/items` returns summary rows with `content_preview`; `GET /api/v1/knowledge/items/{id}` returns full content.

Relation reads first require the requested item to be visible to the viewer, then omit any relation where either endpoint is not visible to the viewer.

Item↔source link lists check both endpoints on every read, in either direction.
If either endpoint is no longer readable, the link is omitted. If either is
summary-only, the link's locator, quote and note are withheld; an earlier grant
or the other endpoint's full access cannot expose them.

Relation apply uses the same endpoint visibility authority: private endpoints
require their owner, selected-user endpoints require an active grant, and shared
endpoints remain collaborative within the current scope.

## Source Monitoring

Knowledge proposal apply relies on proposal approval and the `proposal.apply` policy gate (`PgProposalApplyService`). The Knowledge appliers run no source-monitoring evaluation (it exists only in `modules/memory/sourceMonitoring.ts`). There is no evaluator for external or untrusted Activity/Artifact-derived Knowledge.

Knowledge items promoted from a Note revision, Inquiry Thread revision or Experiment
interpretation carry that exact source in `knowledge_items.pinned_source_ref_json`.
The Project review extraction picker reads all pages of active Project notes.
The `knowledgePromotion` revalidation worker (`knowledgePromotion/revalidationService.ts`)
consumes `domain_change_outbox` events for later Note or Thread revisions (an
interpretation is immutable and never revalidated) and records
one idempotent `knowledge_revalidation_outcomes` row per item and event
(`no_impact`, `candidate_created`, or `already_superseded`). The Project review summary counts a
`no_impact` result as a "revalidation result that needed no review" only while the reader may see both its Knowledge
item in the Wiki (`knowledgeItemReadableSql`, the item list's own gate) and the Note or Thread its change event names
(`domain_change_outbox.source_id`, through that object's own read gate; a Note also through its Source lineage, as its
detail reads it — `sourceLineageReadableTargets` in one batch — so a reader its Sources do not admit counts none of its
results, while a Thread, whose detail has no lineage gate, keeps its content gate alone). The browser's shared read takes
the Project gate, that lineage judgement and the counts in one `withReadSnapshot` snapshot (the Assistant's read joins its
own transaction), so a Source revocation committed after the lineage was judged never lets a result added with it be
counted. A result is attributed to its source only when
the item's `pinned_source_ref_json` names that same Note or Thread; a provenance link is never the evidence. A material change
creates a pending revalidation Knowledge Candidate for review; the worker never edits
the Wiki item, which still changes only through an accepted proposal. An event
whose processing fails stays unprocessed with `attempt_count`/`last_error` and is
retried after a backoff that doubles per attempt (one minute, at most an hour);
there is no dead-letter state. Each batch queues never-failed events by when
they occurred and failed ones by when their backoff ended. While fresh events
wait, retries are guaranteed min(10, ⌊limit/2⌋) slots and take at most
min(10, ⌈limit/2⌉) (10 of the default 50); slots between go to whichever waited
longest, unused slots to the other kind. So at any limit, including 1,
persistent failures cannot hold the batch and new events cannot starve a
retry. The sweep returns the
failed count and the `knowledge_promotion_revalidation` scheduler task then fails,
which raises its deduplicated `scheduler_task_failed` alert.

## Policy Actions

- `knowledge.create`
- `knowledge.update`
- `knowledge.archive`
- `claim.create`
- `claim.update`
- `claim.archive`
- `object_relation.create`
- `object_relation.delete`

These actions are `WIRED_VIA_PROPOSAL`: durable mutation is protected by `proposal.apply` and `PgProposalApplyService`, not direct per-action policy call sites. Unknown or not-yet-implemented Knowledge actions must fail closed.

## Project And Project Folder Association

Project is not a Knowledge type. Project Folder is not a Knowledge type. They are contextual associations.

A KnowledgeItem's `space_objects` root may carry `primary_project_id` and/or `project_folder_id`, but the primary content model must not be a project tree taxonomy.

## Models

```text
SpaceObject:                           # identity-and-governance root for every ontology object
  id, space_id                    # not Knowledge-owned: `ontology` owns the root (B12I)
  object_type                     # knowledge_item|note|source|person|organization|
                                  #   claim|inquiry_thread|decision_case|experiment|
                                  #   research_workflow
  title, summary                  # title is a projection of the domain's own label
  visibility, access_level
  owner_user_id, primary_project_id, project_folder_id
  focus_area_id                   # classification only; never read by access checks
  created_by_user_id, created_by_agent_id, created_by_run_id
  created_at, updated_at, archived_at, deleted_at
                                  # NO status column — domain status lives on the
                                  #   extension tables (ADR 0012 / B12D/B12E).
                                  # Every insert goes through db/spaceObjectWriter.ts,
                                  #   which enforces the B12H rules (project scope,
                                  #   validated visibility/access level, title
                                  #   truncation, at least one of user/agent/run
                                  #   provenance, registered object type). A guard
                                  #   test fails if anything else writes the table.

Note:                                 # working-knowledge layer (direct CRUD)
  object_id, space_id             # object_id is PK/FK to SpaceObject.id
  content_json                    # ProseMirror/Tiptap JSON
  content_format                  # markdown|plain|prosemirror_json
  content_schema_version          # int, default 1
  plain_text                      # derived text; preview and retrieval read it
  status                          # active|archived|deleted (domain-owned)
  version, content_hash           # optimistic version + revision history
  created_from_activity_id        # optional capture provenance (FK activity_records)
  project_role, role_project_id   # system-reserved Project notebook role:
                                  #   understanding|questions|ideas|experiments|inbox,
                                  #   one per role per project (partial unique index).
                                  #   Membership is owned by
                                  #   modules/knowledge/noteProjectRoles.ts (B12F);
                                  #   the column carries only a format constraint.
                                  #   The role — never the title — is what binds the
                                  #   Project research baseline (the first four) and
                                  #   the Project quick-capture inbox (`inbox`).

NoteLink:                             # working note UI links (direct CRUD; not canonical graph)
  id, space_id
  from_object_id, to_object_id    # composite FKs to SpaceObject(id, space_id)
  from_object_type, to_object_type  # both endpoints must be readable space_objects,
                                  #   so the offered targets are the intersection of
                                  #   linkable and searchable: note, knowledge_item,
                                  #   source, claim, inquiry_thread. Derived from
                                  #   NOTE_LINK_TARGET_TYPE_VALUES and guarded by
                                  #   test/noteLinkTargetsGuard.test.ts, never
                                  #   hand-maintained in the editor.
  link_type                       # related_to|references|depends_on|part_of|
                                  #   source_for|derived_from|about|supports|...
  confidence
  status                          # active|archived
  metadata_json                   # includes canonical_graph=false
  created_by_user_id, created_at, updated_at

ObjectRelation:                       # governed FK-backed graph layer
  id, space_id
  from_object_id, to_object_id      # composite FKs to SpaceObject(id, space_id)
  link_type                         # one vocabulary (protocol/linkTypes.ts, 23 values),
                                    # with legal endpoints, per-link-type governance
                                    # (direct|proposal), and retrieval projection
                                    # declared in modules/ontology/linkTypes.ts.
                                    # The database keeps a format constraint only;
                                    # the registry owns membership (B12F).
                                    # memory_relations.relation_type and
                                    # knowledge_item_sources.relation_type are
                                    # separate vocabularies (B12A).
  confidence
  status                            # candidate|active|rejected|archived;
                                    # create packets accept candidate|active only
  source_claim_id, source_object_id, source_proposal_id
  retrieval_projected               # response-only; true when both endpoints are
                                    # indexed by Knowledge retrieval
  metadata_json
  created_by_user_id, created_by_agent_id
  created_at, updated_at

KnowledgeItem:
  object_id, space_id             # object_id is PK/FK to SpaceObject.id
  root_item_id, supersedes_item_id
  redirect_to_item_id             # self-FK; stored and returned; readers do not follow it
  knowledge_kind                  # canonical Wiki kinds above
  slug                            # readable-URL slug; indexed (space_id, slug), NOT unique
  aliases_json                    # alternate names; relation discovery and retrieval read them
  content
  content_json                    # ProseMirror/Tiptap JSON once a rich editor is wired
  content_format                  # markdown|plain|prosemirror_json
  content_schema_version          # int, default 1
  plain_text                      # derived projection for search/preview/LLM context
  verification_status, reflection_status
  status                          # draft|active|superseded|archived|deleted (domain-owned)
  version, deprecated_at
  tags_json, confidence
  created_from_proposal_id, approved_by_user_id
  pinned_source_ref_json          # immutable pointer to the exact source revision this
                                  #   version was promoted or revalidated from; null otherwise

Claim:
  object_id, space_id             # object_id is PK/FK to SpaceObject.id
  subject_object_id, subject_text
  claim_kind                      # fact|hypothesis|belief|preference|commitment|
                                  # question|interpretation|instruction|metric|
                                  # relationship|event
  claim_text, normalized_claim_hash
  holder_object_id, holder_type, holder_id
  confidence, confidence_method
  resolution_state                # unreviewed|confirmed|contradicted|stale|needs_source
  valid_from, valid_until, observed_at
  metadata_json
  created_from_proposal_id, approved_by_user_id
  lifecycle                       # enforced by proposal creation/apply:
                                  #   create active|disputed|rejected
                                  #   active -> disputed|superseded|archived
                                  #   disputed -> active|superseded|archived
                                  #   superseded|rejected -> archived
                                  #   archived terminal
  superseded_by_claim_id          # claim_update packet field; persisted into
                                  # metadata_json when supplied

ClaimSource:
  id, space_id, claim_id
  source_object_id                # optional FK to SpaceObject(id, space_id)
  source_ref_type, source_ref_id
  source_connection_id            # FK to SourceConnection(id, space_id);
                                  # required whenever source_ref_type/source_ref_id is used
  source_policy_snapshot_json
  locator, quote_excerpt
  evidence_role                   # supports|contradicts|mentions|derived_from|cites|summarizes
  source_trust, confidence, metadata_json
  created_by_user_id, created_at

Source:                               # independent provenance / evidence layer
  object_id, space_id             # object_id is PK/FK to SpaceObject.id
  source_type                     # activity_record|chat_capture|webpage|article|
                                  #   paper|pdf|file|email|manual_reference|external_note
  uri, content_ref, raw_text, summary, metadata_json
  source_activity_id              # optional FK back to the raw ActivityRecord

KnowledgeItemSource:                  # item <-> source evidence link
  id, space_id
  knowledge_item_id, source_id
  relation_type                   # derived_from|supported_by|cites|summarizes|mentions
  locator, quote, note, confidence
  created_by_user_id
  created_at
```

Relation creation must enforce same-space endpoints. `ObjectRelation` is the
proposal-gated semantic graph; `KnowledgeItemSource` is the item↔source evidence
layer; `note_links` is a direct working-note UI edge. The three must not be
conflated. Sources are evidence/raw material, so Source and KnowledgeItemSource use
direct CRUD (`/api/v1/knowledge/sources`, `/api/v1/knowledge/items/{id}/sources`)
rather than the proposal workflow that gates semantic KnowledgeItem and
ObjectRelation writes. A Source may point back to an
existing ActivityRecord via `source_activity_id` (or any other origin via
`content_ref` / `metadata_json`); ActivityRecord remains the raw capture layer and is
not replaced by Source.

> Frontend follow-up: Sources should surface as a Wiki sub-tab / evidence panel, not
> as ordinary wiki items.

## Invariants

- **Wiki** (canonical KnowledgeItem) durable writes go through proposals; agent-generated
  wiki knowledge never directly becomes active.
- **Notes** (working knowledge) are direct-CRUD and **not** proposal-gated; they are
  space-scoped and never auto-injected into Memory/Runtime Context. Notes are not wiki:
  they carry no verification/reflection status and do not share the proposal path.
  (They *do* version — every save goes through `noteRevisionService.writeNote`,
  which bumps an optimistic version and writes a full-content revision row.)
  The one route from a Note into canonical Knowledge is the promotion channel:
  a selected passage becomes an ordinary knowledge-item proposal, so the gate is
  unchanged and the Note is left intact.
- `getNoteRow` and `getSourceRow` apply the content read gate. They are the
  shared lookup behind every single-object read *and* every mutation, so a
  caller cannot update, delete, or roll back a note it cannot read — a rule
  applied only to the list route is not a rule. Source create and update read
  their row back through `getSourceRow` afterwards. Their writes are
  data-modifying CTEs, whose effects the same statement's SELECT cannot see,
  and reading back is also what gives the response the caller's access level.
- **Every note write goes through `knowledge/noteWriter.ts`.** `withNoteWrites`
  owns the transaction and hands out a scope; creating, writing, applying AI
  block ops, rolling back, and assigning a Project role are its methods, and
  nothing else in `src/` writes a `notes` row. Do not add a second create
  path, skip `summary` or file every note at `sort_order` 0, skip the
  retrieval reindex on an agent write, or write the Project role from a
  caller that does not know the rules. Same argument as the `space_objects`
  writer, one level up (B12H).
- **Binding a note to a Project is a write to that Project.** `primary_project_id`
  on create or update requires `assertProjectWriter`, enforced in the writer.
  Do not leave it unchecked. Assigning a role displaces the previous holder,
  so a Space member who is not a Project writer must not take over another
  Project's baseline note.
- Reindexing happens **after** the transaction commits when the writer owns it,
  and inside the transaction behind a savepoint when it joined someone else's.
  The projection is derived and rebuildable, so a failure is logged rather than
  raised — but swallowing a database error inside an open transaction poisons
  every later statement in it, which is what the savepoint prevents.
- `object_relations.from_object_id` / `to_object_id` are FK-backed
  `space_objects` endpoints in the same space, and an object cannot link to itself.
- **Cards tables exist in schema only.** `cards.source_id` is polymorphic (no FK).
  `card_review_states`
  scheduling columns are nullable. There is no cards module and no runtime
  visibility or FSRS writer.
- Durable Knowledge writes go through proposals.
- Agent-generated Knowledge never directly becomes active.
- Private Knowledge reads are owner-only; selected-user reads require grants.
- Knowledge does not automatically enter Memory or an accepted Runtime Context Delivery.
- There is no Knowledge-to-Memory promotion proposal type.
- Activity, Run, and Artifact are raw/source inputs, not active Knowledge.
- Project and Project Folder are associations, not Knowledge content categories.
- Updates are versioned; active content is not overwritten in place.
- Relation rows are database-backed and same-space only.
- Backend/domain/API naming uses `knowledge`; frontend-specific labels are presentation-only.
- No removed-route compatibility is provided.
- No historical data migration compatibility is required.

**Enforced by tests:**
- `server/test/leafDomainRepositoryBehavior.test.ts` — a knowledge create from this path stays a pending `knowledge_create` proposal.
- `server/test/leafDomainRepositoryBehavior.test.ts` — repository behavior around leaf-domain proposal boundaries.
- Payload validation is enforced at apply time by the `apply*Proposal` functions in `knowledge/proposalApplier.ts` (registered by `registerKnowledgeProposalAppliers`): `knowledge_kind`, `content_format`, `visibility`, `verification_status`, `reflection_status`, and `confidence` for items; `link_type`, `status`, and `confidence` for relations. `link_type` legality — vocabulary, endpoint types, and whether the write may be direct — is checked by `assertLinkTypeAllowed` against `modules/ontology/linkTypes.ts`, which every `object_relations` writer must call.

## Related Files
- `server/src/modules/knowledge/` - API, service, schemas, read models, and proposal appliers
- `server/src/db/schema/` - Drizzle schema declarations for canonical tables (incl. `notes`, `object_relations`, `cards`, `card_review_states`, `card_reviews`)
- `server/migrations/` - generated/applied SQL artifacts
- `server/test/` - live schema and API tests for Knowledge surfaces
- `server/src/modules/policy/` - Knowledge policy actions wired via proposal
- `server/src/gateway/routeRegistry.ts` - active backend module registry entry
- `apps/web/src/modules/knowledge/` - `KnowledgeModule` (index redirect + routes), `KnowledgeSectionHeader` (breadcrumb switcher), `utils.ts` (last-used section storage + canonical vocabularies), `KnowledgeOverviewPage` (`/knowledge/home`), `NotesPage` workspace + `NoteEditor`, `KnowledgePage`/`KnowledgeDetailPage` (Wiki), `SourcesPage`, `KnowledgeCardsPanel`; the `domains` routes mount `focusAreas/FocusAreasPage`
- `apps/web/src/core/navigation.tsx` - first-level "Knowledge" rail item only (Knowledge has **no** scene; sections switch via the in-header breadcrumb)
- `server/test/` - ingestion/review boundary and API contract tests

## Related Modules
- [../architecture/SOURCE_EVIDENCE_FOUNDATION.md](../architecture/SOURCE_EVIDENCE_FOUNDATION.md) - the two evidence stacks (source candidate vs curated wiki `Source`/`KnowledgeItemSource`) and their hard separation
- [memory.md](memory.md) - Memory is agent context, not the Knowledge browser
- [activity.md](activity.md) - raw input and source events
- [spaced-repetition.md](spaced-repetition.md) - Cards schema exists; no review product
- [proposals.md](proposals.md) - proposal review and apply boundary

## Reading and writing a note or a Knowledge object

One read and one write check, and both are the module's own.

- **Read:** the content predicate on `space_objects` plus the effective access
  level (`getNoteRow`, `getSourceRow`, `noteColumnsWithAccess`). `listNotes`,
  `listSources`, `listItems` and `listClaims` all carry it. A list must not answer
  something the detail page refuses.
- **Write:** `assertWritableSpaceObject` (`knowledgeWriteAccess.ts`). Anything
  but `space_shared` belongs to its owner; a Project-bound object also needs
  writer authority in that Project; a reader served the object at `summary` may
  not replace the body they are not shown. A refusal keeps the status that
  surface already answered: 404 where the caller was never shown the object
  (update, rollback, delete), 403 where it has just been returned to them
  (placement add and remove, share revoke, tree reorder, capture relocation) —
  hiding what they are looking at tells them nothing and loses the reason.
  Every note mutation goes through it — update, rollback, delete, placement add
  and remove, share revoke, tree reorder, the notebook-chat edit and the capture
  relocation. Knowledge *items* and *claims* keep their own owner-only rule
  (`canMutateKnowledge`), which is stricter, not looser.
- **Search:** the title is searchable at every access level. A body match
  requires `full` Note access and readable Source lineage. The lineage prefilter
  examines body candidates within the requested scope. Lineage, count, page
  membership, and body hashes use one read snapshot.
- **Purge:** `purgeDeletedNotes` deletes only notes its caller could have
  deleted themselves. Do not make the purge Space-wide. The candidate query, oldest
  deletion first, prefilters on the same rule — owner or `space_shared`, and
  Project write authority for a Project-bound note — because a batch of 500
  refusals is not "the next call takes the rest": the refused notes fill the
  next batch too and the caller's own never come up. In the same transaction it
  deletes `object_relations` with a purged note as an endpoint and clears
  `source_object_id` on edges that only cite one, since those foreign keys have
  no `ON DELETE` and one surviving edge would fail every later purge. The
  candidate check runs unlocked; the delete transaction then locks the writer
  authority of every Project the batch touches (id order, FOR SHARE, so a
  membership or role change waits or goes first), then the Note roots (id order,
  FOR UPDATE), and judges each Note again by the write rule and the retention
  window under those locks. It returns the Projects it deleted from
  (`project_ids`).


Reader's document-note entry is a consumer of canonical Notes creation and the
existing Notes editor, not a quote annotation or a second note writer. A separate
`reader_document_notes` row holds only the private owner/document/Note identifiers
because source items/snapshots/reports are not valid generic `note_links` root
endpoints. Notes still resolve through the access-owned Personal Space creation
context, begin private with no copied article body/title, and use NoteWriter for
root, initial revision, blocks, Inbox and indexing. Renaming preserves the typed
association. Reader enforces both current document and Note access before giving
its link; it opens the Note's actual Space. Deleting a document cannot delete the
Note, while purging the Note root removes its navigational binding by foreign key.


### Core Note-to-Question action

`note.raise_as_question` is a strict user-only core command. The existing
Project `POST /inquiry/threads/from-note` URL is a thin adapter; NoteEditor's
existing selection action calls the typed generic command with an explicit
request key and reloads the currently authorized Thread. Current active Project
writer and source Note read access are checked and pinned before composing the
canonical Thread/revision/outbox/work-event and Thread-to-Note reference writers.
The Note remains unchanged. Question/hypothesis fields, parent, link kind and
independent producer uniqueness remain supported. Receipt replay rechecks
both current Project authority and Note/Thread reach. No Wiki approval, Agent
permission or plain `note_links` policy is changed. Human Note linking is allowed under its own policy and object access checks.


### Core human history/trash controls

Human restore and soft-delete enter knowledge.note.rollback/delete through
keyed core adapters and the canonical Note repository/writer. note.edit is
wired/audited for these existing human controls only; it grants no Agent,
Wiki/Memory promotion, plain Note-link or purge capability. Human Note linking is allowed under its own policy and object access checks. Source Note creation/editing/placement interfaces remain separate.

Project writer authority is pinned before a Note root lock; canonical current
read/write authority is rechecked afterwards. No folder/placement mutation is
introduced. Version conflict stays409. Revisions/outbox, root/extension,
mandatory B11 read audit, policy and original receipt commit atomically; the
derived index keeps its existing savepoint-based failure recovery. Core stores
only id/Space/version, never a body snapshot. Browser restore/trash reads the
current authorized Note in its actual Space after the command; original-key
replay cannot repeat a restore or delete a Note someone subsequently restored.

### P5-5 adopted Note history/trash family (basis9d6613eb)

The previously unreviewed rollback/delete draft is now a Codex-owned review
scope: two user-only commands, one canonical repository/NoteWriteScope, retained
REST adapters, generic core and typed browser receipt-to-current-GET consumer.
Receipts contain only id/Space/version; content is reread with current authority
in the receipt Space. Optional expect_version normalizes to null before key
fingerprinting, so omitted/null replay the same result. Unknown writer errors
are not a business-error whitelist or a cached terminal request.

History releases whole bodies and now uses the same registered space_object
B11 audit as Note detail, after full-content read authorization and before
returning revisions. Audit storage failure withholds history. Root owner reads
retain the existing no-log exemption. Restore uses the canonical version writer,
revision/outbox transaction and private derived-index savepoint. Trash retains
the existing metadata/status lifecycle: it creates no synthetic content revision
or revision-created outbox event. Neither command has a required external Job.

This scope does not migrate create/edit/placement/promotion/collection/jot or
change Note links; see the link/jot core commands below.
Memory/Wiki promotion still requires its canonical proposal/provenance path.

### Ordinary Note objects, collections and placement (basis4cf62800)

Ten core commands now replace the retained create/edit/collection/
placement/tree handlers: knowledge.note.create/update, knowledge.collection.
create/update/delete/ensure_project, knowledge.note.placement.add/remove,
knowledge.note.share.revoke and knowledge.note.tree.reorder. They dispatch to
existing PgKnowledgeRepository/NoteWriteScope/placement/reorder writers, not a
second implementation. Link/jot/promotion/purge and stateful GET initialization
are not registered by this family. Existing read APIs remain canonical current
readers, including Project filtering of collection metadata and B11 Note bodies.

New root drafts use the access-owned private Personal/Project-shared context.
An explicit existing collection is instead a child context in the authenticated
request Space: its current authorized Project is inherited, explicit mismatch
conflicts, and no global id-to-Space lookup or arbitrary actor callback exists.
Manual Runs with the matching tool grants can create and edit working Notes,
create and rename folders, and reorder Note entries in their current Project.
Normal Project and Note write checks still apply. Agent edits exclude shared
Notes with cross-Project reach, and cannot change sharing, ownership, role or
status. Agent creation stays in the Run's Project while the person's creation
route still uses its existing placement authority. The original
Source creation guard is regression-tested after this purpose-bound addition.

Admission discovers only addressed ancestors/children, affected placements and
role holders (including a new Project's occupied role). It takes any existing
append-order gate before domain rows, then sorted Project authority, folder rows,
Note roots and existing share/placement writers. The same closure is rechecked
after waits; growth or reparenting conflicts rather than taking late Project/
Note locks. All content writers, including legal internal Agent ops, now lock
root before extension to avoid inversion with core placement admission. Old
version conflicts and internal ops conflict-append behavior are retained.

Note receipts are body-free id/Space/version plus an empty Project-reference
list; typed clients reread the current authorized body in the receipt Space.
Collection receipts contain identity, deletion state and only necessary authority
references; metadata is reread through the existing filtered collection list.
Explicitly sharing a cross-Project placement still requires human confirmation;
revocation is controlled by the owning Project and does not require continued
writer rights in the destination. An existing Project collection may still be
ensured by a viewer without granting creation rights. Existing archived-Project
Note metadata/history controls remain allowed; active-Project requirements of
new folders/drafts are preserved with a concrete typed archived refusal.

Only explicit owning validation errors/known collection primary-key collision
are business-classified; arbitrary helper HTTP422/409 is not an allowlist.
Owning-entry and sharing refusals retain safe decision codes/actions. A hidden
Note blocking folder deletion gives hidden404 without metadata. Because a
folder blocker is not an input target, its visible structured refusal is not
cached under a key after the blocker's read authority could change.

Editor autosave still serializes saves and does not automatically retry writes.
An unresolved save keeps its input fingerprint/key for explicit Retry; a changed
snapshot/version uses a new key. A saved receipt followed by failed GET can be
retried without a second mutation. Canonical root/extension/revision/placement/
outbox, required B11 read audit, policy and request remain one core transaction;
projection failures stay behind the existing private savepoint. There is no
external IO/required external Job or new schema in these ordinary commands.

### Ordinary Note review repair: current reorder blockers and original authority

Notes-kind reorder admission now rechecks each explicitly addressed Note's
canonical write authority before and after row waits, including receipt replay.
It does not require every Note beneath a reordered folder to be writable.
Owning-entry blockers from reorder and collection deletion share the existing
current-read shield: unreadable candidates give hidden404 without identity,
title or count. Visible refusals retain their fixed actionable message and
original dialog metadata, but use noncacheable OperationError so the entire
transaction rolls back; there is no sensitive failed receipt to replay after
privatization. Mandatory failed-policy recovery remains the existing core path.

Project locks follow original writer authority, not all discovered references.
`repository.deleteNoteCollection`/`updateNoteCollection` require the folder's own
Project writer; a shared Note's other owning Project is not an extra requirement.
`notesTreeReorder.reorderNoteItems` still requires writable addressed Notes and
source/destination Project writers through `assertNoteCollectionProjectWriter`
and `bindNoteToPlacementProject`. Its collection variant checks Project writer
only for reparenting, not same-parent ordering. Admission preserves that existing
ordering permission; it adds no content read or reparent permission. Role-holder
and blocker roots remain in the bounded locked/rechecked closure without turning
all discovered objects into new write-authorization requirements.

### P5-5 passage promotion and evidence Source objects (basis1d156dfd)

`note.promote_to_knowledge` and `knowledge.source.create/update/archive` are
human-only core commands with four retained REST adapters. Typed Note promotion
uses the same command, then rereads the current Proposal in the receipt Space.
The existing selection toolbar still says promotion was proposed for review.
HTTP202 with a succeeded command receipt means the pending Proposal was created,
not that Knowledge exists. Policy is `proposal.create` for this submission;
`knowledge.create` remains the accepted canonical applier's policy. No operation
approval mapping or second approval of proposal creation is introduced. Proposal
id/Space receipts contain no passage/title/body; old keys retain old evidence,
even when the original draft is superseded. New intentions use new keys.

Promotion retains the existing repository/proposeCreate/insertProposalRow writer,
profile compiler, user attribution, selected passage and Note-version provenance.
It does not copy approval, move Note content, or directly create Knowledge/Memory.
Current full Note read excludes oversight; sorted current/target Project read
locks precede the Note root, and scope drift after waits conflicts. Actual
proposal decision/applier permissions are unchanged. Only the profile compiler's
concrete validation exception is business-classified; unknown helper422 remains
internal and uncached.

Evidence Source means the `sources` extension of `space_objects`, not managed
`source_connections`/Channels/activation. Its existing create/update/archive
writer, statuses, creator, metadata/body fields and safe projection savepoint
remain singular. Root creation uses access-owned private Personal/Project-shared
placement; update/archive use actual current Project writer and object write
access. Optional creation null/default fields normalize under one fingerprint;
update omission still retains a field and explicit null clears it. Separate keys
remain separate creation intentions, not a new domain dedup rule. Current Source
detail reads now require the existing B11 detail-read audit before releasing body.
There is no worker/external IO/required Job in these four DB-only commands.

Not migrated here: curated Knowledge-item Source-link add/remove, modern
KnowledgeCandidate promotion entry, managed activation/consent/egress/material
submission controls, Note link/jot or sensitive purge. Existing candidate and
accepted applier workflows remain regression consumers, not newly migrated URLs.

### P5-5 curated evidence and modern Candidate review (basis1d16069e)

Nine human-only core commands replace the retained evidence add/remove, Candidate
from-note/from-thread/from-interpretation, decision/reopen and review-packet
open/close handlers. They reuse PgKnowledgeRepository and
KnowledgePromotionCandidateService, including original profile/state checks,
pinned revisions, private-source ownership, packet membership, canonical Proposal
insertion and accepted applier. Existing Agent atomic Thread-to-Proposal service
calls and their attribution/audience/idempotency stay unchanged; these new public
commands expose no Agent tool or grant and enable no approval mapping.

Curated evidence still points only to `sources` via knowledge_item_sources; a Note
carrier is refused and no FK is widened (B12A). Knowledge owner, not a Space admin
or merely a Project writer, controls mutations. Add requires current full personal read of both endpoints, excluding oversight;
full Source grantees need not own/write the Source. Unlink only requires current
Knowledge-owner authority and the exact link binding: an unreadable or deleted
Source cannot prevent removal of a stale citation. It returns no Source identity
or quote. Add still checks Source/root deletion and current grants on replay.
The existing unique citation constraint remains domain uniqueness across distinct
request keys. Unlink receipts identify only the old link/item/Space: replay does
not remove a new relation with a different id. Quote/locator/note lists preserve
summary redaction, omit deleted endpoints and require B11 audits of both full
endpoints before releasing content.

Candidate mutations require the original active Project writer role. Creation/promotion discovery freezes required source/target roots and private
Candidate ownership before waits. Dismiss/defer/reopen depend on the Candidate
and Project, not on a source that may have been removed or made private. Sorted
Project fences precede sorted root locks and Candidate/domain writes; the target
Project's existing aggregate FOR UPDATE fence is taken before any FOR SHARE
admission lock can be upgraded. Closure growth conflicts without late locks.
Known Candidate states and the actual archived-Project owner exception are typed;
unknown helper HTTP422/409 is not a business allowlist.

Only id/Space/Project/item identity is cached. Candidate decisions reread current
Candidate content; packet consumers reread a purpose-bound packet GET that checks
the original opened-by owner and current Project/Candidate read gates. A full-read
source grantee may still create a private Candidate owned by its source owner:
the body-free creation receipt proves the caller's insertion, not a new right to
read/decide that private Candidate. Current source access controls creation replay.

Promote submits the original pending knowledge_create/update Proposal, not an
accepted item or a second approval. A real full-chain test found/fixed shared
Candidate submission by a different Project writer: a new Knowledge payload's
owner must follow the submitting human, matching the canonical proposal creator
constraint; it must not copy a different source author's owner id. Candidate/source
ownership and pinned provenance remain unchanged. Private-source cases keep their
existing owner gate. Updates keep their existing target-owner applier checks.
The canonical approver is still determined by ProposalApplyService's effective
Space/project-owner-level role, not by assuming every submitter or Project writer
may accept. A member submitter cannot accept; an authorized owner can accept after
that submitter loses writer rights. No new per-Project approver rule is invented.

Candidate extraction enqueue/worker execution, managed Source activation/consent/
egress/material attempts, Note links and jot are not migrated by these commands.
There is no external IO, required external Job or new schema in this DB-only family.

Scoped review repair: supersession references retain canonical create()'s exact
contentReadSql rule (readable summary/oversight included), not a full-body gate.
Their roots use FOR SHARE; no extra Project-writer/read requirement is inferred
from a reference-only target. Actual new sources still use full/no-oversight and
existing root/aggregate order. Cleanup does not read source bodies or grant new
Candidate visibility. Both initial cleanup and replay recheck Candidate ACL and
Project writer; promotion remains refused for missing/private sources.
Packet.open normalizes its existing service clamp1..20 before fingerprinting;
omission still defaults10. Current Candidate/packet GET paths encode both Project
and resource ids. Packet rereads remain bounded to the original reader semantics;
no query optimization or knowledge_update ownership change is added here.

### P5-5 Candidate extraction intent, dispatch and publication (basis5c407024)

`knowledge.candidate.extract` is a human-only core command; the retained Project
extraction POST and typed Review API use it with an explicit event key. Its202
receipt contains only run_id/Space/status=queued. It never means Candidates or
Knowledge already exist and contains no source text/ref or credentials. The
existing queued toast and Candidate review destination are unchanged.

The original KnowledgeExtractionService writes the same immutable source snapshot,
Agent/Profile selections, queued Run and required agent_run Job in the command
transaction with request/policy audit. Cross-owner registered source reads require
B11 audit in that transaction. Project aggregate and current Agent/source ACLs are
checked before domain work; bounded source scope is rechecked after waits. Private
or selected-user input forces a private Run rather than inheriting a shared Agent's
visibility. Current full personal source/Agent access excludes oversight; ordinary
Run/profile/Host routing and accounting remain canonical. No external IO occurs
in this transaction. Known converted-Interpretation/runtime validation errors are
typed, not a generic HTTP409/422 whitelist.

The existing orchestration dispatch checkpoints call a purpose-bound extraction
guard before starting, preparing runtime context and invoking the adapter. It is
a no-op for other Run kinds and rechecks live user/Project/Agent/source authority;
a narrowed source cannot newly dispatch through a previously wider Run audience.
These are admission checks, not a claim that an already-started external effect
can be undone. Run execution/errors/output/cost history are never overwritten by
publication refusal.

Terminal publication still uses the existing knowledge_candidate_extraction_reconcile
Job/handler. It takes the canonical Run event writer try-gate before sorted Project/
role/grant/Agent/source/Run rows, uses NOWAIT and existing JobDeferredError for busy
rows, and never waits for a domain row while retaining the event gate. The original
Candidate batch and a required action_completed Run event (action_name=
knowledge.candidate.extraction.publish, created_count/disposition) commit together.
The event writer is reused; no new table, enum, retry engine or second writer exists.
For a succeeded extraction Run only, a zero/denied publication gets a durable
server receipt (actor_id NULL) too, preventing later duplicate
Job delivery from silently republishing after permission restoration. Positive
legacy batches are recognized without repeating them. Receipt failure rolls the
batch back; Worker ACK loss replays the committed receipt. Current access is checked
before a new publication; reach can narrow to the current source owner, never widen
past the queued snapshot. This publication is reviewable Candidates only, not an
accepted Knowledge/Memory write.

Managed Source activation remains a separate owner family: Agent Channel activation
creates a paused Channel plus proposal; human Recipe activation can apply within
its existing envelope or produce a human approval proposal outside it. Those paths,
consent/egress and material invalid-attempt semantics are unchanged by extraction.
No production approval mapping, Agent tool/grant or public proposal.decide is enabled.

Extraction authority also preserves the distinction between destination write and
source read: a source Project viewer with an explicit full source grant is eligible;
source Project writer is not added as a requirement, and a grant cannot bypass the
canonical Project read reach. Queue admission pins relevant membership/grant rows
and source Project context before authoritative full-read recheck. Publication's
bounded lock discovery includes the current source Project, Agent and actual
instructing human (with legacy owner fallback); binding growth defers rather than
adding locks late. Pre-IO guards use the real optional AgentRunRecord shape and do
not open a database for unrelated Run kinds. Existing Run event actor ids are not
human-user ids: human attribution is stored in receipt metadata, never a forged FK.

The Project total-package extraction review fix selects the actual source table
(`experiment_interpretations` for that source kind; `space_objects` for Note and
Thread), locks it FOR SHARE NOWAIT and rechecks its Project. It does not infer an
interpretation scope from a missing root row. Shared PG tests exercise a held
interpretation row and actual JobWorker deferral/recovery, plus terminal agent_run
redelivery with a previously missing publication nudge and no new model steps.

### Human Note links and atomic jot through core

`POST /knowledge/notes/:noteId/links`, `DELETE /knowledge/notes/:noteId/links/:linkId`
and `POST /knowledge/notes/jot` are formal adapters for the human-only core
commands `knowledge.note.link.create`, `knowledge.note.link.delete` and
`knowledge.note.jot` (`knowledge/noteLinkOperations.ts`, policy
`note.link.create`). They call the existing `createNoteLink`/`deleteNoteLink`/
`jotNoteForObject` writers inside the operation transaction; there is no second
writer. Admission pins the Note's Project writer before the Note root lock
(the Note-control order) and rechecks. An incoming link is written on the
caller-supplied source object, so both writable endpoints are controlled in one
order (`authorizeNoteLinkControl`): each endpoint's Project writer authority (id
order), then both roots (id order, FOR UPDATE), then both write checks again; an
outgoing link's target stays a read check. A jot naming a Note and a different
Project conflicts, and a jot target must be readable before anything is
written. Receipts carry only `{id,space_id[,note_id]}`; the browser rereads the
Note or its links through the authorized readers. Replay rechecks current Note
write reach. Cached refusals are the marked `NoteLinkRefusal` (append conflict,
unreadable inbox, invalid link type) and the active-link uniqueness constraint.
The retired `noteLinkPolicy.ts` gate is gone.

Trash purge: the retained `POST notes/deleted/purge` URL is the human-only core
command `knowledge.note.trash.purge` (`knowledge/noteTrashPurgeOperation.ts`,
policy `note.edit`, as for moving a Note to trash). `purgeDeletedNotes` is
one batch past the retention window, each Note judged by the write rule again
under the batch's Project writer locks and Note row locks (above). The explicit
key makes a retry replay its `{deleted,retention_days,project_ids}` receipt
instead of deleting the next batch; `project_ids` is the batch's authorization
scope, and the receipt is released only while the caller still writes every one
of those Projects. The UI confirmation remains the person's. No new permission
or scope.


### Canonical mutation serialization (P5 continuation)

The canonical Knowledge update/archive appliers lock the `space_objects` root
before the `knowledge_items` extension and reread the active head under that lock.
Claim update/archive similarly lock their roots before reading mutable status;
a superseding Claim and its target are locked together in sorted id order.
Object-profile update/deprecate/archive lock the profile row before reading its
status or preserved fields. An update ordered behind archive is refused rather
than restoring an old active state. These are existing canonical applier changes,
not a production operation approval mapping or a new Agent permission.
`knowledgeGroup.test.ts` exercises the Claim and profile archive/update races
against real PostgreSQL; it also retains the concurrent Knowledge-version test.
Project/source authority and the remaining legacy commands are not qualified
by these serialization tests alone.

## Knowledge proposal, object-kind and retrieval maintenance core commands (P5 continuation)

Eight human-only core commands replace the retained item/Claim/relation proposal
entries: `knowledge.item.propose_create/update/archive`,
`knowledge.claim.propose_create/update/archive`,
`knowledge.relation.propose_create/archive` (`proposalOperations.ts`, authority in
`proposalAuthority.ts`). Submission keeps access-owned Personal/Project placement
for the two creates and pins every referenced object, folder, Source closure and
Project under locks before the canonical writer inserts the proposal. When a
person approves, the registered appliers replay the proposer's **current**
authority over the same references before any canonical write; a proposal with no
human principal keeps the base applier's existing rules. Writer input and
transition refusals (`proposalRefusal.ts`) return 422 with their text; hidden
targets stay 404.

Space object-kind governance — `knowledge.object_kind.propose_create/update/
deprecate/archive` and `knowledge.object_schema.propose_import`
(`objectSchemaOperations.ts`) — is a Space owner/admin submission whose person
and role rows stay share-locked through COMMIT. Each creates high-risk pending
proposals only; applying them stays with the object-profile appliers.

`knowledge.retrieval.feedback` and `knowledge.retrieval.reindex` share
`retrieval/feedbackReindexOperations.ts` with their Memory equivalents: feedback
is the person's private signal on a result they can currently read; reindex is
owner/admin, and the projection rebuild and embedding backfill Job intent commit
together.

Still retained REST (not core yet): search, retrieval brief/explain,
create-safety, maintenance scan, eval reports/diagnostics/calibration, Claim
candidate packets and contradiction scan, relation discovery scan and object
schema suggestion scan. See Plan 5 for the open contract decisions.


### Asynchronous Knowledge retrieval requests (P5 continuation)

The retained search, Context Brief, explain and create-safety POSTs are
`knowledge.retrieval.search.request`, `knowledge.retrieval.brief.request`,
`knowledge.retrieval.explain.request`, and `knowledge.create_safety.request`.
They admit one `content_retrieval_request` Job in the core transaction and cache
only `{id,space_id,job_id,status}`. Existing retrieval/provider/Artifact services
run in its single-attempt worker, outside the admission transaction. Explain
requires current Space owner/admin at admission, execution and result read.

`GET /knowledge/retrieval/requests/:jobId` is requester-only. It pins the canonical
object roots and subtype statuses/content, Project and folder scopes/shares,
grants, provenance links, Claim source rows and their source metadata, and the
Source consent/subscription closure. Rediscovery refuses changed lineage.
Canonical adapters and source policy run again under those locks, and successful
reads keep B11 auditing. Any summary/denied contributor withholds the complete old
result; no old synthesis, provenance or diagnostic field is released separately.
The web submits once and polls this reader. Generic Jobs suppress these results.
Brief/explain Artifact creation and create-safety advisory semantics remain;
a persisted Brief/Explain Artifact settles after provider I/O under the current
Job claim and the same contributing-ref release closure (Explain: current
maintenance role), and every Artifact exit withholds it whole once a contributor
is withdrawn ([ARTIFACTS](../architecture/ARTIFACTS.md#retrieval-derived-briefs-and-explain-reports)).
The closure (`retrieval/releaseClosure.ts`) pins Project audiences, then
roots and Source lineage, then `knowledge_items`/`notes`/`claims`/`sources`
(and Thread/publication) extension rows, then provenance — root before
extension, the order every Note, Knowledge, Claim and Source writer takes.

Context Ops report results (`retrieval/contextReports.ts`) are released on
each poll under that same closure: report authority, `full` on every
reference, then the adapter read and the Source policy gate
(`sourcePolicyAllowsRead`: consent, archive, owner) over each Knowledge/Memory
reference's canonical lineage, without requiring a projection row. Any refusal
withholds the whole result, including findings, titles and counts.
The eight Knowledge scan/report entries are migrated by the following report continuation.


### Report request continuation

The eight retained scan/report POST URLs are formal keyed operation adapters.
`contextReportOperations.ts` declares their strict inputs and identity/status
receipts; `knowledge/reportWork.ts` owns the unchanged report/packet semantics.
The existing one-attempt content request Job runs DB work and canonical report/
Proposal writes transactionally. It carries no provider execution for unsupported
LLM flags (422 at admission). `/knowledge/retrieval/requests/:jobId` checks current
Context Ops scan/review authority, the nested report/input references and their
canonical provenance/Source closure before releasing any report field. Refusal
withholds the full old result. Generic Jobs suppress it. Typed web clients submit
once and poll in the receipt Space; no presentation change is part of this slice.
Eval submission remains owner/admin-only; private/space_ops settings and packet
review/apply gates remain canonical. Reader migration remains unfinished.
