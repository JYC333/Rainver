# Module: Frontend Layout

## Status
**IMPLEMENTED** — rail + optional scene sidebar + main outlet. Not a
generic three-panel `PanelLayout`.

## Purpose
This guide owns responsive geometry and scrolling. Follow the
[UI 2.0 design guide](../architecture/UI_STYLE_GUIDE.md) for surfaces,
density, controls and visual acceptance.

## Current pattern

[Shell](../../apps/web/src/core/Shell.tsx) places the global rail and
optional scene sidebar beside a single `.shell-workspace`. Inside it, the
header, scene tabs when applicable and release notice precede the scrollable
main outlet. Mobile bottom navigation follows the outlet. Floating capture
and the assistant launcher are Shell siblings of the workspace. A Project
side chat belongs to the Project layout inside the outlet.

| View | Frame and navigation |
| --- | --- |
| Desktop and tablet from `md` (768px) | The rail and optional scene sidebar share the canvas and retain independent collapse and scrolling. The workspace includes the header, a 20px radius, a subtle shadow and 10px gutters on the top, right and bottom. |
| Below `md` | The workspace fills the Shell. Use the mobile tab bar and scene tabs. Preserve keyboard and safe-area handling. |
| Full-screen conversation through 1023px | With `data-mobile-conversation`, hide navigation and remove the workspace gutters, radius and shadow. The Shell paints the conversation background through the safe area. |
| Reader focus | `data-reader-focus` hides Shell chrome and removes the frame. Keep the Reader's exit control reachable. |

The desktop rail changes width from 64px to 180px. Each row reserves the
same 40px icon track, including the toggle, Agents and account. Labels fade
as the track beside the icons opens or closes. With reduced motion the rail
and workspace switch widths immediately. The Shell navigation browser test
samples both directions on Home.

Home places its greeting across the dashboard above both columns.
Space Today stacks its introduction and summary until the `lg` breakpoint.
Home and Space Today share `.page-dashboard`. From `md`, the aside takes
27% of the grid width clamped to 240–320px. Below `md` it stacks under
the main column. See [Product Shell](product-shell.md#current-navigation)
for navigation entries and visibility.

The bottom bar defaults to Home · Conversations · Inbox · Projects · More.
The first four entries can be customised from More.

Home is user-scoped (`/home`). Space routes are
`/spaces/:spaceId/<module>`. Admin-only modules are wrapped at the route.

From `md` up, floating capture sits 1.25rem inside the lower right of a
Project's middle content, outside the docked Project chat. `ProjectAreaLayout`
publishes that content's right edge as `--project-content-right-inset`
(`useProjectContentEdge`), so the control follows the chat opening, closing and
resizing. When the middle column is too narrow for the open capture form,
the form can extend over the chat to keep the left navigation clear. The chat keeps no empty band under its "Open in Room" footer, and its
reopen button sits on the same row, left of that control and the Personal Assistant launcher.

On a phone the chat button floats at the lower left and the two launchers at the
lower right, each 44px. A Project Area that scrolls with the page ends with
`--launcher-clearance` of room (`index.css`), so the action on its last row
scrolls clear of them. A Board lane scrolls by itself and takes the same room
(`data-launcher-clearance`); an Area that owns its scroll otherwise
(`data-owns-scroll`, such as Notes) keeps its own clearance. Outside a Project Area the
launchers sit over the lower right at every width, so a Shell page whose last
row holds controls (the Usage quotas tab) marks its content
`data-launcher-clearance` and ends 5rem above its lower edge from `md`, the
phone's 8.75rem below it; the launchers do not move. The full-screen
mobile conversation hides all three. The goal editor and the Project chat use
`reading-touch` for 44px targets.

The user menu (avatar) is the shared Radix `DropdownMenu`: a named menu
button with keyboard, Escape and focus return. It lists this browser's other
signed-in accounts to switch to, with distinct loading and failure states;
opens "Add another account" (password or Google, shared Dialog, mounted only
while open). The sign-out item reads "Sign out" only when the account list has
loaded successfully and contains at most one account. It reads "Sign out of all
accounts" while the list is loading, if loading fails, or if the list contains
two or more accounts. The menu reads the account list each time it opens. Switching
reloads every tab as the new account
([auth guide](auth.md#several-accounts-in-one-browser)).

There is no app-level right inspector, bottom log panel, or shared
`EntityCard` / `ReviewCard` primitive set. Per-page inspectors (the
Outputs drawer, Room sidecar) are owned by those pages.

## Related Files
- `apps/web/src/core/Shell.tsx`
- `apps/web/src/core/navigation.tsx`
- `apps/web/src/components/shell/`

## Related Modules
- [product-shell.md](product-shell.md)


Conversations owns a list/detail workspace at user-level `/agent-work`: from `md`
one shared frame with a draggable divider and a list that can be hidden and
restored, each pane scrolling on its own (see
[Agent Attention](agent-attention.md#web-workbench)). During a resize the
list immediately leaves 360px for the detail and 1px for the divider, so the
transcript keeps its reading position while the frame is measured.
Below `md`, or when the
measured frame is too narrow for both panes (an expanded Global Rail in a
narrow window), opening a detail hides the mounted list, and Back preserves
local filters and list scroll. The pinned assistant and Recent controls sit
under the list toolbar. Returning from the assistant restores focus to its
pinned button and the scroll position of the list that opened it. Sidecar
expansion errors and Retry sit above the scroll areas in every view. From `md` up, the
input keeps the detail's full width and bottom edge. `useConversationSeam`
publishes the bottom edge of the transcript. The two Shell launchers sit
16px above it, 18px from the right edge of the detail, with 10px between
36px circles. They follow the draft, divider and window, and fade slightly
while the input has focus. The quick capture panel opens above the buttons
when there is room. Only the scrollable message content has extra bottom
padding, so the final message can scroll clear of both buttons. The activity
strip, reminders and composer use their usual full width and spacing.
Only details without an input keep the launchers in the corner with a
bottom clearance. Existing Project sidecar conversations can expand into this detail
through the desktop header or mobile conversation menu.
It adds no app-level inspector. Command Center's Hosts use the same page-owned
list/detail, with the selected Host in `?host=` (see `modules/hosts.md`,
"Command Center layout").

The Project Room page stacks navigation, conversation and Project state below
`lg` in an explicit `minmax(0, 1fr)` grid column. This prevents a long truncated
workspace name in navigation from widening the conversation behind Shell's
scrolling viewport. At `lg` and `xl` it uses its existing two/three columns.

Notes and Files & Code share `components/ui/document-tab.tsx` for the curved
tab silhouette and active/hover/close treatment. CodeMirror stays specific to
Files & Code, with global theme tokens and live light/dark reconfiguration.

On phones the More dialog exposes unpinned shortcuts and retains attention
when Inbox or Conversations is unpinned. The header avatar opens account
settings and enabled features with their existing permission gates.

The authenticated Shell is fixed to the dynamic viewport with a shrinkable main
scroll area; the document does not scroll behind its bottom navigation. Mobile
Conversations uses an accessible red dot only when unread/needs-you is nonzero
([when unread counts](agent-attention.md#when-unread-is-prompted)),
on both the desktop rail (collapsed or expanded) and mobile bottom navigation.
Project conversation history contains scroll chaining; mobile conversation cards
use dynamic viewport height instead of the desktop 640px minimum.

Inside a Project the Shell's header row is the Project's (`core/projectHeaderSlot.tsx`):
the way back to the Projects, the name, the **⋯** menu (`ProjectMenu`) and, away
from the overview, what waits on the person. `ProjectTabs` follows as one row of
six tabs (`projectTabs`); there is no Project sidebar. Below it an Area owns the
rest of the height, with at most one standing sidebar of its own, and at `lg` and
above scrolls without moving the header or the tabs. A row wider than the screen
scrolls sideways and brings the current tab into view. A package's own Project
layout (`ProjectPluginLayoutNavigation`) keeps its groups beside the page from
`lg` and shows the same entries as one row below it.

Below `md` a Project hides the application's bottom bar and the header's Space,
theme and account controls; leaving the Project brings them back. The Shell then
keeps the bottom safe area itself, and `--shell-tab-bar` (0 inside a Project)
places what floats. At 320px the six Chinese tabs fit without scrolling. An open
note, and an open conversation, hide the tabs too and keep their own way back.

What the page asks of the things the Shell shows beside it stands as attributes on
`ShellFrame`, above all of them: `data-inside-project`, from the address, and
`data-note-open`, which a note page sets with `useNoteOpen` while it is mounted with
a note open. `useConversationSeam` likewise says on the document where a
conversation ends (`data-conversation-seam`) and that someone is writing in it
(`data-conversation-writing`). CSS matches these; it does not look for the state
itself ([page-wide `:has()`](../architecture/UI_STYLE_GUIDE.md#theme-implementation)).

Materials is two routes under one tab. `/sources` (Reading) and `/files`
(Folders) carry the same sidebar head: `LocationSwitcher`, which only chooses what
is shown, and `MaterialsSearchForm`. On a phone the bare `/sources` address is the
list of places; each choice opens the next level, and an open file is one history
entry (`fileView`), so the device's Back goes from the file to its list. With no Folder
yet, the sidebar offers to connect one at every width to someone who may edit the Project, and
tells anyone else who can. The search scope describes each Folder in its options and repeats
that description under the chosen one. **Recently opened** (`?tab=recent`, `MaterialsRecent`)
lists what the person opened, not what arrived: reading materials from their own reading
state (`sort=opened`), Folder files from this browser. There and in search, a reading material
(`ReadingRow`) opens the Reader only with full access, as in `ReadingItemCard`; one held at its
summary shows the summary and a notice, with no link.

The Area pages repeat no Project header:
`ProjectPageHeading` names the overview and offers its three quick starts, which
pass navigation state (`quickAction.ts`), never a URL that would repeat them. An
access, archive or setup problem appears only while it applies. From `lg` the Project chat is open while the
window is at least 1280px wide and closed below that, and follows the window as it
is resized until the person opens or closes it. Beside Materials, which has a sidebar of its
own, the default is closed at every width; a stored choice still wins there. Only that choice is remembered, per
browser and Project, so a default or a resize never becomes one. Below `lg` it
always starts closed. A panel the width put away is hidden, not unmounted: a
half-typed message is still in it when the window widens or the person opens it,
and focus that was inside moves to the button that reopens it.

The panel's remembered width (288 to 640px, per browser) is what the person dragged
it to. It is drawn no wider than leaves the Area beside it 420px, measured on the
row they share, and returns to the remembered width when there is room. Its own
288px minimum wins where both do not fit. Dragging against that limit changes
nothing that is remembered.
The Project tabs and Files & Code separators explicitly use `border-border`
rather than inheriting the text color.

A superseded navigation read can neither restore earlier Project metadata nor
replace the current layout after an error. The Project, its overview and that
overview's failure belong to the browser session, person, Space and Project
they were read for. Another Project starts with none of them, so while its own
overview is slow or fails, neither the header nor the sidebar shows the former
one's items. Every write is bound to the same scope and to one visit in it,
including those the layout hands to its pages (`snapshot.setProject`,
`setOverview`, `refreshOverview`). Coming back to a Project is another visit:
what the earlier one saves, edits or reads late changes nothing there, whether
or not the Project opened in between had been read. A save that ends in a later
visit, or while the Project is being read, has the Project read again. Of
several overview reads the one asked last counts, also when it fails for the
moment: an earlier one that answers after it is not shown. An earlier refusal
still takes the content away after such a failure, and after coming back until
the Project has been read again, because neither shows that access is still
there. A page that wants a fresh overview calls `refreshOverview` instead of
reading one itself. The call sends nothing once the visit it was handed out in
is over, because another Project was opened, the layout closed or the session
ended: as the newest read, its refusal would take away what a later visit has
read. Only the overview page waits for the overview read. Other
Areas open once the Project read authorizes them, and stay open when the
overview read fails; the tab counts follow when it arrives.

The Project Board fills the available Area height on desktop and mobile. Each
lane scrolls its card list independently while its controls and completed-task
expansion stay visible. Horizontal lane scrolling stays at the bottom of the
visible Board. A portalled drag overlay keeps card and column previews outside
the scroll clips. Project Notes also fills the available Area height at every
width so the note body owns scroll and its sticky controls stay within reach.
Global Notes under Knowledge uses up to three columns ([layout](knowledge-base.md#workbench-layout)) with collection navigation
and a source filter that follows the shell Space switcher. Mobile Browse opens
that pane above the document surface. The old `/my-notes` route redirects there.
On that workbench the offline note body owns its scroll. The hidden file input
on the attachment label is positioned inside the label, so a long note does not
give the shared workspace a scroll range and the navigation pane stays put.
Global and Project Notes use one shared editor column. Its pane-relative gutters
and reading layout are described in [Knowledge Base](knowledge-base.md).
The Notes workspace uses container width for the folder strip, search results
and overlay thresholds. NoteDock coordinates source reading, the Notes assistant
and Project chat. On phones the writing tools stick at the lower edge of
the scroll pane and the floating launchers, 44px there too, have a strip of their
own above the application navigation. See `modules/knowledge/notes.css`.


## Topic (goal) routes

Personal topics live at `/library/reading/goals[/new|/:goalId]` and Project
topics at `/projects/:projectId/sources/goals[/new|/:goalId]` inside the Project
layout. `/sources/access` is the administrator credential route. The person’s
Gmail account, Project access, and rules are managed in `/connectors`
(see [Sources](sources.md)). Project Sources settings links to the topic list in
Project Reading's Following tab (`/projects/:projectId/sources?tab=following`).
On the Source list and detail pages, topic actions tied to a source or monitor
open the shared Project topic pages when that record belongs to a Project and
the shared personal topic pages otherwise, with the general Source list's
new-topic actions explicitly passing `null` to open the personal create page.
The create page is a single centered form (topic, frequency, effort, folded
Advanced). Each topic detail is a single-column management page at every width:
status and current checks, the effective direction, Sources and their execution
state, recent collection audits, a scoped Reading link and management. It does
not repeat the article stream. The Project's existing navigation/chat sidecar
may still surround it; the topic itself never adds another side column.

One Adjust following button opens a wide shared dialog (full-screen on phones).
Direct edit and Discuss changes are tabs in the same single-column surface.
Both stay mounted while switching tabs, so an unsaved form and a conversation
draft are retained. This dialog opts into the shared draft hook’s guarded
unmount flush, so closing within its 250ms debounce retains the last input;
a changed session epoch prevents a post-logout flush. The form freezes its original expected revision; polling
cannot silently rebase it. Conversation tools, plan details and optional trials
are folded above the flex-bounded conversation, whose composer stays visible.
Pending-plan confirmation moves into the dialog while it is open, preserving
the same explicit follow action and Project analysis consent. Closing returns
keyboard focus and neither applies a draft nor cancels a running operation.
Status remains a polite live region; Source change confirmation still uses its
existing exact-revision dialog. No new chat engine or route is introduced.

Goal composer draft persistence is an opt-in predicate on the shared draft hook:
recognized secret patterns clear older session storage before another write.
Other conversation consumers keep their existing persistence behavior. Topic
creation keeps only its idempotency key and created id in session storage, never
the topic text. Legacy channel deep links first resolve existing mappings
read-only. Owned source list/detail controls route to topic management. Error
guidance is categorized and localized; budget/credentials/stopped errors do not
suggest blind Agent retries.

## Problem workspace

The Project overview and ⋯ menu label the Inquiry route Problems / 问题推进; there
is no separate Research entry. `problemWorkspace/ProblemAreaPage.tsx`
composes purpose-specific definition/work/Task/Research/closeout/history modules;
it does not add another page-wide orchestrator. Shared controls and theme tokens
are reused. Stage/section navigation preserves browser history without writes.
Legacy Research routes canonicalize via `researchPageDestination` before the
old navigation is removed; records and report object context stay reachable.
See [domain guide](../architecture/INQUIRY_PROBLEM_ENGINE.md#project-local-workspace-p5).

The Problems header link **Monitoring overview / 监测汇总** opens the Project's
Standing research panel at `section=standing`. Old `research?tab=standing` links
resolve there. Budget, source inflow, advice and retry remain reachable without
creating a Thread.

Only settings child pages have a compact, wrapping navigation row within the
main scroller, before the page. It contains only the shared Button link back to
the settings parent, without an additional icon or breadcrumb trail. The three settings
roots have no extra navigation row or Home button.
The mobile row remains available when Global Rail is hidden; desktop and mobile
More use the same settings ownership/highlight rules.

On desktop, the open Room conversation fills its Project Area height, without a
fixed chat height ceiling. Its Room summary and conversation-list heading stay
above a shrinkable, internally scrolling list; the transcript owns its separate
scroller. Long conversation lists do not extend the Area or document. On smaller
screens the stacked navigation keeps a bounded conversation-list scroller.

The desktop Project chat sidecar uses one compact header. The conversation title opens a bounded popover above the transcript, with equal
top and side insets from the sidebar. The second line
shows the Room and the current conversation audience, and the new and close
buttons share the same header. A check mark identifies the current Room and
conversation in the switcher. Hovering the trigger or a row shows the pointer cursor.

Panel conversation setup has its own scroller capped at half the available conversation
height, keeping execution confirmation reachable without pushing the message
composer out of the Project chat sidecar. The composer can also scroll on very
short viewports. Its expanded Runtime & workspace disclosure has a separate bounded
scroller so it cannot consume the whole panel.

Loading: the Project layout's static imports stop at the sidecar shell; its
conversation body (`sidecar/ProjectSidecarConversation.tsx`: composer editor,
message rendering, highlighting) is a separate chunk. From 1280px up it starts
loading when the sidecar module evaluates, otherwise when the panel opens, and
is held in state behind the panel's existing skeleton until both it and the
Room reads are ready — not behind `<Suspense>`, because React holds every
Suspense reveal for 300 ms after any fallback commits. For the same reason the
Project index route renders `ProjectDetailPage` from the layout's outlet context
(the layout already imports it) instead of through a second lazy boundary.
`projectShellBundleBoundary.test.ts` keeps the conversation stack out of the
layout's static import closure.

The iOS PWA entry keeps `viewport-fit=cover` and web-app capability but does not
set the deprecated `apple-mobile-web-app-status-bar-style=black-translucent`.
WebKit recommends removing this key in
https://bugs.webkit.org/show_bug.cgi?id=317153#c2. A matching standalone viewport
report (screen 874, viewport 812, top inset 62, bottom inset 34) is tracked in
https://bugs.webkit.org/show_bug.cgi?id=313800. Keep Shell/navigation safe-area
ownership; do not stretch controls to screen.height or remove the Home indicator
inset to compensate for a region outside the web viewport. Browser emulation
checks layout geometry but cannot establish installed iOS PWA chrome behavior;
verify that separately on the affected phone after deployment.

Below `lg`, an explicitly opened Project Room conversation fills the available
Shell viewport. Shell chrome, Project navigation and the desktop conversation
panels yield to a compact header and a shared Dialog drawer with search, new,
selection and each conversation's [status](agent-attention.md#conversation-status). The drawer stays within its Room and
names its audience; members and the Room list remain reachable. Project attention
and approval controls remain visible outside the transcript. Ordinary Project
pages retain their navigation. Mobile side chat uses the same full-viewport
presentation over its originating page, preserving the mounted file context and
returning directly to it. While the navigation is hidden, its scoped attention
links appear below the side chat header in a scroll area capped at 20dvh.
The side chat does not transfer references through URL parameters.
Desktop columns and desktop PWA remain unchanged.

`conversation/mobile/useMobileConversation` owns the mobile VisualViewport
subscription (resize and scroll), ignoring pinch zoom as keyboard evidence and
cleaning up on exit. Shell owns safe-area padding exactly once. The transcript
retains its existing scroller and subscriptions; responsive changes never mount
a second ConversationSurface. The drawer uses route query history so browser
Back dismisses it; shared Dialog restores focus. No swipe gesture is installed.

Settings diagnostics report actual DOM meta values, both standalone checks,
viewport-unit probes and root/body/Shell geometry and CSS height constraints.
The optional same-origin manifest read is time/size bounded and returns only
allowlisted display modes. No URL, identity, workspace or body text is collected.
The loaded HTML carries a SHA-256 fingerprint of the existing build-inputs
record, also exposed by version.json; build-id suffixes remain random, not Git.
These measurements cannot locate a region outside the installed iOS web viewport
or establish that the affected phone's bottom blank area has disappeared.

Settings → Application version → Layout diagnostics links to the separate
`/viewport-test/index.html` document. It compares fixed/inset positioning with
normal flow at `100dvh` and `100vh`, with the same safe-area ownership and a
clickable bottom marker. It does not change the product Shell or compensate
using screen height. A separate manifest identity/scope (`/viewport-test/`)
allows installing Rainver Test without replacing the existing app icon. The
page registers no worker and uses no product API. The root worker excludes
this path from SPA navigation fallback. Samples (last 12, memory only) reuse
content-free layout diagnostics and exclude test input. Browser viewport
resizing verifies only the probe; actual keyboard, installation and physical
screen coverage require the affected iPhone. Compare launch method, A/B/C,
keyboard dismissal and a screenshot before selecting a production fix.

The probe now starts with C (`100vh` normal flow), following the affected
phone's successful bottom-boundary result. Its short opaque header owns the
top safe inset; the TOP-TEST-2 comparison below controls additional top treatments. The body scroller starts below the header. Both test and readonly
report textareas use an actual 16px focus size, not `1rem` under the 14px root;
pinch zoom remains allowed. Diagnostics add header geometry and focused textarea
font size without its value. These are probe-only changes: neither native
edge-blur removal nor real iPhone keyboard behavior is established by desktop
browser geometry tests.

The authenticated Shell uses Flow B for narrow installed iPhone PWAs, including
Home, Rooms and Settings. The Shell stays in document flow at `100dvh` while
the keyboard is closed. The existing shared geometry follows the unzoomed
visible rectangle for keyboard-sized overlap (>80px). Room, drawer and Project
chat use the same height and keyboard offset. The root marker and CSS variables
are cleared when leaving the Shell or switching to a wide viewport. Native
edge dragging and inner scrolling remain available.

The Shell and mobile conversation surfaces use the system top safe-area inset.
Bottom navigation owns the bottom inset when visible. The conversation Shell
owns it when navigation is hidden. The Room drawer keeps its keyboard-adjusted
insets and dialog focus behavior. Narrow coarse-pointer input retains the 16px
focus guard. Browser geometry checks cover these bounds and keyboard transitions.
Native iPhone behavior requires an installed-device check.

### TOP-TEST-2 comparison probe

The independent viewport-test page now separates top experiments from the bottom
A/B/C layout, which still defaults to C. Its baseline has only safe-area header
padding, with no fixed backing. Other choices add an independent body-portalled
solid safe-area strip, the 11px empty-text surface used by the product candidate,
an explicit extra 16px content clearance, or a sticky safe-area header. These
are controlled experiments, not five production repairs. A high-contrast ruler
and stationary title expose initial top clarity; controls live in the main
scroller so a large control header does not confound the comparison.

The visible revision TOP-TEST-2, running build, content fingerprint and fresh
version.json check distinguish loaded code from the server's current build.
Check failures do not report currency. The existing update/reload mechanism is
reused; selected top/layout and an explicitly switched probe theme stay in a validated URL query (without changing the product theme preference). This document
still registers no worker or product API. A same-server build is not evidence
of device success or the desired deployment branch.

People can mark clear/still-blurred for each scheme. Only five sanitized latest
verdicts, layout/theme/launch context, build and probe revision are retained in
sessionStorage; old-build verdicts are discarded. Test input and geometry samples
are not persisted. Samples still cap at twelve and include selected scheme,
revision, build fingerprint and verdict context for copyable evidence. Storage
failure is visible. Switching is only preliminary: WebKit may retain compositing
state, so confirm via reload and a full PWA quit/relaunch; the page cannot reset
the native shell or prove that native blur has disappeared.

Reuse / Dependency Check: extends the independent Vite probe, existing theme and
Button/Textarea, bounded layout collector and application-version fetch/reload.
No third-party dependency or alternate app updater is needed for this small
comparison surface. Formal Shell/C/input behavior is unchanged by this work.

[Connectors](notifications.md) is available through the account avatar. Project readers manage their own channel preferences from
**Notifications** in the Project's ⋯ menu.


## PhD Opportunities

The Project Opportunities area opens on all saved results, with verified, open
opportunities first and fit used within each verification group. Each filter
shows the number of loaded results it would display.
A horizontal group of status buttons exposes leads and partially verified results, closed or
ineligible positions, and the combined list. Result titles open Project-scoped
details with evidence, official links, and the existing permission-gated
outreach action. Listings and details show when the opportunity was first
saved by a search. Historical links include the batch and zero-based observation
index. The detail validates the ID at that index and passes that same pair to
outreach. Older links without an index still open the first matching observation.

The header provides Search history for readers. Project editors also have the
assistant shortcut, Search directions, and their recurring-search status. History uses a separate
view in the same area. A history card uses its first nonblank criterion as a
single-line title, with the date, result count and outcome below. Project
subpages use the shared icon-only back link, including detail and load-error
states. Existing batch and conversation draft links still
resolve there. A batch shows its result count, outcome and positions before
the collapsible criteria, sources, coverage and recurring-search controls.

### PhD application records

The application detail uses the shared icon back link. The status, upcoming
date and material progress lead the page, followed by deadlines and materials
before related funding and contacts. Progress changes, add-deadline and add-material forms, and application facts
open on demand through disclosures. Application and contact dates use the
shared calendar picker.

The Project Contacts area lets editors merge a duplicate into a contact they
choose. The retained card keeps its identity and details, fills missing email
and affiliation from the duplicate, and keeps both notes, contact histories and
the union of application links. Private and shared contacts cannot be merged
together. Editors can also confirm deletion of a contact with no linked
applications or history. Both commands run through the plugin operation host
as person-only commands, with the existing Project write and row access checks.
The merge uses the existing application and contact locking order and updates
the records in one transaction. The UI uses the shared Button and Select.
