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
(`/knowledge/domains`) mounts the Focus Area list and detail. See
[Layers](#layers) for Source and evidence-link writes and
[Current Sources frontend](#current-sources-frontend) for list and detail reads. There is
no automatic generation, assessment, or card-generation path.

### Frontend information architecture
- **Knowledge** is first-level; **Notes** are working knowledge; **Wiki** is powered by
  `KnowledgeItem`; **Sources**, **Cards** and **Domains** are Knowledge sub-areas.
- Without a Space prefix, the overview, Wiki, Sources and Domains cover every Space
  the person belongs to. The overview adds up each Space's own summary; Wiki search
  asks each Space and merges by score. Proposing knowledge, a context brief and a new
  domain first ask for the Space.
- Cross-section navigation is the breadcrumb switcher in `KnowledgeSectionHeader`
  (last-used section persisted via `rememberKnowledgeSection`, excluding `home` and
  `domains`).
- **Notes** is the person-scoped workbench inside Knowledge. `/my-notes`
  redirects to it. The shell Space switcher and the list's source filter are one
  choice: `/knowledge/notes` lists every Space and `/spaces/:spaceId/knowledge/notes`
  that Space, and each result shows its source. Only *Reading notes* of the
  Personal Space lists the documents of every Space, because the notes about them
  are [there](../architecture/READER.md#reading-notes). A note opened from all Spaces
  keeps that list beside it, and changing scope keeps mounted drafts. The left
  pane keeps its selected directory when the open document changes. On a phone,
  Browse reopens the left pane and selecting a note returns to the editor.
- All Notes lists readable active Notes, last edited first. Favorites follow the signed-in account. Existing browser-local stars
  are imported through the same read gates, and a later import respects explicit
  unstars. Search covers titles and permitted text and filters by source Space,
  Project, directory, or a hashtag in readable note text. If the organizer
  fails, a target disappears, or a tag is invalid, the pane clears the results
  and offers Retry. Choose an available target or correct the tag to resume
  filing and creation. It never substitutes an unfiltered query.
- The ordinary folder tree of the person's owned Personal Space keeps its
  existing hierarchy and order. Project directories are grouped under their
  readable Projects. Each person can collapse, pin, hide, or add shortcuts to
  these Projects. The Projects shelf itself is skipped while ordinary children
  remain visible. The original Inbox opens its source placements.
- **Manage source folders** selects a Space for this dialog only. Use the
  folder menu to open it on a personal folder, move or reorder siblings,
  hide a folder, or confirm deletion. Select a hidden folder to show it again.
  An ordinary folder may move under the visible Projects shelf. A hidden
  ancestor, missing ancestor, cycle or Project-owned subtree rules it out.
  Team folders remain in their own Space. Changes to them affect that team.
  The dialog can browse a team folder or create a private Note in that Space.
  **File original in source** adds a real placement only within the Note's own
  Space. A Project can become the owner on first filing. A different Project
  requires a separate explicit sharing confirmation after the server refusal.
- A personal folder can contain references to Notes from several Spaces.
  Drag a Note into a personal folder or use its row menu. The menu also reorders
  or removes that folder entry. Existing personal placements are read in their
  native order and can be overridden for that person. These actions never
  invoke a canonical placement, share, copy, or transfer operation.
  In an unfiltered personal folder, Move up and Move down follow the full
  readable order across page boundaries. A change restarts paging from the
  first page so cursors never reuse positions from the previous order.
- **New private note** uses the existing creation operation with explicit private
  visibility in the person's owned Personal Space. Creating while a personal
  folder is selected adds a reference after the private Note is created. Project
  Notes continues to create in the Project. Archive and Trash show the originals in their source
  status and use the original permissions. Restore keeps the original Space,
  Project and placements, with an original-Project folder picker if that
  placement was removed. This repair adds the entry and retains all surviving
  placements. Moving an original to Trash uses an explicit dialog.
- The workbench opens the existing editor at the source URL. Browser-session
  tabs keep source and Note IDs and are deduplicated as the person opens notes.
  Restored inactive tabs use authorized list titles for tab labels and
  Compile notes without mounting an editor. After first activation the editor
  keeps its draft, text selection and scroll position across switches. Each save
  carries the tab's immutable source Space. Visited background tabs check
  metadata together by source Space, up to 30 notes per request. Each batch
  refreshes independently. The active editor and Project Notes check access
  separately. Activation revalidates the original, and loss of access
  clears the editor. The Project-only view retains its own collection and editor scope.
- The collection tree belongs to Notes. PARA (Inbox / Projects / Areas /
  Resources / Archive) is the default initialization template for a Space.
  Project Notes keeps its tree and tabs mounted when the open Note changes.
  The center list paginates folder contents and search results. Summary
  reads omit the rich-text JSON and plain-text body. On narrow screens,
  choosing a search result closes the results pane. Changing folders,
  search terms or scope starts on page one.
- Opening a saved Note uses `GET /api/v1/knowledge/notes/:noteId` in its
  source Space. The editor shows a skeleton on first load. Without a local
  draft, an eligible cached Note can appear while the editor revalidates it.
  An access refusal triggers an access check. The editor protects the draft
  while access is uncertain and offers a retry if verification fails.
  Other foreground read errors clear the Note and show **Unable to load
  this note.** with an error toast. Reopen the Note to retry.
- When the editor is available, select **History** to inspect revisions. In the
  Notes workbench it is in the note's **…** menu and in the side panel; in
  Project Notes it is in the bottom status bar. Each opening, and each save while
  it is open, requests up to 20 revisions, newest first. The panel shows
  **Loading…** on the first read and **No history yet.** for a successful
  empty result. If the read fails, an error toast appears and the panel keeps
  its last result, or continues to show **Loading…** if no list has loaded.
  Close and reopen **History** to retry.
- Each history row shows the version, source and timestamp. A row with
  `created_by_run_id` also shows a **run** link. Opening it only navigates to
  Run Detail in the current Space (`/spaces/:spaceId/runs/:runId`) and loads
  the linked Run for inspection.
  Select **Changes** to expand a read-only preview in place. Added and replacement
  text comes from the recorded operations. Deleted text and the text before
  a replacement come from the adjacent older revision in the loaded list.
  If that older revision is unavailable on the oldest loaded row, removed
  text is omitted and a deletion-only preview can be blank. A restore shows
  which version's content was restored. Other revisions without recorded
  operations show the manual-edit message, which mentions opening the version
  below. Select **Hide** to collapse the preview.
  Use the panel's close button or press Escape to return to the open Note. In
  Project Notes, selecting **History** again or clicking outside also closes it.
- **Restore** appears on each loaded revision other than the displayed current
  version. Read-only access, a save or a restore disables the buttons.
  With an unsaved edit, a browser confirmation asks whether to discard it.
  Cancel keeps the draft and stops the restore. Confirm discards the draft and
  cancels its pending autosave before restoring. With no unsaved edit, restore
  starts immediately. The editor's title and body are locked during restoration.
  The editor sends its currently displayed saved version as the expected
  version. If the server already has a newer version, it rejects the restore
  with a version conflict.
- Restore makes the selected title and body the Note's new current version.
  Earlier versions remain in history. On success the editor shows the restored
  title and body, requests a fresh History list, and shows
  **Restored version X as version Y**. If restore fails, the editor
  checks access on a refusal. On other failures, including a version
  conflict, it shows an error toast and tries to reload the saved Note
  and its History. A discarded draft stays discarded.

**Project Notes list and tree**

- The Project Notes list shows a skeleton while the list or folders load.
  Its empty states distinguish a missing Space, no note folders, an empty
  folder, and a search with no matches. A failure of the current list request
  clears its rows and total, and shows an inline error in place of the empty
  state and normal pagination. **Try again** reruns only the current list
  request with the same folder or search scope and page. **Previous page** is
  also available after a failure beyond page one.
  If the folder request fails on entry, Notes shows the error in a toast.
  Once loading settles, the desktop sidebar shows **No folders.** and the
  list shows **No note folders** when no search is active.
  The tree reads its note entries separately. If the first read fails, loaded
  folders can appear without notes beneath them. A failed ordinary refresh
  keeps the existing tree entries. These tree reads have no separate error
  message. Project Notes offer no dedicated read-only retry for
  the folder request or the tree's note entries.
- In Project Notes, right-click an active note row in the desktop
  notes tree. **Archive N notes** appears only when the target row is part of
  a multi-selection and applies to those selected rows. Otherwise **Archive**
  applies to the target row alone. The action starts immediately. The center
  list, search results and editor offer no Archive control.
- The menu counts selected tree rows, including multiple placements of the
  same note. Notes sends one archive request per distinct note ID. It removes
  each successfully archived note from the current list and tree and closes
  its tab if open, even if other requests fail. It shows **Note archived** for
  one success or **N notes archived** for multiple successes, without an
  **Undo** action. If any requests fail, a single error toast shows the first
  failed request's error. Once all requests settle, Notes requests a refresh
  of both the tree and the current list.
- Archiving preserves the note's folder placements. The tree and active
  lists omit archived notes. Use **Archive** in the personal workbench
  to find and restore an archived original under its source permissions.
- In Project Notes, start deletion from the note row's context
  menu or press the Delete key on its focused row in the desktop notes tree.
  Both actions apply to the selected rows if the target row is part of a
  multi-selection, and to the target row alone otherwise. The center folder
  list and search results have no delete control.
- Before deleting, Notes reads links to and from other notes. If it finds
  any, Notes asks for confirmation and deletes only after you select
  **Delete anyway**. If the link read fails, Notes shows an error toast
  and stops the deletion.
- **Remove from this folder**, when offered in the tree, removes only the
  current folder placement on success. If the server refuses to remove the
  last entry in the owning Project or the last folder placement for a note
  without a Project under the [owning-entry invariant](#placements), choosing
  **Delete note** in the dialog starts the same deletion flow.
- After deduplicating by note ID, Notes removes the notes whose delete
  requests succeeded from the list and tree and closes their tabs. If the
  active tab closes, Notes uses its pre-deletion position to look up a tab in
  the remaining tab order. It tries the same position first, then the position
  immediately before it, and returns to the list if neither position has a tab.
  The toast says **Note deleted** for one success or
  **N notes deleted** for multiple successes. Its **Undo** applies only to
  those notes while the toast is visible.
- Notes reloads the current list after the deletion requests settle. If any
  deletion request fails, Notes also reloads the tree and shows only the first
  deletion error, alongside the success toast if any deletions succeeded. The
  linked-note confirmation dialog closes when all deletions succeed and stays
  open if any fail.
- When all Undo requests succeed, Notes refreshes the tree and current list
  and shows **Note restored** or **N notes restored**. Closed tabs stay closed.
  If any Undo request fails, Notes shows an error toast. That Undo attempt
  does not trigger a tree or list refresh. A later successful refresh reflects
  the server's state at that time.

**Shared editor and draft recovery**

- Global and Project Notes use the available edit pane width. The title,
  sticky toolbar, ordinary editable paragraphs and embedded blocks share the
  same left and right gutters. Tools wrap within the column on phones.
  Reading mode retains its centered document column and 72ch prose measure.
  A read-only Domain appears as secondary text.
- If an ordinary save attempt fails, the editor shows an error toast and
  **Save failed** with **Retry** in its bottom status bar. The failure
  indicator stays visible until the save state changes. Your edited title
  and body remain in the editor as an editable draft. Select **Retry** or
  press **Cmd/Ctrl+S** to try again. Continuing to edit schedules another
  autosave.
- The shared editor keeps an unsaved title and rich-text body in session
  storage for the current account, Space, and note. On reopen or refresh, an
  in-memory or readable stored draft bypasses the note detail cache and is
  shown only after a fresh note read succeeds in the current scope. If that
  read fails, the detail pane shows the foreground error described above and
  skips draft recovery and pending-save reconciliation. The failed read itself
  leaves the draft intact for another attempt, subject to the session cleanup
  below. If there is no in-memory draft and the stored checkpoint is missing,
  invalid, or unreadable, the editor shows the saved note on a successful read.
  Browsers that restore a tab's session storage may also restore its draft.
  The existing authenticated-state cleanup clears drafts on sign-out, a
  session-expiring 401, cross-tab sign-out, or account switch. A pending save
  stays as a draft in its original Space when switching Spaces before it is sent.
- A recovered draft shows **Draft recovered** and **Save draft**. Opening it
  alone does not schedule an autosave. A draft already marked conflicted, or
  one without a pending save whose base version differs from the version just
  read, shows **This note changed on the server. Your draft is still here.**
- The editor retains the submitted snapshot and its idempotency key until it
  can reconcile the action receipt with the current note. This lets a reload
  or retry recognize its own committed revision after a lost response or
  failed read-back. A definitive 422 rejection drops the pending request and
  keeps the editable draft on its original base version. The editor explains
  that the draft is unsaved, including after reload. Editing the draft uses a
  fresh request key. An unsupported schema still enters conflict review.
  Edits made during an acknowledged save can advance only to the
  version from that receipt. A later server revision still requires conflict
  review when there is a newer local edit. When reopening a note overlaps a
  save, either read may finish last. A response older than the latest known
  revision triggers one fresh read under the same editor permissions. If it
  is still stale, the editor leaves the draft intact.
  On reopen or refresh, if a non-conflicted draft has a pending save and the
  fresh version differs from the draft's base version, the editor attempts to
  reconcile the save if it is not already running. Without a receipt version,
  it retries the same submitted snapshot with the same key. If reconciliation
  fails after the initial note read succeeds, the editor still opens with
  the remaining draft.
- Saves use the draft's original note version. When the editor detects a
  version conflict, it shows the conflict notice above the draft body and hides
  the save indicator in the bottom status bar. The draft title and body remain
  editable and autosave pauses. **Copy draft text** copies the draft title and
  plain-text body to the clipboard.
- **View latest version** loads a read-only preview of the server version
  number, title and plain-text body above the editable draft. If the read
  fails, the panel shows **Could not load the latest version. Try again.**
  Select **View latest version** again to retry. After the preview loads, edit
  the draft to incorporate the changes you want, then select **Save merged
  draft** to save against the displayed version. The preview and **Save
  merged draft** disappear as soon as you select it. If the save returns
  another version conflict (HTTP 409) and a follow-up read confirms a newer
  server version, the conflict notice returns and the edited draft stays in
  place. Select **View latest version** again before retrying the merge. If
  the follow-up read fails after the 409, the editor shows the usual save
  error and **Save failed** with **Retry** in the bottom status bar.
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
- The Wiki uses ranked retrieval for a submitted non-empty search when status
  is `active` and neither kind nor visibility is selected. Ranked results have
  no pagination controls. Other Wiki list and search requests use the item
  reader’s `limit` and `offset` with 80 items per page. Selecting all statuses
  sends `status=all`. The item reader defaults to active items when `status`
  is omitted. The list returns to page one when kind, status, visibility, or
  the submitted search text changes, or when the filters are reset.
- Wiki detail and Knowledge Sources lists reset with their user/Space/object
  scope and discard earlier responses. A not-found response from an item
  command or its relation read clears the previously shown item and relations;
  a Sources request failure is presented separately from an empty list.
- The Project `NotesPage` and shared `NoteEditor` are **route-agnostic**. The Project page takes a
  `NotesSurfaceScope` (`basePath`, `tabsScopeKey`, `renderHeader`) and the editor
  takes `noteId`, the optional route fragment, a related-link path resolver
  and `onNoteResolved` as props — no `useParams`, no `useOutletContext`. There is exactly one note editor implementation; a second
  note surface mounts this one rather than growing its own.
The Project tree lists active titles and visible placements via `GET /api/v1/knowledge/notes?view=tree`. Its 1,000-entry pages advance by the last note ID and carry no body or excerpt. `collection_ids` scopes the tree to a subtree and `note_id` refreshes one entry after a capture. The center pane retains its separately ordered, searchable pages.

Local recovery checkpoints the document synchronously on the first edit. Further edits keep a bounded journal of changed top-level blocks and title changes in the same tab's session storage. The next checkpoint includes the outstanding save and preserves conflict recovery.

#### Workbench layout

From 1100px of its own width the page is three columns: scopes (all notes,
favorites, to-dos, tags, reading notes, personal folders, Projects), the list
of the chosen scope, and the open Note. Narrower it is two, with scopes and list
sharing the first. On a phone it is one level at a time with a way back.
The scopes and list can be folded away; the browser remembers that
(`rainver:notes-folded`).

A button over the scopes chooses between two layouts, remembered in the browser
(`rainver:notes-layout`); a phone has only one:

- **List** (the default) is the three columns above.
- **Tree** puts the Notes in the scopes column, by title, under each open folder
  (`NoteTreeNotes.tsx`), and leaves the list out. A folder reads its Notes when it
  is opened, 20 first. A Project's go by title, a personal folder's in the
  person's own order; the open Note has its row also past the ones shown. A save
  of one Note's text reads only the folders holding it again. The list comes back beside the tree for a search and for
  what is no folder (all notes, favorites, Inbox, archive, trash).

What the list shows:

- The list shows the first words of each Note, its place and time, and can be
  ordered by title. Titles compare as Chinese pinyin with numbers by value;
  that order goes by offset only.
- Lists read on by themselves as their end comes near (`NotesMore.tsx`,
  `useNotePages.ts`): the list, to-dos, reading notes, table and board. There
  are no pages to turn. A refresh reads all that is loaded again in one request
  (`offset`, `limit`), so the list keeps its place. A failed read says so and
  waits for **Retry**.
- A folder or Project is shown one level at a time: its home, then the Notes
  placed directly in it. The folders in it are in the scopes column. Where that
  is not beside the list, one line stands for them and opens on a click; a phone
  lists the first five, with the number of Notes each holds at any depth. A Project's own Notes in none of its folders
  count as directly in it. **Include notes in subfolders** in the **…** menu
  lists the whole subtree, each Note with its folder. The folders above stand
  over the list as a path. **Note views** (board, table, calendar) apply to the
  chosen scope, with the same members as its list.
- In the navigation the arrow before a name opens and closes a folder that has
  folders of its own; the name enters it. Only the path to the chosen folder is
  open until the person opens another (`rainver:notes-tree:<user>`). On a phone
  the navigation holds the top level only and every folder is entered.
- Ctrl/⌘ or middle click opens a folder or Note in another browser tab, and
  right click or a long press opens its menu.
- **New** creates in the chosen scope: a personal folder, a Project or a
  Project folder. A Note created here in a Project belongs to that Project and
  is visible to its creator only until they share it. The access control is in
  the Note's bar.
- One bar above the Note holds its place, save state, favorite, side panel and
  **…** menu. The side panel has the outline, links and history. The formatting
  bar is hidden by default; `/` inserts, and a selection shows its own tools.
- The tab strip appears once two Notes are open. With none open the page shows
  the Notes last edited.
- Trust in this device and syncing are in the page's menu.

A folder may have one **home**: an ordinary Note filed in it and bound through
`note_collections.home_note_id` (`noteFolderHomes.ts`). The binding counts while
the Note is active and still filed in that folder. The home is left out of the
folder's list and counts, and found by search, tags and favorites. Entering a
folder on a wide screen opens its home, in one tab that the next folder's home
takes over. **Write something about this folder…** creates the Note at that
moment. In a Project it is visible to the Project's members, and the page asks
first. Elsewhere it is visible to its creator only. Another person's private
home is not disclosed; a second one is refused with `folder_home_exists`.
The folder and its home share one name and follow each other's renames. A
Project's own folder keeps the Project's name. Deleting a folder keeps its home
as an ordinary Note.

**New note under this one** turns a Note into a folder: the folder takes its
title and the Note, unchanged in id, body and links, becomes the home. The
message offers undo, which removes the folder, and the new Note if nothing was
written in it or set on it. There is no Note inside a Note in the data. In a shared Space
the page asks first when the Note is not visible to others, because folder
names are. Agents cannot create, bind or dissolve homes.

**Focus on this folder** narrows the navigation, the search, tags, to-dos and
new Notes to one folder or Project and what is below it. It lasts for the
browser tab (`rainver:notes-focus:<user>`). A Note opened from outside it by a
link is shown with a notice. The graph is not narrowed.

`GET /api/v1/me/notes` with `folder`, `personal_folder` or `project` lists the
direct level and with `subfolders=true` the subtree, and saved views follow the
same rule. `GET /api/v1/me/notes/folder-counts` takes one of the three and counts
each child folder. `GET /api/v1/me/note-tags` and `note-todos` take one as their
scope and always read the subtree. Trusted devices apply the same rules to
their own copy (`offline/localNotesView.ts`), without writing a home.

**Reuse / Dependency Check.** The workbench uses `/me/notes`, the canonical
Note list, folder and source authorization predicates, existing Note operations,
the person operation executor, and the shared editor, tabs, menus and dialogs.
The new persistence is an account-owned index of identifiers and display order
or flags. The account index holds no Note content, title or grant. Existing
collections continue to own directory names. A third-party drag-and-drop
dependency would duplicate the native drag path and the existing menu provides
the same filing action on touch and keyboard.

#### Personal references and graph

In the Notes workbench, type `[[` or `@` to search active Notes, or `((` to
choose a saved block after finding its Note. Results include the source Space.
The **Live** button switches to a pinned version before insertion. Note pins
use the version in search results and block pins use the version read with the
blocks. Hover or focus a reference to read its preview. Inline previews open
below or above the line so adjacent references stay reachable. Follow it to open the
source tab. A live block scrolls to its saved ID. A pinned block opens the
historical block above the editor. A pinned Note opens the saved revision as
text above the current document. The Note title remains current.

The inline Tiptap atom `notePointer` stores only `spaceId`, `noteId`, nullable
`sourceBlockId` and nullable `version`. The server strips extra payload and
derives searchable text from authored content for documents with references.
The viewer renders unavailable pointers without a title. A Project editor
does not expand personal pointers. Old link text remains authored text.
Rich copy and cut serialize a canonical absolute source URL in a
`data-note-pointer` span without a title or excerpt. Paste validates the
exact same-origin URL, Space, Note, version and optional block before
inserting the atom. The source Space travels with the pointer.

**Notes graph** in the page menu opens the global view. **Relations** in a workbench
tab opens a local view with one to three hops in either direction. Filter by
Space, owning Project, source folder or personal placement. Filters apply
before traversal, so a filtered-out root yields an empty local graph. Select
a node or its list link to open the original. The personal graph reuses
GraphProjection and the existing G6 GraphView. It combines active explicit
Note links, scoped or legacy Note and Project URLs, old block references and
personal pointers. Directed edges collapse by Note pair. Body backlinks
identify citing blocks, falling back to the Note for old blocks without IDs.
Outgoing destinations distinguish block and version. Explicit links retain
their own editable rows. Diagram limits are 500 nodes and 1,500 edges and
do not truncate the editor's citation lists.

`GET /api/v1/me/notes/graph` takes optional `root`, `depth`, `source`, `project`,
`folder` and `personal_folder`. The diagram response contains `graph`, `incoming` and
`outgoing`. Global diagrams use active Notes. Local diagrams and the editor
include authorized archived Notes and exclude trash. The editor sends
`citations=only&root=…` to read just incoming and outgoing body references.
The GIN expression index in migration 0025 selects incoming candidates from
pointer IDs and URL tokens, including a fallback for percent-encoded links.
The personal graph and every block backlink read (Note, Wiki item, Inquiry
thread, Task, Artifact, conversation, Source item, Project file by its folder)
take their candidates from it through `noteCitationCandidates`; the index and
that query share one expression, `NOTE_CITATION_TOKENS_SQL`. The query runs with
sequential scans off (`withScanSettings`), because the planner takes the cost of
opening every Note body for nothing and would skip the index for up to thousands
of Notes. An ID the index cannot hold leaves every Note to be checked.
Reading what the Notes of a graph cite opens only bodies that hold a reference: the
partial index `ix_notes_with_references` (migration 0042) names those, and their bodies
are then read by ID. Index and query share the function `rainver_note_has_references`
(`NOTE_HAS_REFERENCES_SQL`), whose stated cost keeps the planner on the index.
The expression splits the complete attribute input
on separators and on whole runs of 37 or more ID characters. This bounds
each GIN key to the 36-character ID limit without shortening the stored
link or missing later references. Consecutive percent signs need only one
`encoded_url` marker.
The reader checks both ends in a single snapshot and parses the actual
pointers; a block backlink read still asks each candidate for access, Source
lineage and the exact link. It never treats an index match as proof. Explicit links keep
their own endpoints. A failed read suppresses totals and offers Retry.
Only the open graph dialog requests a diagram. `GET /api/v1/me/notes/preview` takes `host`, `hostSpace`, `spaceId`,
`noteId` and optional `sourceBlockId` and `version`. It returns title, Space
name and plain text in the viewer only. Failure to resolve either end gives
the same unavailable response. Both routes are session-only and no-store.

Restored tabs and background editors use `lookup=all_states` with `starred`
IDs on the personal list. Archive and Trash retain the readable handle.
The workbench requests `editor=true` for ordinary full reads. Project Notes
requests `editor=project` under the Space's existing detail policy. Both add
`plain_text=fallback`, so `Note.plain_text` is absent from an editor read whose
document holds the body: open it through `normalizeNoteDocument`, and take a
stored version's words from the editor handle's `getPlainText(document)`, as the
save-conflict preview does.
After a save whose own receipt says `stored_as_submitted: true`, the editor
reads the Note with `body=omit` and keeps the body it sent. That read is still
the access check. Any doubt reads the whole Note: no such flag, another version
or format, no edit access, a conflict, or a draft recovered with a receipt from
before the tab closed.
After a 403/404 both editors hide the document,
stop queued saves and check the source-specific all-state list. An incomplete
check, network failure or HTTP error preserves the draft and offers Retry.
Duplicate, unexpected or wrong-Space rows invalidate the entire background
batch. A tab that closed or became active ignores the old batch response.
Only a successful lookup confirming loss of full read clears the account's
draft and journal. An empty personal lookup cannot establish loss of Project
read access. Project Notes rechecks the scoped detail before dismissing the
note. A new navigation to an unavailable tab rechecks the
original. Loss of edit permission displays the server document read-only
even at the same version and identifies the retained draft.
Visible access checks run every 30 seconds and on visibility return.
Previews, citations and open diagrams refresh on focus and every 15 seconds.
Preview validators are scoped to the viewer, target owner, request and response.
An unchanged preview returns 304 after authorization without another read log.

**Reuse / Dependency Check.** This uses the existing Tiptap clipboard parser,
Note URL and protocol schemas, PostgreSQL GIN, the personal list and lineage
gates, and the block reader's conditional HTTP pattern. An external graph
index would require synchronizing authorization and revisions outside the
read snapshot. No dependency or additional content writer is needed.

#### Input and reading

In Global and Project Notes the title wraps. A blank or whitespace-only title
keeps the saved title. After a successful save the editor restores that title
and explains the fallback in the active tab, unless a newer edit is pending.
The property card below the title shows type, fields, tags and Focus Area.
History shows revisions, and the link panels show link counts. The scroll pane keeps
up to 50 positions in memory while the editor stays mounted. Returning from
a link or switching back to a tab restores the scroll position and, where
possible, the caret within the same block. Explicit block destinations take
precedence. Reloading the application clears these positions.

Switching documents in Project Notes starts a fresh editor history, including
when the two notes start with identical content. Undo and redo cannot bring
another note's text into the current document. The workbench keeps a separate
editor per visited tab. Saving a note or toggling **Read** on the same note
keeps its history.

Use the gutter beside an outline item to fold its children or focus that branch.
**Show outline** returns to the full document. These views use editor decorations
and leave the saved document intact. A list or task item has its own address
inside its containing block. Its gutter moves or removes the item with its
children and copies the item link. **Display mode** is a Note setting. **Follow
default** uses the Note type's setting, with **Document** as a fallback. **Outline** puts a marker in the
gutter for top-level blocks and uses native list markers for list items.
Content that can fold, including tables, has a gutter action. Standalone
formulas, bookmarks and attachments have no fold action. Changing the display mode
does not create a content revision. **Format** exposes text tools. Insertion and reference menus
follow the caret and can open above it when space below is limited.

A quote from a document, a block of another Note and a saved query are handled
as a whole, since their words are not the Note's. A click selects and frames one,
for Delete or cut and paste. The gutter handle beside it drags it to another place;
its menu, the way with a finger, moves it by one block or removes it from the Note.
The original stays as it is, and undo brings the block back. A person who may
only read gets the block's link. `BranchTools` (`components/editor/NoteBranches.tsx`)
starts ProseMirror's own dragging, which draws the drop line and moves the block.
It reads positions only when the person acts: a node view can render while the
editor's document is already ahead of the page.

In the open note, type `/`, `／`, or `、` in an empty top-level paragraph
to open the insertion menu, then type to filter block and template choices.
The single-column menu groups basic blocks, lists and to-dos, media,
and other content. It shows the typing shortcuts next to their actions. The first slash result is the default. Up and Down wrap
through the list and Enter inserts the selected item. **Insert** opens
the same list for touch or pointer use.
While an input method is composing, Enter and Escape remain available to
confirm or cancel the composition. Outside composition, Escape dismisses the
choices and preserves the text.
Concept (2W2H), Research, and Meeting insert editable headings and fields into
the current note. They are optional and use the same undo and autosave as
direct edits.

The menu also inserts nested to-dos, tables, callouts, collapsible sections,
inline and display formulas, dates, emoji, web bookmarks, images and
attachments. Use `- [ ]` followed by a space for a to-do, `$…$` and `$$…$$`
for formulas, and `@YYYY-MM-DD` followed by a space for a date. Table actions
appear when the caret is in a table. Select cells to merge them, and drag
column dividers to resize. Wide tables scroll within the Note.

A to-do can keep its own date. **Convert to Rainver task** previews the
destination. A Project task's title and description are visible to its Project
audience. A project-free to-do creates the task in the person's Personal Space.
Conversion freezes the creation request until a receipt arrives. The editor
keeps the attempt in the current tab, including across reload, while completion
or linking remains pending. Retry
continues on the existing task even after editing the to-do. Creation and
completion have separate keys. A successful link ends the conversion, so
undoing it lets the person start a new conversion. Switching the to-do or
destination clears audience confirmation. Formula,
date and link text travels with the to-do. If the title exceeds 512 characters,
the complete text goes in the task description, subject to its 20,000-character
limit. The Note keeps the Task pointer and nested items after conversion.
The checkbox reads live Task status and uses the Task completion command.
Task authorization stays independent of the Note. Removing the pointer leaves
the Task in place.

Paste or drop files into the Note or select them in **Insert**. Spreadsheet
clipboard data with both an HTML table and an image inserts the table only.
Images and attachments use [shared file storage](files.md#note-attachments).
Uploads are up to 6 MiB per file. An interrupted upload or a file that uploaded
but could not be inserted gets a retry in the editor. The offline editor shows
the image label and **Available when connected**. Image bytes are not cached
for offline use. Click an inline or display formula to edit it. Formula
rendering disables KaTeX trust. On the desktop, table controls open outside
the table, above it when there is space and below it otherwise. On phones,
contextual controls use the horizontally scrollable toolbar. Text selections
inside to-dos and cells show formatting tools. Drag selection and input
method composition hide the floating controls.

A bookmark URL is written immediately. The server parses preview metadata
through the Source outbound guard, stops at the end of the head or 32 KiB
and enforces a 3.5-second deadline. Preview admission allows one active
request per person, eight active requests and 60 attempts per minute per
server process, and ten attempts per person per minute. Global admission
reserves a slot before checking the person’s quota. An oversized first chunk
still supplies its bounded prefix to the parser. A preview failure leaves the
URL usable.

Regular paste recognizes Markdown syntax in a plain-text clipboard and turns
it into Notes blocks and marks. Rich HTML keeps supported formatting. Paste
normalizes link attributes, spans and column widths to the saved body limits.
Formulas over 4,000 characters are kept as source text with an explanation.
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
as labelled placeholders. Uploaded files are linked back to their access-checked
Note URLs, and formulas are portable MathML. The history panel can display a
complete saved version, including its rich blocks, before restoring it.
Unsaved changes remain in the editor.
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
substring in the title or in searchable plain text. Hosted queries require
full content access and readable Source lineage before returning a title or
counting a match toward pagination.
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

In Project Notes, type `((` followed by words from a title or body.
Choose the source Note, then a saved paragraph to insert a live block reference.
The active-note list exposes `can_read_content` from the existing full-access
and Source-lineage projection. Only eligible titles appear in this picker.
Selecting one fetches its current detail in the same Space. The picker uses
text from nonempty top-level blocks and list items with unique persisted IDs.
The **Blocks** action in `[[` also opens the block picker. Both exclude
blocks containing references. The excerpt is transient. For all three shortcuts, arrow keys focus a result
and Enter activates the focused button. Enter in the editor starts a new
paragraph. Tapping a result selects it. Editing the query in the paragraph
picker searches Notes again. Escape preserves the typed text. A standalone
paragraph query is replaced by the reference. In a paragraph with other
content, only the query is removed and the reference follows the top-level block. Composition defers the picker until commit.

Put the caret in a saved block or list item and use **Copy block link** for a
live reference or **Copy block version link** for the saved revision. In the
destination Note, use **Embed note block** and paste that link. The optional
version field pins a link to a specific historical revision. The same
editor supports references in both Global and Project Notes. An ordinary
block appears on its own line as an underlined excerpt. Hover or focus it to
see the formatted block and whether it follows the live source or a pinned
version. Clicking the excerpt jumps to the live block or opens the exact
historical block above the source Note's editor. Embedded queries keep their
interactive results and **Open source** link. The historical view never restores a revision. Invalid pinned
links and out-of-range or non-integer version overrides show an error.

A saved reference shows **Loading block…** during the first read. A failed
read shows **Block unavailable** and hides the source content. For a
same-Space reference, a plain click follows the
[Notes link rules below](#project-notes-surface) and retains the live or
versioned block anchor.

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
original IDs, if any. Item ids never expand the top-level sequence used by
capture relocation, work document organization or indexed Agent block ops.
The Agent stable-paragraph action can also edit the first paragraph of a
numbered list item and preserves that item’s nested content. An exact paragraph
match within a callout, disclosure body or table can be replaced in place. An
ambiguous match requires a more specific edit. An exact match can also update
formula LaTeX, a date, an image caption, an attachment label or bookmark
metadata. Task, file and bookmark destinations keep their own authority. Fixed references reuse retained Note revisions and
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

#### References to annotations

`readingExcerpt` is an atom that stands for a quote from a document
(`packages/protocol/src/readingNotes.ts`). Its one attribute is `excerptId`;
`stripNoteAtomPayloads` drops everything else on every write, and
`containsReference` makes the server derive the plain text, so neither a body,
a revision, a search row, a snippet, a digest, an export nor a model context
holds the quote, its page or the document's title. The quote is in the Reader's
`reader_note_excerpts` and is read per person by
`GET /reader/notes/:noteId/excerpts`, which asks this module's Note gate first.
An answer added from the reader's panel is such a reference too, marked *AI-generated*.
`reader.note.organise` orders the blocks of a document's note through this module's Note writer: every
top-level block is named once, so none can be lost, and the earlier version stays.
A reference writes no provenance link, so it never withholds the Note around it
(B72). Consequences: Note search does not find such a quote, an Agent gets it
only from `reader.note.read` (B73), a block that holds one cannot be the source of a block reference, and a
copy of the atom in another Note stands for nothing. The rules of who sees and
shares one are in [the Reader's guide](../architecture/READER.md#reading-notes).

#### Conversation edits

The revisions reader accepts an optional positive `version` for a pinned
Note. The scoped conversation tool maps `text_version` to that filter or
to the version of a block reference. A missing revision never falls back
to the latest body.

Conversation Agents edit or insert one plain paragraph at a time. Each
supplied `before` and `after` field is limited to 1,200 characters. To
insert beside a longer paragraph, supply its stable block ID, the version
read this turn, the insertion side and the new text. The writer checks the
full saved anchor and its neighbor on that side. A blank
paragraph can receive its first text. A document without any blocks can
only be initialized at its exact empty version. A link-only change adds a
citation to a second Note read this turn. Later replacements retain the
citation marks. Unsupported formatting fails closed. The writer checks
the stable block against the revision read in this Run under the Note lock.
An unrelated block can change in the meantime. An identical result needs
no new version. A competing replacement, missing block or unsupported rich
block is refused. Reread before coordinating a change. Leave substantive
disagreement for the person. No conflict text is appended by this path.

Conversation writes recheck the destination readership against the Notes
delivered to this Run, including search results, automatic passages and
retained model history and results received from other Runs. They recheck
those results under the current launch and carry live and frozen Source lineage. Any retained foreign Space or unattributable personal
context blocks private writes, including folder creation, even when no
Note tool was used in the current turn.

A citation adds a link to a second Note read in the same Run. The existing
block backlink query supplies the reverse direction. History shows the
replacement diff and links the producing Run. Undo uses the current version
as its precondition. Deletion and wholesale body replacements remain human
actions. Notebook chat retains its separate edit and undo flow.
It flags unapplied edits for review and never appends a stale edit.

#### Project notes surface

Opening a Project list entry preserves its authorized read level. An
oversight-only full reader can read the saved document. A summary reader
sees the title and authorized excerpt without the editor, local draft or
history. Neither permission grants editing. Detail reads retain cross-person
audit and Source lineage checks. The personal workbench, cross-Space
previews, citations and diagrams still require ordinary full access.

`/projects/:projectId/notes` is the Project's **Notes** Area. It shows a page
skeleton while resolving the Project's `system_role = 'project'` collection,
then mounts the shared `NotesPage` pinned and hoisted to that collection. The
list waits for the visible folder scope before querying. If setup fails, the
page shows **Project notes unavailable** with the error. The shared list's
**Try again** applies to list request failures after the workspace mounts.

The desktop tree has a divider (`NotesTreePane.tsx`): 280px by default,
200–480px by drag or arrow keys, less where the open note would keep under
480px. Double-click or Enter restores the default. The width is one browser
preference (`rainver:notes-tree-width`) for every Project; a narrow window
shrinks the column without forgetting it. Below the tree's breakpoints the
compact folder strip replaces both. The personal workbench has its own columns.
Folder, group and note names take one line; a name that is cut off is shown whole
on hover or keyboard focus (`OverflowTooltip`).

**Project docs** (项目文档) appears in the Project tree and compact folder strip.
Selecting its name shows where the work stands, what a person has to decide and the list in the
main pane. Its rows show the number the system keeps in a column before the name, under stage headings that are
no folders. Before creation, the pane says how the documents come, or what to set up first.
The folder's **…** menu offers changes to confirm, the AI organising log,
organisation, backfill, export and settings, and a work document's row menu
offers deprecation ([project-work-docs.md](project-work-docs.md)).
In Global Notes the same visible folder carries the optional `work_docs: true`
marker in the authorized organizer response. The marker matches both the folder
id and its owning Project within that Space. Other folders with the same name
are ordinary folders. The background organiser writes these Notes as
`ai_work_docs` revisions that append, or update only paragraphs it
wrote from entries that nobody changed since. The folder files them in reading
order (`00` first) when they are created or deprecated; a person's own
arrangement is kept and no other folder is reordered.

The editor toolbar can copy a link to a saved top-level
block at the cursor. The link retains the current Notes route.

Both Global Notes (`/knowledge/notes/:noteId`) and Project Notes
(`/projects/:projectId/notes/:noteId`) handle existing links with a
`#note-block-<blockId>` fragment. After the note loads, the shared editor
scrolls the matching top-level block into the center of the view and
highlights it with a ProseMirror decoration.
A short leading bar and a soft gradient mark the located block
for three seconds. Only these accents fade during the final 1.5 seconds.
With reduced motion they stay static until the editor clears the ProseMirror
decoration. Clearing it preserves the URL and scroll position.
If the target block is absent, the Note stays open and an error toast says
**This block could not be found in the note.**

Both routes also handle `#note-version-<version>-block-<blockId>`. After the
note loads, the link opens a read-only preview of the single saved block above
the current body, labeled **Version N**.
The preview shows **Loading block…** while it first reads the block and
**Block unavailable** if the saved block or version is missing or the preview
read fails. If the version fragment cannot be parsed, the editor shows
**Enter a whole version number from 1 to 2147483647.** above the body.

Typing `[[` or `@` in Project Notes offers accessible notes from the
existing active-note search. Choosing a result inserts an ordinary rich-text
link and saves it with the body. In the editor, a mouse hover or keyboard
focus on a same-Space Note link previews the title and excerpt using a scoped
detail read. Movement within one link keeps the original hover deadline.
The same preview is available on Note links in Links and Backlinks.
A block reference reuses its authorized block read, with heading
and surrounding text when available for a current block. Choose **Open beside**
to consult the source within the writing surface. Pinned blocks use their
versioned block preview. The side view does not edit the source. Escape or
leaving the link and preview closes the popup. Touch opens the link directly.

A plain click on an existing same-origin, same-Space Notes link in the note
body or an embedded block preview opens it in the current tab in both editing
and reading mode. Ctrl, Cmd, Shift, and Alt clicks keep the link's usual
handling and original destination. In Project Notes, a plain click on a
canonical Global Notes link opens the target in the current Project when it
appears in the pinned Project folder's visible subtree, even with a temporary
folder focus. Other cases follow the link's original Global or Project Notes
route. The navigation preserves the query string and block anchor.

The Links count and outgoing property include each manually added outgoing
relation, each authored HTTP(S) or app link and each live or pinned block
reference. Adjacent text runs sharing a link count once across formatting
changes. Repeated occurrences count separately. Generated query results and
preview contents do not count. Edit body links in the document itself.
The shared editor aligns the title, focus area, body and Backlinks in a centered
document column in both reading and editing modes. Each nested list has
a persistent guide aligned with the parent marker and spanning the child rows. Backlinks appear after the body, with a linked source title and
excerpt for each citing paragraph. Paragraph references group by source
Note. Expand a group, filter titles and excerpts or switch to a grid without
changing the paragraph destinations. The Backlinks button beside the save status
scrolls to the section and focuses its heading. Paragraph references still load
through `GET /api/v1/knowledge/notes/:noteId/block-backlinks`. Project Notes
uses the pinned Project folder's visible subtree to choose the destination
for paragraph Backlinks, incoming and outgoing Note entity links, and Relations.
A Note found in that subtree opens inside Project Notes with the saved fragment.
Otherwise the link uses the canonical Global Notes route. A temporary folder
focus only narrows the tree and search, and can still open a related Note from
elsewhere in the pinned subtree. The destination performs its ordinary authorized read.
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

In an open saved Note in Project Notes, select **Relations** in the
editor's bottom status bar to open its read-only one-hop graph. The panel shows
**Loading relations…** while it reads, **No visible links or backlinks.** when
the read succeeds with no relations, and **Could not load relations.** if the
read fails. Close and reopen the panel to retry. While open, it also rereads
the graph when it receives a Note change notification.

The graph and its keyboard-accessible link list show outgoing links and
incoming backlinks. Direction filters apply to both. Hovering a graph node
highlights corresponding list entries. A query block's temporary table or
list view leaves its saved definition intact. Selecting a node or list entry with a destination closes
the panel and opens the target. Paragraph targets open at the saved block
anchor. The panel initially shows 12 relations and can expand to the authorized
projection's cap of 60. Closing the panel releases the graph renderer.

For a structured Source or Claim relation without a page destination, select
its graph node or activate its button in the list to read the details while
keeping the Note and Relations panel open. During the read, the detail shows
**Loading relations…**. A Source shows its title, any summary, and an
HTTP(S) link when available, which opens in a new tab. A Claim shows its title
and claim text. A failed read shows **This object is unavailable.** in the
detail area and leaves the graph and list usable. To retry, select the current
Note's graph node or a different object in the panel, then select the failed object
again. You can also close and reopen Relations, then reselect it.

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

This is the Project notes surface; the workbench has its own
[focus](#workbench-layout). Hoisting makes a chosen folder the temporary tree root:
its subtree is the whole surface, and — the part that matters — the **note query
is narrowed with it**, not only what is drawn.

- Choose **Focus on this folder** from the folder menu. To clear a temporary
  focus, choose **Exit focus** from the focused folder's menu or above the
  tree. A pinned Project root has no such control. The root row alone names the
  folder, and its own folders and notes start at its edge, not a step further in.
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
  graph relations and evidence. See [Wiki write paths](#canonical-lifecycle-ownership)
  for versioned items in `knowledge_items`.
- **Sources** — external references / evidence. Table `sources`.
- **Cards** — schema only (`cards`, `card_review_states`, `card_reviews`).
  No server module, no review API, and no FSRS runtime. Knowledge › Cards
  does not schedule reviews.

Notes and Wiki have separate models so people can edit working notes freely
while promotion into the Wiki still requires review.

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
| **KnowledgeItem** (Wiki) | `knowledge_items` | approved proposal for create, update or archive · [human snapshot import](#canonical-lifecycle-ownership) for a private copy | canonical, versioned knowledge |
| **Source** | `sources` | direct create, update or archive | provenance / evidence |
| **KnowledgeItemSource** | `knowledge_item_sources` | direct add or remove | wiki item ↔ source evidence |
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

To drag a single note into a different folder, use a visible folder row or a
note gap inside an expanded folder. Folder rows highlight and note gaps show a
line as you drag over them. A focused tree offers only the focus folder and
its visible descendants. The bare tree root and gaps between folder rows
cannot receive a note.

- A regular drop moves the dragged row immediately, keeping any other
  placements of the note. Dropping on the folder row puts it at the end of
  that folder's notes. Dropping in a note gap inserts it there. A failed move
  shows an error toast and refreshes the tree and list.
- Hold **Alt** when releasing to add a row for the same note and keep every
  existing placement. The drag preview shows **+ folder** while Alt is held.
  A note gap chooses the folder only. After the server responds, the tree
  updates and shows the toast **Also placed in [folder name]**. Notes with
  multiple placements show an icon and a tooltip with the number of other folders.
  An ordinary add failure shows an error toast and triggers no tree or list
  refresh. When the server requires cross-Project confirmation, the existing
  [confirmation dialog](#cross-project-placement) opens.
- If the tree already knows the destination contains the note, dropping there
  from a different folder makes no change and shows no toast in either mode.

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
- When the duplicate placement check rejects an add or tree reorder, the API
  returns HTTP 409 with `error.code` set to `operation_conflict`. The message
  `This note is already in that folder` stays internal. Tree reorder checks for
  duplicates before its `UPDATE`. For a cross-folder move, this check ignores
  an existing destination placement if the batch also lists that folder as
  `from_collection_id` for the same note, but the `UPDATE` still has to satisfy
  the unique constraint on `(collection_id, note_id, space_id)`, so a swap
  within the batch is not guaranteed to succeed.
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
  `/api/v1/knowledge/claims/candidate-packets`;
  `/api/v1/knowledge/summary`
- `/api/v1/knowledge/sources` supports list, get, create, update and archive.
  Under the same Knowledge API, list or add evidence links at
  `/items/{itemId}/sources` and remove one at `/items/{itemId}/sources/{linkId}`.
  `/sources/{sourceId}/items` lists links from the Source side. Links have no
  separate update operation.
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

`SourcesPage` is a list view using `knowledgeSourcesApi.list`. The shared client
in `apps/web/src/api/knowledge.ts` also exposes `knowledgeSourcesApi.get`.
`NoteRelationGraph` uses it to fetch a Source node's title, summary and URI
subject to the reader's access.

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
| Write path | The [Memory applier](memory.md#ownership-and-invariants) handles all active Memory writes | Approved Wiki proposal or [human snapshot import](#canonical-lifecycle-ownership) |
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

### Canonical lifecycle ownership

Ordinary Wiki creation, update and archive require an approved
[Knowledge proposal](#proposal-types) applied by `knowledge/proposalApplier.ts`.
The same rules govern later updates and archival of imported items.

An active member of an explicitly targeted Space can manually import a
[published KnowledgeItem snapshot](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#8c-targeted-publications).
On the first import of that publication into that Space, `PublicationService`
checks publication status, snapshot version and hash. The Knowledge adapter
in `publications/publicationRegistry.ts` creates an independent, active Wiki
item private to the importer without a new Knowledge proposal. This human-only
operation grants no general authority to write directly to the Wiki.

Notes, Sources and evidence links follow their [direct write paths](#layers).
Retrieval projections are derived indexes that can be rebuilt from the canonical tables.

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
for the caller's space and requires space owner/admin authority. It runs as a
background Job beside the people who write in the Space; see
[Rebuilding a Space's index](../architecture/CONTEXT_AND_RETRIEVAL_LAYER.md#rebuilding-a-spaces-index).

## Activity-First Input Boundary

Raw user input, session content, file imports, web captures, and run outputs enter Activity, Run, or Artifact first. Promotion from these inputs follows:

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

`GET /api/v1/knowledge/items` returns summary rows. `GET /api/v1/knowledge/items/{id}`
includes the body only when the reader has `full` object access and can read the
[entire Source lineage](../architecture/POLICY_ENFORCEMENT_INVENTORY.md#knowledge-policy-and-proposal-boundary).
Otherwise the detail fields `content`, `content_json` and `plain_text` are `null`.
On both routes, `summary` access with readable lineage allows a stored `excerpt`
to appear as `content_preview`. If any Source in the lineage is unreadable,
`withSourceLineage` enforces `summary` and both `excerpt` and `content_preview`
are `null`, even for the owner.

Relation reads first require the requested item to be visible to the viewer, then omit any relation where either endpoint is not visible to the viewer.

`GET /api/v1/knowledge/items/{id}/sources` and
`GET /api/v1/knowledge/sources/{id}/items` use the same curated evidence-link
reader. It omits a link if either endpoint is deleted or fails its object read
gate, or if the cited Source's lineage is no longer readable. A remaining link
requires full access to both endpoints and readable Knowledge item lineage to
release its `locator`, `quote` and `note`. Otherwise those fields are `null`
and `content_withheld` is `true`. Full reads go through B11 detail-read auditing
for both endpoints before release.

For relation creation (`object_relation_create`) and archival (`object_relation_delete`),
the [applier](../../server/src/modules/knowledge/proposalApplier.ts) calls
`requireSpaceObjectForMutation` on both endpoints. Each must be in the proposal's
Space, neither archived nor deleted, and readable by the proposal creator
(`proposal.created_by_user_id`). That user must also match each endpoint's
`owner_user_id`. Neither `space_shared` visibility nor a `selected_users` grant
confers ownership. The [authority check](../../server/src/modules/knowledge/proposalAuthority.ts)
also rechecks `full` access to both endpoints under lock with oversight excluded.
The [approval service](../../server/src/modules/proposals/applyService.ts)
checks the approver separately. Approval cannot supply the creator's missing
access or ownership.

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
conflated. See [Layers](#layers) for their write paths. A Source may point back to an
existing ActivityRecord via `source_activity_id` (or any other origin via
`content_ref` / `metadata_json`); ActivityRecord remains the raw capture layer and is
not replaced by Source.

> Frontend follow-up: Sources should surface as a Wiki sub-tab / evidence panel, not
> as ordinary wiki items.

## Invariants

- **Wiki** follows the [canonical lifecycle](#canonical-lifecycle-ownership).
  Human snapshot import preserves the [review requirements](#activity-first-input-boundary)
  for raw inputs and Agent-generated knowledge.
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
owner/admin and queues a background rebuild. See
[Rebuilding a Space's index](../architecture/CONTEXT_AND_RETRIEVAL_LAYER.md#rebuilding-a-spaces-index).

### Asynchronous Knowledge retrieval requests (P5 continuation)

The search, Context Brief, explain and create-safety POSTs route to
`knowledge.retrieval.search.request`, `knowledge.retrieval.brief.request`,
`knowledge.retrieval.explain.request`, and `knowledge.create_safety.request`.
They admit one `content_retrieval_request` Job in the core transaction and cache
only `{id,space_id,job_id,status}`. For a Context Brief, submit a keyed
`POST /api/v1/knowledge/retrieval/brief` and use `job_id` from the `202` receipt
to poll for the result. Existing retrieval/provider/Artifact services run in the
single-attempt worker, outside the admission transaction. Explain requires
current Space owner/admin at admission, execution and result read.

`GET /api/v1/knowledge/retrieval/requests/:jobId` is requester-only. It pins the
canonical object roots and subtype statuses/content, Project and folder scopes/shares,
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

## Personal offline Notes

[Sync and conflicts](sync-and-conflicts.md) covers the device store, inventory,
conflict review and workbench integration. The Notes page menu offers device trust.
The workbench uses native placements alongside personal folder overlays and
keeps the pre-trash lifecycle in downloaded Note details. The offline editor
reuses the existing Tiptap controls and checks the revision
that supplied its body before queuing any edit. Its body scrolls on its own.
The attachment label positions its hidden file input inside the label, so a
long note does not add a scroll range to the workspace that holds the
navigation pane. Open **Review recovered draft**
to compare the editor's original, the current local version, the recovery
and the last known cloud version. You can discard the recovery, use it or
edit it. Applying a different title or body asks for confirmation and
checks both the current local version and the recovery again. A sync
conflict names the pending operation and its affected folder or attachment
when applicable. The personal directory is an
organizer overlay. A placement never admits a team Note to sync.
A Note with a persisted offline baseline requires an expected version for
whole-document user saves and restores, including from online clients.

## Note types, properties, tags and views

The Note workbench's **Note views** opens the list, table, board, calendar,
tag directory and to-do summary. Filters live in the URL. Saved views belong
to the signed-in person. A view queries the database against the selected
Space or the viewer's memberships, then filters by the canonical Source lineage before it pages, groups tags, or deduplicates converted Tasks.
It runs title, type, property and tag filters before lineage checks. The tags
and to-do summary restrict these checks to matching candidates with provenance
records. When an open view refreshes, it requests the loaded range in batches
of up to 2000 rows. The Space
name accompanies types and rows in the all-Spaces view.

### Reuse / Dependency Check

Note metadata uses the existing Knowledge Note read and write gates,
Space owner/admin role checks, Note writer and version locks, Tiptap document
and task anchors, Task read ACLs, local-day clock, DatePicker, Select,
editor popovers, Note change notices and scheduler registry. No dependency
was added. The derived indexes and typed values are Note domain data.

### Storage and editing

- Migration `0054_note_types_views_and_todos` adds `note_types`, which
  holds shared definitions and independent copies per Space, and fields on
  `notes` for the selected type, value map, metadata revision and indexed body
  version. The composite Space/type key prevents cross-Space assignment.
  New Space creation and a resumable sweep seed the seven bilingual defaults
  with a unique Space/builtin key. An owner or admin can revise or deactivate
  a shared type. Notes already using a retired type retain it and its values.
- The title's property card owns type selection, the existing Focus Area,
  properties and tags. Collapse is a local account/Note preference. A Note's
  own display setting overrides the type's default. A template is a stored
  document and initial values. The writer applies it during creation or
  under the root lock of an existing empty Note.
- Stored values carry the definition and option labels used at write time.
  Removing a definition, switching types or changing a kind preserves old
  values. The card displays old values beneath the current fields and marks
  incompatible values. Clear when ready or write a value in the current kind.
  Each patch checks its field revision under the canonical root lock. Two
  patches to different fields compose. `note_metadata_history` contains
  attributed snapshots of properties and manual tags. Restoration uses a
  metadata revision precondition and rechecks related Notes. A restore can change the type and asks for the same privacy confirmation as a type change.
- Link properties go through the ordinary Note target read gate. Incoming
  property links appear in Note backlinks under the same source and target
  ACL and lineage checks as other links.
- `note_tags` records the union of body and manual origins. The writer
  recognizes Unicode tags and slash-separated names in editable text, and
  excludes code, marked links, bare web URLs and hex colors. Body tags remain
  present until removed from the body. Rename and merge pages through
  currently readable candidates, locks each target, checks edit authority,
  and uses the ordinary body revision writer when a body tag changes. Renaming a manual-only tag leaves the body revision alone.
- `note_todos` records item anchors, due days, checked values and linked
  Task identifiers. It updates with ordinary saves, offline sync and
  rollback. The scheduler backfills up to five batches of 20 Notes per
  tick and can resume after a restart. Failed rows keep a retry count in the negative indexed-version range, behind fresh rows and rows with fewer failures. Lifecycle filters exclude archived
  and deleted Notes. The Task pointer follows the Task's live state and ACL.
  A summary write checks the latest body under the Note root, refuses a
  missing or converted item, and changes only the addressed checkbox.
- `saved_note_views` has an account/name key and a validated view definition. Each person can save up to 100 views.
  Metadata editing requires a connection. Offline body edits still sync and
  rebuild their tag and to-do projections on the server.

### Agent boundaries

The type-level privacy fence is in `access/noteAgentPrivacy.ts`. Agent tool
dispatch uses the normal `space_object` ACL with this additional predicate.
The only exception is the explicitly addressed Note in a live, manual,
owner-only direct conversation with that Agent, backed by a row in
`private_note_agent_grants`. Writes additionally require the write bit.
Human Note reads retain their original ACL. Turning off a private type
requires its attached Notes to be moved by their owners with confirmation, including Notes in Trash after restoration. A private transition removes retrieval objects, chunks and connected edges and dismisses and clears unreadied extraction candidates in the same transaction. Existing excerpts in conversations, work documents, and published knowledge stay where they were saved. WeChat-routable conversations and externally triggered replies are ineligible for the direct grant, even when their Run has a manual origin.

| Read or delivery | Enforcement |
| --- | --- |
| Conversation Note list and search, automatic recall | Model list SQL filters private types before selecting candidates. Automatic recall also rechecks each candidate under the Note audience gate. |
| Detail, passages, history, block references, links, backlinks and graph | Agent dispatch uses the content gate. Source-lineage readers apply the same policy to derived Note inputs. Scoped delivery rechecks the addressed Note and all citation roots. |
| Explicit property and tag reads | `conversation.notes.read` with `notes.get` and `include_metadata` uses the full Note gate. Related Note titles and references require their own read. |
| Tag directory, saved views, to-do summary and property settings | Person-only browser routes. They have no Agent read registration. |
| Retrieval projections | Canonical projection and revalidation exclude private Notes. |
| Project notebook and research | Chat admission, baseline admission, integrity monitoring and model provider egress reject private Note inputs. |
| Project work documents | Agent reads, handoff context, consolidation and write placement use the common fence. Agent projections drop linked titles and embedded references into private Notes. |
| Plugin Note references | Agent reference release rechecks Note Source lineage and its privacy fence. |
| Model drafting, discovery and extraction | Plugin draft generation, relation discovery, Knowledge candidate creation and revalidation use the common Note privacy fence. |
| HTML export | Manuscript export is a person-only editor control with the existing Note and chapter read gates. |
| Retained sources | Model delivery and retained source validation recheck Note roots. |

Agent updates use `knowledge.note.update` with one metadata change to a Note
explicitly read this turn. The existing Agent Note operation admission
checks conversation audience, Project and grant before executing and
preserves the operation receipt and Note provenance. Type administration,
templates, metadata restore and per-Agent grants are person actions.

### Markdown import and export

The Notes workbench offers Markdown import in the page's **…** menu. Its note
menu exports one Note. A folder and a selection of Notes can be exported from
the workbench. The saved-view menu exports the current view's filtered results.
Each entry uses the browser person's session and has no Agent tool registration.
A single Note without readable attachments downloads as Markdown. A selection
or a Note with attachments downloads as ZIP. Folder exports retain the hierarchy
and include readable references in personal folders. They include one copy of a
Note with several placements.

The import dialog takes up to 2000 UTF-8 Markdown files or one ZIP. Multipart
uploads stream to private temporary files under the instance directory. The
frontend proxy allows these uploads at the preview route. The upload limit is
224 MiB. Each Markdown file is limited to 512 KiB and each attachment to 6 MiB.
Disconnects, truncated multipart files and uploads that stop making progress
for one minute release the transfer slot and remove the temporary files.
A ZIP can have up to 5000 entries, 256 directory levels, paths of 4096
characters and 512 MiB uncompressed.
The archive reader checks traversal, Unix entry types, encryption and expansion
limits before inflating anything. It reads members on demand. Case-insensitive
name collisions, unsupported paths and oversized members are listed as skips.

Preview leaves the destination unchanged. It reads the selected destination,
indexes the batch's paths and reports file usage, including the additional
storage needed for distinct attachments that the person does not already pay
for. New folder names may be visible to members of a shared Space. The person
confirms with their upload reference. The server holds up to six pending
uploads, with one upload or import per person and up to three active transfers
or imports in the process. Preview references remain valid for one hour.
Confirming an import keeps its progress available until completion, then
retains the result for one hour. A request with a different content type leaves
the previous preview available. The import dialog can be reopened to see
progress and results. After a server restart, re-upload the files to resume.
Expired files are removed and the server sweeps abandoned temporary directories.

Each Note, placement, file use, metadata record and import receipt commits in
one transaction. New Notes have private visibility in the selected Space.
Project folders require Project writer access. A receipt identifies the
importer, destination, path and digest of the Markdown and its local assets.
Replaying a batch skips live receipts and allows a replacement from Trash.
Changed files can be imported as copies. Preview skips a Note that references
more than 100 distinct attachment contents. Same-content attachments share a
temporary ingest. A storage failure fails that Note, releases its temporary
reservations and leaves it eligible for retry. Other successful entries
survive a failure. Import never requests
remote URLs. Raw HTML stays as text. Local file uses go through the ordinary
file inspector, storage quota and Note attachment authority. Only verified
raster images render inline.

Export writes a YAML header with type, tags and properties. Import matches
existing type and property names and option labels. Unmatched properties
become local fields and unmatched types are kept as a local field. Nested
lists, checkbox state, dated to-dos, basic tables, code, math and callouts use
Markdown conventions. Disclosure blocks and tables with multiline cells or
merged cells use fenced `rainver-details` and `rainver-table` blocks so Rainver
can read them back. Table cells accept `<br>` as a line break. Footnote
markers and definitions are preserved as literal text. Relative Markdown links
and unique wiki-style titles resolve within the batch. Obsidian aliases keep their display label. Its file
embeds resolve from a relative path or a unique archive filename. Embeds
in headings become following blocks and embeds in disclosure summaries move
into the disclosure body. Relative attachments become file uses. A standalone
attachment link keeps its description when it differs from the file name.
Linked images keep the enclosing URL as a text link. Remote image URLs remain links.
The importer does not fetch originals, create type definitions or retain room,
Project, Task, revision or sharing history. A forward reference to an entry that
failed can resolve after that entry is retried. A target outside the current batch
keeps its source link.

For export, full Note and file-use read checks apply to the person. An
unavailable related Note is represented without its title. Unsupported
rich content retains available text where possible, with a browser notice for
one Markdown file or `rainver-export-report.txt` in ZIP downloads. The server
streams ZIP entries with backpressure. Export refuses selections over 2000
Notes. A folder's home is written inside it under the folder's own name, and
import binds a file so named as the home of the folder. In a shared Space it does
so only for a folder the import creates, because an imported Note is private. Folders may
be nested to any depth. Paths too long for common file systems continue in a
shorter path under the top folder, listed in the ZIP report. ZIP export observes the 224 MiB and 5000-entry archive ceilings. Entries
omitted for archive size or Markdown size are listed in the ZIP report. A
single Note with more than 24 MiB of attachments is refused explicitly. Offline
Notes with pending edits prompt before exporting the last server version.
Persisted summaries and arbitrary embedded HTML are outside Markdown round-trip
fidelity.

**Reuse / Dependency Check.** The importer reuses the shared markdown-it
Reader conversion with a Note-specific tokenizer, existing YAML parsing, the
Note writer, folder and file-use services, and the existing Fastify multipart
plugin. ZIP intake uses the same yauzl release already used by Host package
extraction. Its central-directory metadata supplies Unix entry types and
declared sizes before inflation. The Host extractor permits some symlinks
and materializes directories on disk, so the Note intake uses the shared
library's lazy member reader with stricter admission. Export reuses fflate's
streaming ZIP writer.
