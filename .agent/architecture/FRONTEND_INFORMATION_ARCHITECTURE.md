# Frontend Information Architecture

For presentation and review, follow the [Rainver UI 2.0 design guide](UI_STYLE_GUIDE.md).
[Frontend Layout](../modules/frontend-layout.md) describes how the Shell fits
the viewport. This document covers navigation, scope and page responsibilities.

## 1. Frontend Role

The frontend is the primary command surface for the Rainver product loop. It provides
access to: capture, activity inbox, proposals, runs, tasks, memory, Project Folders, runtime
status, structured Plan execution, Automation scheduling, and the Evolution review loop.

The frontend must respect backend security and access boundaries at all times. Every data
call is made inside `RequireAuth`; the backend enforces space-scoped visibility, and the
frontend must not expose information about objects the user cannot access.
Admin-only modules (`requiresSpaceAdmin` / `requiresInstanceAdmin`) are wrapped at the
route so a direct URL does not mount the page. External hrefs, markdown links, and
avatar `src` values are restricted to `http(s)`. Server-authored in-app hrefs and
`SpaceLink` only accept a same-origin path, resolved through `URL` rather than
judged as text — `/..//evil.example` passes every textual rule and the browser
then collapses it to `//evil.example`.

Chat markdown never loads an external image. One `safeStreamdownProps` config
is spread by every renderer: its `img` component renders a cross-origin source
as an ordinary link — domain visible, full URL on hover, new tab — rather than
an `<img>` the browser fetches with no click (D5); its `urlTransform` blanks a
`src` that is neither same-origin nor `http(s)`; and its sanitize schema drops
`<source>`, because a `<picture>`'s external `srcset` fetches without passing
through either of the other two. Raw `<img>` HTML arrives at the same component,
since Streamdown's pipeline parses HTML into real elements before rendering.
An image the instance serves
itself still renders inline, and an in-app markdown link is a working
destination rather than a confirmation dialog.

The Tiptap reading core takes the same decision through an explicit
`remoteImages` flag, off unless the caller opts in — passed from the page, not
decided at `ReaderWorkspace`, which renders both captured articles and
model-authored research reports. A Library summary, a digest and a research
report do not opt in; the captured-article page does, because its images are
part of the article the person chose to read. That is also why the production
CSP's `img-src` allows `https:` — it cannot be the layer that decides while one
surface legitimately needs third-party images, so the renderer is.

Logout clears authenticated browser leftovers against a list of what to **keep**
— appearance and layout — rather than a list of what to delete, so a new
content key is cleared by default instead of retained until somebody remembers
it. It also deletes the API cache and tells this browser's other tabs, which
would otherwise keep a rendered page full of the previous person's content. The
API cache is deleted at boot as well, because one written by an older build
outlives the code that stopped writing it. API keys are not persisted.

Detail and review panels distinguish an unavailable read from an empty result. An
Outputs drawer whose read fails says so and offers Retry; only a successful empty read says
the work left nothing. Evolution Inbox also preserves historical
bundle ownership for released members so they cannot be selected into a new bundle when the
database uniqueness rule still owns that proposal's history.

Workflow-save previews are cleared when preview starts, when preview inputs change, and when
preview fails; a response is accepted only when its generation and normalized name/description
snapshot still match the current dialog, so Save always requires a successful preview for the
current work and input.

The frontend owns presentation locale. `apps/web/src/i18n/` uses `react-i18next`
with bundled English and Simplified Chinese resources, English as the default
and fallback, and a browser-local `rainver:locale` choice that survives logout.
Settings and public authentication pages expose the switch. Translated today:
the Shell, navigation, Space switcher, Home, quick capture, Settings, public
authentication, account security, Evolution, conversations (preflight,
composer, turns, discussions, run controls, session config, retrieval switch),
the Agent chat panel, Sessions, Publications, Prompts, Skills, Plugins,
Project Files and Folder settings, Network Profiles, the Job Queue, Activity
(queue, detail, inbox), the Knowledge notes tree and overview, focus areas,
digests and daily reports, Token Usage, Memories (including maintenance scans),
the provider card and its model fields, the information digest view, the error
boundary, role gates, and the shared
dialog, date picker, pagination, graph, editor and one-time link components.
Other module copy is migrated by its owning page. Add page dictionaries under
`apps/web/src/i18n/` with matching English and Chinese keys, then register them
in `resources.ts` and render through `useAppTranslation`. `index.ts` initializes
i18next with only the sign-in subset (`BOOT_TRANSLATIONS`: the public pages, the
error and update panels, the language switch and the viewport probe), and the
signed-in app loads the active locale dictionary in parallel with its route chunk before rendering. Switching languages loads the selected dictionary once. The assistant launcher mounts its panel chunk on first open. The Conversations list, Task detail and the Project overview load the conversation renderer, the message editor, plugin slots and code highlighting only when one is shown; Conversations fetches the first two when idle. The remaining first-load order is in [Product Shell](../modules/product-shell.md#first-load).
A string a boot surface renders belongs in `en.ts`/`zh-CN.ts`, `publicAuth.*` or
`coreUi.*`; `i18nBootResources.test.ts` checks that those surfaces' keys resolve
in the subset and that each subset group equals the full set's; code outside components
(utilities, class components' helpers, async callbacks) uses the same `i18n`
instance's `t`, never a second translation state. Plurals use i18next's
`_one`/`_other` keys with `count`; English plurals are never concatenated. The
catalog test checks registered keys and interpolation placeholders across both
languages.
Dates, numbers, sizes and relative times go through `apps/web/src/i18n/format.ts`
(`formatDateTime`, `formatDate`, `formatTime`, `formatDateParts`,
`formatCalendarDay`, `formatNumber`, `formatRelativeTime`, `formatBytes`), which
read the current locale from the one instance. A value that belongs to a business
day passes that day's time zone (or, for a stored calendar day, uses
`formatCalendarDay`), so a locale change rewords a date but never moves a digest
or capture to another day. Formatters are built once per locale and options,
because building one costs far more than using it; a moment without a named zone
is still written on the reader's clock as it stands, so a changed time zone needs
no reload. The Diary package view reads the locale the host's i18n
sets on the document and keeps its own message table.
Locale changes do not alter route identifiers, API contracts, server-authored
data, or authorization. User-authored and server-authored text, and protocol
codes shown as values, are displayed as they are; the UI words a server reason
from its code. A proposal whose title the server composes from facts carries
those facts as `title_parts` (today: `evolvable_asset_version_promote`), and
`modules/memory/proposalTitle.ts` words that title in the reader's language on
every proposal list, detail, Today and Evolution bundle view. Proposals without
`title_parts`, including older proposals of the same type, show their stored title.

The frontend should guide users through the product loop rather than act as an app gallery.
The goal is a working system the user interacts with daily — not a navigation menu of features.

---

## 2. Dogfooding Loop

The primary product loop:

```
capture
  → activity inbox
  → activity detail / consolidate
  → generated proposals
  → proposal review (accept / reject)
  → accepted memory / task / code result
  → continue working
```

All frontend modules are oriented around this loop. Home is the entry point. Activity Inbox
is the processing queue. Proposals is the review and acceptance surface. Memory, Tasks, and
Artifacts are the outputs.

---

## 3. Home and Space Scope Model

There are exactly two route scopes (`routeScopeForPath` in `src/core/navigation.tsx`).
A list route also exists without the Space prefix, where it is that list over
every Space the person belongs to:

| Scope | Routes | Data source | Write target |
|---|---|---|---|
| `home` | `/`, `/home`, `/agent-work`, `/my-notes`, and neutral system surfaces (`/settings`) | user-level `/me/*` aggregates; Conversations accepts independently authorized source filters | personal-inbox capture targets **Personal Space**; Conversation commands target their explicit source Space |
| all Spaces | the list routes of `isAllSpacesPath` (`src/core/spacePath.ts`): `/activity`, `/proposals`, `/memory`, `/projects`, `/tasks`, `/calendar`, `/automations`, `/library/**` lists, `/knowledge` and its sections, `/sessions`, `/plans`, `/artifacts`, `/publications` | `/me/lists/:list`, `/me/reading` and `/me/notes`; Projects, Calendar, Automations, Shared content and daily editions ask the one-Space read of each membership | the row's own Space; a create or run first names its Space, except the fixed personal destinations below |
| `space` | `/spaces/:spaceId/*` (`…/today`, `…/activity`, `…/knowledge`, …) | space-scoped APIs bound to the URL's `:spaceId` | Project entry points create shared Project content; creation without Project context targets Personal Space privately |

**The active Space lives in the URL.** Space-scoped routes are `/spaces/:spaceId/<module>`;
`activeSpaceId` is **derived from the route params** (`useMatch('/spaces/:spaceId/*')` in
`SpaceContext`), never from local/`localStorage` state. This makes Space a first-class,
deep-linkable, per-tab dimension and removes cross-tab interference. There is no imperative
"set active space" — to switch Space you navigate to its URL. `preferredSpaceId`
(active → last visited → default → personal) is the Space targeted when a user-scoped surface
links to an in-space page that names no Space of its own. It never decides what an all-Spaces page
shows, counts or writes to. `SpaceContext` does not persist an active Space or write destination;
its last-visited fallback is in-memory for the current app session. Logical in-space paths are
composed with `spacePath()` / `useSpaceNavigate` /
`SpaceLink` (`src/core/spaceNav.tsx`); the API client's space header is synced from the URL
before page effects run. Navigation that can render with no Space known (the global rail, mobile
tabs, scene navigation and My Agents' header, on a cold start before `/me/spaces` answers or for a
person with no active Space) composes with `spaceHref()`, which gives an in-space path no href,
and renders it through `NavLinkOrInert` as visible but inert, never as an unscoped link that lands
on Home.

Rules enforced by the frontend:

- **Home is user-scoped, not a Space.** `/home` shows the cross-space command center and is
  **never** filtered by the active Space. `activeSpaceId` is null on Home and only governs
  `/spaces/:spaceId/*` routes.
- **All spaces is a view.** The Shell switcher offers it alongside real
  memberships. Every list has it at its own address without a Space prefix;
  Conversations, Information and My Agents are personal pages narrowed by
  `?space=`. Navigation keeps the scope: from all Spaces the rail, mobile More,
  scene links and Home shortcuts open lists over all Spaces, and inside a Space
  they stay in it (`railHref`, `src/core/navigationScope.ts`). The switcher
  opens the same list in the other scope and keeps the filters that mean the
  same everywhere (`spaceSwitchHref`); an object page leads to its list, and a
  route without a list to that Space's Today page. List addresses and explicit
  filters determine the browsing scope.
- **Opening an object preserves the browsing scope.** `useBrowsingSpace` in
  `src/core/browsingSpace.ts` carries the scope through in-app detail links and
  tabs. When it differs from the URL's default, the browser history entry
  records it for this account and location key so reload, Back and Forward
  can restore it. A fresh detail URL starts in its owning Space. The Shell
  uses the browsing scope for navigation and review counts. Implicit list
  links use it too. Explicit targets, object reads, writes and membership
  checks still use the named Space.
- **Rows belong to their Space.** On an all-Spaces page each row shows
  `SpaceBadge`, opens at `/spaces/:spaceId/…` and is changed with that Space
  named in the request. `useSpaceLabel` tells Spaces of one name apart by type
  and, if needed, by the end of their ids. Creating and running ask for the
  Space first (`CreateInSpace`, `TargetSpaceSelect`, `InChosenSpace` in
  `src/components/AllSpaces.tsx`); whether the person may is decided by
  that Space's own command, as on the Space's own page.
  The exceptions are the fixed personal destinations, which say so: context-free
  Tasks, private Notes and quick capture go to the Personal Space.
- **An incomplete list says so.** `PartialSpacesNotice` names each Space that
  could not be read, with a retry, and its rows and counts are left out whole. A
  Space that refuses the person is not named. The list fails only when no Space
  answered. Recent conversations are read Space by Space: the same notice names one that
  failed, but the rows of its last read stay, as possibly out of date. A Board chosen on `/tasks` waits for the memberships; if its Space is
  no longer among them it stays chosen as unavailable, with no Tasks, until the
  person picks another or All boards.
- **Pages of one Space ask which.** Settings, Skills, Roles, Source settings,
  Command Center and other pages in `isSpaceOnlyPath` have no all-Spaces page.
  From outside a Space they open in the only Space that offers them, or at
  `/choose-space?to=…`, which lists those Spaces.
- **Personal Space is a real data container, not the cross-space overview.** It uses the same
  Space UI as any other Space and does not aggregate other spaces.
- **Capture is one affordance with several destinations.** A single floating
  composer serves every page and posts to `POST /api/v1/captures`. The
  `/capture` page is a separate full-page surface for the personal inbox only —
  it carries the file-upload and voice affordances the composer does not and
  posts to `POST /api/v1/activity`; it offers no destination choice. Outside a
  Project the only destination is the personal inbox, which lands in the user's
  Personal Space regardless of the Space being browsed. Inside a Project it
  offers four: marginalia on the Area's declared object, Project marginalia,
  Project raw material, and the personal inbox. The destination and its
  consequence are shown on one line before anything is typed
  (`→ marginalia on H3 · only you`), and the default is inferred from *where the
  text came from* — a paste event or a URL defaults to Project raw material,
  hand-typed text to marginalia. The default is never remembered across
  captures (ADR 0013 decision 2). In a single-member Space the "only you / team
  visible" half of each line is dropped; what is stored is identical.
- **Creation has no per-module visibility picker.** Acting inside a Project is
  the sharing decision; acting without Project context creates privately in
  Personal Space. Existing content uses the single access ladder **Only me →
  In this project → Whole Space**, with Selected people as a separate explicit
  share.

### Home (`/home`) — user-level Today Command Center

Prioritizes, all cross-space with source-Space badges:
- **Needs attention** — pending proposals, assigned tasks, failed runs.
- **Review packets** — pending proposals grouped/labelled by source Space; opening enters the
  owning Space.
- **Continue working** — recent runs and participation across spaces.
- **Suggested actions** — derived from the real aggregate (never fabricated).
- **Recent timeline** — cross-space pointers.
- **Right panel** — pending review, active runs, your tasks (useful empty states).

There is **no module gallery** on Home.

Home should remain a thin UI over backend aggregate read models. Cross-space
Home data comes from `/api/v1/me/*`; space Today data comes from
`/api/v1/home/summary`. When Home needs another count, queue, or rollup, add or
extend a backend read model instead of reconstructing proposal/activity/runtime
logic by calling every domain API separately from the browser.
Its `job_queue_status.retryable` counts Jobs awaiting an automatic retry that
is due now (`JOB_RETRY_DUE_SQL` in the jobs repository: pending after a spent
attempt, attempts left, not a started source dispatch); exhausted `failed`
Jobs are counted only as `failed`, since nothing retries them.

`suggested_actions` there lists only what a person can do. A Job that retries by
itself is reported in `job_queue_status`, never as a suggestion.

### Conversations (`/agent-work`) — user-level workbench

`registry.ts` registers a personal module under RequireAuth without a Space-prefixed
alias. Global Rail, mobile navigation and Home link to it and display the
account-keyed Shell provider's needs-you/unread-work counts
([when unread counts](../modules/agent-attention.md#when-unread-is-prompted)). Filters use source
Space/Project locally (the Project is chosen by name and applied as its exact
id) and never switch URL active Space or global reminder scope.
The pinned assistant uses the account-only API. Recent combines the authorized
Room and direct directories on demand, each Space as soon as it answers. The For me view retains the original
work filters. The list uses server identity/groups/counts/cursors; a selected detail embeds the
existing scoped Room/direct surface or Turn/Run controls. Refresh/offline keeps
content, draft and focus; denied access removes protected content. The Shell
aggregate stream owns no per-Run content, sender or execution lifecycle. Sound and
system notifications default off and require explicit enablement; browser delivery
and its limits are in [Agent Attention](../modules/agent-attention.md).

### Space Today (`/spaces/:spaceId/today`) — space-scoped dashboard

Mirrors Home's structure but limited to the active Space (`homeApi.summary`): today stats, the
product-loop strip (recent runs / open tasks / pending proposals), pending review with quick
accept/reject, sources, projects, providers, runtime, recent. A quick decision
disables both actions for its proposal until the decision flow settles and stays
bound to the Space where it started. The summary shows a loading status and
a retryable read error, with summary cards derived only from a successful read.
Source attention counts readable connections with at least one due, runnable channel scan
and extraction failures in the past 24 hours, using completion time when available
and excluding material-processing cancellations. Extraction counts follow the
Sources job list’s read permissions. Evidence counts follow the Sources evidence
list’s row and provenance read checks.
The active project card and recent sessions have independent loading and retry
states. Recent sessions and their retry remain available if the summary fails,
and recent artifacts remain visible if the session read fails. The Recent card
shows an empty result only after both reads succeed. Today requests
`recent_artifacts=reports` on `/api/v1/home/summary` to select the latest three
readable summaries and daily reports before applying the limit. Other summary
requests retain the default list of ten recent readable artifacts. Browsing this page
does not make its Space a write target; only an explicit Project context does.

---

## 3a. Navigation Model

Two stable tiers plus per-scene context (`src/core/navigation.tsx`, `src/components/shell/`):

- **Global Rail** (`RAIL_GROUPS`) — Home, Conversations and Inbox / Projects,
  Tasks, Calendar and Automations / Information, Reading and Knowledge. The collapsible
  rail scrolls above the Agents and account footer menus. A bare
  `/spaces/:spaceId` still lands on Command Center.
- **Mobile bottom navigation** — four editable shortcuts (initially Home,
  Chats, Inbox and Projects) plus fixed More. More includes overflow,
  the Inbox and Information secondary links (Review, Source settings) and the Agents destinations. It
  highlights only for a reachable destination in its list with no selected shortcut.
  The account and settings menu is in the header. See the
  [Shell guide](../modules/product-shell.md#current-navigation) for the
  permission and shortcut rules.
- **Scene Sidebar** (`SCENES`) — second-level navigation for the current scene, changes by
  scene (Inbox / Information / Reading / Review / Agents / Artifacts). Collapsible; when collapsed the expand
  handle is shown in the main header next to the scene title (e.g. "☰ Agents"). Home needs no
  scene sidebar. On mobile it becomes a horizontal tab strip. Filter scenes (Inbox)
  drive a single API-backed query parameter and can link to a sibling route such
  as Review. Information links Source settings; Reading is a rail entry with its
  own sidebar, because an entry whose page belongs to another scene replaces the
  whole sidebar when it opens. Review links the real
  `Proposals` and `Memory` surfaces; proposal-type filters (All / Memory / Knowledge / Code /
  Tasks) live inside the Proposals page because they are filters, not routes.
- **Knowledge has no scene.** It switches sub-areas via a lightweight in-header breadcrumb
  switcher (`Knowledge / Notes ▼`, `KnowledgeSectionHeader`) so each section owns its own
  layout — notably the backend-driven Notes collection tree, which would collide with a
  persistent section sidebar or tab strip. The Notes tree is local to the Notes section
  and is never a global nav tier; PARA is only the default initialization template.
  `Domains` (`/knowledge/domains`, focus areas) is one of these sections.
  The app's groupings are functional — capture, knowledge, agents, dev — and a
  focus area is a life-area grouping. The placement is not a claim that a focus
  area is knowledge. Domains is not in `KNOWLEDGE_WORKSPACE_SECTIONS`, so
  `/knowledge` does not reopen it by default.
- **Right Inspector** — scene/object-specific and owned by individual pages, never an
  app-level feature menu.

Rail and scene destinations use URL paths and query parameters. Individual pages
read parameters such as `?open=` and `?draft=` and may use `location.state` for
transient history-entry context. There is no mixed sidebar and no personal-as-Space switcher.

---

## 3b. Interaction State And Refresh Policy

Frontend pages must preserve the user's local navigation context while mutations complete.

- Route-level, detail-page, settings-page, and sidebar tabs must be controlled (`value` +
  `onValueChange`), not `defaultValue`, unless the component is truly static and never
  remounts after data changes.
- A save/create/run action must not reset the active tab, selected panel, open advanced
  section, or current filter. Reset local UI state only when the entity id, route scope, or
  explicit user action changes.
- Prefer local state updates from mutation responses (`setItem`, `upsert`, append/prepend
  returned rows) over full `load()` reloads. Use a background refresh only for secondary
  read models that the mutation response cannot provide.
- Initial skeleton/loading states are for first load or route/entity changes. Refresh buttons
  and post-mutation reloads should keep existing content visible and show only local busy
  indicators.
- Tests for tabbed/detail/settings pages should cover the common regression: perform a
  mutation from a non-default tab and assert the active tab remains selected and the page does
  not re-run the full initial load unless that is intentionally required.

### Module-scoped refresh invariant

The frontend uses minimum-scope refresh as a product invariant, not only as a performance
optimization. A mutation must update the smallest data module that it can affect and must not
re-run a page-level aggregate loader as a shortcut.

- A mutation response is the first source for the updated entity: upsert it into local state,
  remove it locally when the response is terminal, and update only the affected collection.
- When a response cannot contain the complete read model, refresh the owning module only — for
  example, Project Research refreshes operations/workflows/checkpoints/artifacts, Project Sources
  refreshes bindings/health/items/corpus, and Project Folder linking refreshes Project Folder
  links and the Project Folder summary.
- Unrelated page data such as activities, memory, providers, agents, Project Folders, and other
  project summaries must not be re-requested after a mutation unless that mutation explicitly
  changes that data.
- `loadAll`/page-level loaders are reserved for first load, route/entity/space changes, or an
  explicitly requested full refresh. They must not be used as the default mutation callback.
- Background polling follows the same boundary: poll the active module's operation/read model,
  preserve existing content, and never toggle the page's initial loading state.
- New mutation callbacks should identify their affected module in their name and contract (for
  example `refreshProjectSources` or `refreshResearchState`) so a later caller cannot silently
  widen the refresh scope.

---

## 4. Module Visibility Policy

The fixed rail selects the main destinations. Secondary routes are reached from
scenes, settings, the account menu, and their owning pages. Enabled manifest
entries are linked under the account avatar.

The [PhD application Project layout](OFFICIAL_OPTIONAL_MODULES.md#phd-application-package)
is a dedicated exception within Project navigation. While the selected layout is
effectively bound, it surfaces the application workflow, Supervisors, Materials
and Updates. Materials is the daily browser for Notes and Files and links to
workspace management. Existing Notes and Files & Code URLs still work.
Inquiry, Sources/Reading and Decisions remain reachable through their existing
URLs and contextual links. Other Projects use standard navigation.

The Projects index opens in the current Space from a scoped view or a direct
Space link. From All spaces it opens the existing grouped list via `?scope=all`.
Both views use the same cards and status filter. The aggregate uses the
existing per-Space list and only opens Projects the viewer can read. Project
creation is available in the current-Space view. Inside a Project the Shell
header names the owning Space.

Unimplemented modules must not appear as clickable primary modules. Modules are hidden using
`enabled: false, visible: false` in the frontend module registry
(`apps/web/src/modules/registry.ts`). A module with backend prerequisites not yet met must
not be navigable.

**Current module visibility state:**

| Module | Status | Notes |
|---|---|---|
| Capture | Enabled | Functional |
| Activity Inbox | Enabled | Functional |
| Sessions | Enabled | Functional |
| Tasks | Enabled | Functional; New Task is a compact natural-language form with a few routing selectors and server-applied execution defaults. Task Detail keeps generated acceptance criteria, required outputs, policy, and metadata out of manual JSON inputs; advanced execution limits are collapsed and editable when needed. |
| Single Runs | No page | One execution has no list, page or navigation entry. `/runs` opens Conversations and `/runs/:id` leads to the owning Task or conversation, or shows the work itself ([Agent Attention](../modules/agent-attention.md#product-surface-whole-work-not-executions)). |
| Proposals | Enabled | Functional |
| Artifacts | Enabled | Functional. A stored file opens in the page at `/artifacts/:id` (PDF, picture, sound, video, text), and one still uploading at `/artifacts/uploads/:uploadId` ([Artifacts](ARTIFACTS.md#project-document-originals)). |
| Shared Content | Enabled | Space-scoped targeted publication inbox/outbox at `/publications`. Lists are scoped to the current tab and offer retry on read failure. Import creates an independent private copy. |
| Memory | Enabled | Functional |
| Job Queue | Enabled (instance admin) | Infrastructure diagnostics at `/jobs`, with raw attempts, results and errors. Product pages never send people there; Sources and Proposals state progress in place. |
| Files & Code | Enabled | Part of the Project's **Materials** tab: Project Folder browser/editor at `/projects/:projectId/files` (one sidebar whose location selector also leads to Reading, the shared materials search, CodeMirror file editing, Git status/diff, contextual draft recovery, and Restore as draft history). The selected file's `Current file` bar exists only in this Area and feeds saved/draft metadata to the next Project Conversation send; it is not a global attachment surface. Preferred remote Locations have server/daemon live read/write channels; offline, unknown-location, and not-owned states are explicit. Agent code changes still use code-patch Proposals; human Save to Folder is the only direct canonical file write. |
| Project Folder Settings | Enabled | Per-Project-Folder settings page at `/projects/:projectId/folders/:folderId`, including a Snapshot settings section that overrides `snapshot_retention_days` / `snapshot_max_count` for that Folder |
| Snapshot Rollback Defaults | Enabled | Space-admin-only section on Space Settings (`/space-settings`) configuring the space-wide `snapshot_retention_days_default` / `snapshot_max_count_default` that Project Folders inherit absent a per-Folder override |
| Retrieval Settings | Enabled | Space-scoped UI for the `retrieval.space.settings` scoped setting and retrieval `provider_task_policies` (`/retrieval-settings`); members can view retrieval models, while owner/admin users can edit default search mode, retrieval embedding dimensions/models, native rerank model, rerank/rewrite availability, rewrite/cache/trace defaults, and default result budget. Query rewrite, rerank, and synthesis prompt editing links to Prompt Library rather than duplicating prompt controls here. On first load, the settings form appears after the required Space settings read succeeds and the optional reads settle. If the required read fails, loading ends with an error toast and a persistent **Retrieval settings unavailable** card. The card directs users to reload the page to retry and has no retry button. Optional reads fall back to empty data on failure. Metadata and task-policy failures show error toasts, while the calibration artifact list falls back silently. |
| Settings | Enabled | Functional |
| Command Center | Enabled | `/command-center`; pairs and manages execution environments, as a flat environment list beside one Host's detail (`?host=`), with the built-in sandbox first and no inferred physical-machine grouping: installing, logging in and rolling back each host's CLI copies, and its ordinary CLI tools with the person's own tool account; where a bare `/spaces/:spaceId` URL lands (the Space switcher opens Today) |
| Ask Space | Enabled | `/ask-space`; one cited, gap-aware question across Knowledge, Memory, and Project summaries. Requests and follow-ups target the initiating Space. Back from a result restores the question, filters and completed answer for that history entry from tab memory. Session cleanup drops these entries. |
| Context Health | Enabled | `/context-ops`; retrieval health, diagnostics, maintenance, feedback, and memory provenance aggregates |
| Daily Report | Enabled | `/daily-report`; generates a structured daily report from captures; experience and memory proposals require review |
| Optional Modules | Enabled (space admin) | `/plugins`; official optional module control plane |
| Network | Enabled (space admin, not in navigation) | `/network-profiles`, reached from Space Settings |
| Diary | Operation package (manifest `navigation` entry) | `/plugins/diary/journal`, mounted through `PluginSlot`; shown when enabled for the person |
| Finance | Official plugin | `/finance`; static default `enabled: false, visible: true`, overlaid at runtime by `GET /api/v1/me/plugins/effective` |
| Skills | Enabled | `/skills` in the Agents scene; imported Skill package review, scoped bindings and selection |
| Prompt Library | Enabled | Space-admin prompt control plane at `/prompts`; lists prompt assets and versions, previews/evaluates immutable prompt versions, manages staging/production deployment refs, supports proposal-backed production promotion and rollback, and shows distinct prompt sets plus read-only workflow/capability usage context for auto research assets. Role prompts are maintained with their Role definitions. |
| Agent Plans | Enabled | `/plans` is a read/review surface for Agent-generated Plans. Plan creation and revision start from Task Detail's Ask Agent to plan action; Plan Detail shows Source Task, review Proposal, Execute, Reconcile, versions, Plan Nodes, node Runs, and root Run. No raw-definition or New Plan form exists. |
| Automations | Enabled | Space-scoped manual/scheduled Automation surface at `/automations`, and one Project's own at `/projects/:projectId/automations` ([scope](../modules/automations.md#automation-center-adr-0040)); supports agent runs, maintenance targets, and fixed Workflow targets with pin/follow resolution, version selection, input JSON, Run now, Pause/Resume, Archive, recent Workflow Executions, node progress, checkpoints, and root Run links. Scheduled Workflow targets are pinned. |
| Evolution | Enabled | `/evolution`; manages candidate asset versions, draft editing, direct candidate/testing transitions, Evaluation Cases, queued evaluations over existing candidate Runs, evaluation evidence, and proposal-backed Promotion. |
| Evolution Inbox | Enabled | `/evolution/inbox`; consolidates signals, all visible pending proposal evidence (including ordinary memory/code/workflow proposals), evolution bundles, evaluation evidence, and standard approval actions. Bundle decisions remain server-governed and the UI never applies proposals directly. |
| Providers | Enabled | Functional; provider cards and create/edit forms show capability labels for Chat, Embeddings, and Native rerank, and creation is split into chat-provider, embedding-provider, and rerank-provider flows so retrieval-only providers are not confused with ordinary chat providers |
| Token Usage | Enabled | Reached from personal Settings (`/settings` → Usage card) at `/usage`, visible to every active member — not a primary rail destination, since it is a lower-frequency review surface and Space Settings is admin-gated and would hide it from ordinary members. Defaults to `Mine` and supports `Shared in space` and `All visible`; all server aggregations are permission-filtered before grouping. The dashboard shows model token usage, estimated cost, accuracy, platform attribution, sessions, dimensions, a read-only projected total, and private local CLI history imports without exposing prompt or completion content. |
| Agents | Enabled | The rail opens user-scoped **My Agents** at `/my-agents` (every Agent the person reads or a Room lets them use, across Spaces, filtered by management and source; each entry opens its detail, direct chat, Rooms or plugin page in its own Space, see [agents](../modules/agents.md), "My Agents"); an in-Space `/agents` index redirects there. Space-scoped Agent detail/edit surfaces stay at `/agents/:id`, editable only where the viewer manages the Agent; direct creation can optionally bind an Agent to a paired Host Project Location or a per-Agent managed workspace through the shared host execution picker, so a Project is optional for managed execution. Agent catalog/detail/direct chat show Host and managed-vs-Location mode, host offline/owner-only state, owner-only Reset context, and restore of an archived managed workspace on the first direct turn. Host-bound profiles keep server/provider runtime choices separate from the host's own login. |
| Project Agents | Enabled (view of the Project's Chat tab) | `/projects/:projectId/agents` lists the Agents this Project works with (`project_agent_links`, see [PROJECTS](PROJECTS.md#project-agents)) — separate from Room rosters. **Add existing Agent** is the primary action (server search and paging); **Create new Agent** returns here for a one-click add. Cards marked `room_only` show **Open Room**. Other cards show **Use in this Project** (a direct conversation placed in the Project at `/projects/:projectId/agents/:agentId/chat`, in no Room), disabled when the Agent status is not `active`. Other actions include **Add to Room** (a chosen Room), **Configure** and **Work history**. Adding to the Project joins no Room. |
| Rooms | Enabled (view of the Project's Chat tab) | `/projects/:projectId/rooms` is the Project's **Rooms** entry ([ADR 0018](../decisions/0018-room-as-visibility-boundary.md) decision 2): an index of the Rooms the viewer is a member of (name, who can see it, people/Agent counts, Open and Members), each Room's conversation list with a **Conversations \| Members** switch (it never jumps into the newest conversation), and the conversation itself, which names its Room, links back to its list and separates members (who can see) from per-message recipients (who answers). Direct `?room=&conversation=` links still open the conversation; the sidecar's "Open in Room" link lands on the conversation being read. There is no cross-Project Rooms index, and a limited Room the viewer is not in is never listed or counted. A Room owns human and Agent rosters plus multiple durable Conversations; each Conversation has one explicit execution preflight that pins its Host, CLI installation, and Primary Workspace, and may carry same-Host Folder attachments with read/write access. Its roster can create a host-bound specialist through the shared Server → Host → Location → adapter → installation picker; such rows show `on <host> · owner-only`, offline state, and an owner-only Reset context action. Each human message executes under that speaker's retrieval identity and the Conversation's pinned Agent runtime bindings, opens one auditable collaboration task, supports direct `@agent` segmentation or manager coordination, and shows paged history plus each Agent's turn as the Agent speaking — one bubble in whichever of its four states it is in (working, blocked, done, failed), with the work folding above the reply once it finishes. Nothing about a Run appears under the person's message, and completed turns have no trailing Run action; only a blocked turn links to the approval or decision it needs. See [`CONVERSATION.md`](CONVERSATION.md). `/agent-groups` remains the backend task/audit authority, not a second conversation UI. There is no separate Project Chat *route*: a collapsible sidecar (one open/close toggle) is mounted beside every Area of the Project shell. It opens on the Project's **mainline** Room (every Project member belongs to it; opening the Project enrols a member who joined later), or on another of the viewer's Rooms chosen in its switcher (remembered per Project; a Room they can no longer read falls back to the mainline). The switcher (`sidecar/SidecarNavigator.tsx`) has two fixed tabs, **Conversations** (the current Room's, the default) and **Rooms**, each with search and a scrolling list. Choosing a Room restores the last conversation the viewer opened there if they can still read it, and **New** always opens a draft in the current Room and closes the switcher. On a phone the switcher is reached from the conversation menu and carries its own **Back to the conversation**. The conversation's actual audience (`RoomConversation.audience`, [ADR 0018](../decisions/0018-room-as-visibility-boundary.md#6-conversation-history-on-room-join)) is always shown under the switcher. Another Project surface may open the panel on a named Room (`sidecar/projectChatOpen.ts`, `openProjectChat`); opening creates nothing, and naming the Room already shown reads it again. The panel renders that Room's own conversation, not a private one, so discussing what you are looking at never means leaving it — including each turn's proposals as Accept/Reject cards that continue the conversation in place, so a decision never means leaving the Project for the Review page. Every Project is created with its mainline Room ([ADR 0018](../decisions/0018-room-as-visibility-boundary.md) decision 4), and a Project nobody has spoken in offers an explicit **New conversation** setup action: the draft shows Agent, Host, CLI, Primary Workspace, and attachments beside the composer; the first message is blocked until that context is initialized, so no Host or workspace switches implicitly. It is suppressed on `/projects/:projectId/rooms`, which is already the Room. The sidecar is open on first arrival where it sits beside the page (≥ `lg`; narrower viewports keep a button, since there it overlays) and its open state and chosen Room are then remembered per Project, its selected conversation per Room, its width per browser (a drag handle on its left edge, keyboard-adjustable, bounded 288–640px); at `lg` it is stuck to the top of the shell's scroll container at that container's measured height, so the message list scrolls inside it and never lengthens the page. The sidecar and full Room page pass Room-specific context into the same `ConversationSurface` (`modules/conversation/`); that module owns transcript, composer, execution preflight and turn rendering, while Room owns audience, roster and routing. Agent and notebook surfaces reuse the same `ConversationView`/`ConversationTurn` primitives. There is no default-Assistant chat entry. |
| **Home** (user-scoped) | Enabled | Cross-space command center at `/home`; **not** a Space, not in the switcher |

Managed host workspaces are surfaced consistently across the Agents and Rooms rows: the UI names the managed-vs-Location mode, reports offline/owner-only host state, and keeps restore opt-in for archived per-container workspaces.
| **Today** (Space) | Enabled | Space-scoped dashboard at `/spaces/:spaceId/today` for the active Space |
| **Inbox** (Activity) | Enabled | Capture inputs (rail label "Inbox"; route `/activity`) |
| **Reading (Library module)** | Enabled | Space-local My reading at `/library/reading`, default cross-day pending; read/all views use the same typed server projection. Project opt-in adds only authorized formal recommendations. Daily editions stay at `/library/digests?date=`; By type preserves `/library/items` and its soft type routes. Original briefing and shared Reader deep links remain supported. |
| **Sources** | Enabled (no Global Rail item) | Space-scoped information stream control plane at `/sources`, reached from the Information Center ("Manage Sources and accounts"), Project Reading and deep links since the personal Information Center replaced its rail entry ([information-center](../modules/information-center.md)); owns RSS/Atom/web page connections, owner/visibility metadata, opt-in delivery subscriptions, source-level health, scan state, and source governance. Pending source recommendations show source metadata and Follow/Dismiss/Mute actions without exposing the item stream until the user follows. Project item feeds do not live here. |
| **Project Sources** | Enabled | The Sources Area at `/projects/:projectId/sources` is the Reading place of the **Materials** tab and consumes the formal unified recommendation queue, with Read and All material views. Its sidebar lists the overview, original materials (newest first), favorites, following, deep readings and information, then the raw captures and Source settings; the location selector above them switches to a Project Folder. `?tab=search&q=` searches reading materials and the file names of every readable Folder, answered place by place. Following settings (`?tab=settings`), all candidates (`?tab=raw`), daily editions (`?tab=digest`) and review are secondary destinations. Its reading tabs also include the person's own **My library** (`?tab=library`) and **All Sources** (`?tab=all_sources`), the Information Center's panels restricted to this Project; `?tab=sources` remains the legacy alias of following settings. Linked-source management under settings binds existing Sources, explicitly shows/selects the extraction profile and per-binding Standing switch, shows health, runs scans/backfills, pauses/removes bindings, and renders newly materialized source items. A direct binding defaults to the registered generic-document profile and Standing off; comparison is an explicit opt-in. It does not own article-level corpus review. |
| **Research page redirects** | Redirect | Focus/setup/standing links reach the problem workspace. Reading/Checklist/Reports/Runs live at `/inquiry/records` with Project-level unbound history. Report object routes retain their IDs and explicit return context. No duplicate Research Focus workbench or mount-time initialization. See [page compatibility](PROJECT_RESEARCH_CALLS.md#problem-workspace-and-page-routing-p5). |
| **Project Shell** | Enabled | Every `/projects/:projectId/*` destination shares one flat row of six tabs under the Shell header, which carries the way back to the Projects, the Project's name and its **⋯** menu: **Overview** (index, called Pulse below), **Chat** (`/conversations`, `/rooms`, `/agents`: three pages with one switch between them, because every readable conversation, the Rooms that decide who reads one, and the Project's Agents are three relations), **Tasks** (`/board`), **Notes**, **Materials** (`/sources` and `/files`) and **Automations** (`/automations`, this Project's own). `projectTabs` in `projectNavigationItems.ts` is the only list; `owns` keeps the right tab current on an old deep link. Updates, Problems and Decisions are not tabs: the end of the overview links them once and the ⋯ menu reaches them from every page (`secondaryAreas`), beside other enabled packages' pages, Members, Runtime settings, Notifications, Shared resources, Project settings and Archive, each by permission. A page has at most one standing sidebar of its own. Every earlier route still works. A package with its own Project layout keeps its groups beside the page and gets the same header; its entries are one row on a phone. All candidates and daily editions remain within the Sources route, Knowledge review and Experiments are views of Inquiry, and Project `/learning` redirects to Pulse. `/operations` redirects to the problem workspace records Runs tab. `/digest` and `/raw` redirect to Sources tabs, `/experiments` to the Inquiry experiments view, and `/knowledge-review` to the Inquiry review candidates tab. `/delivery` redirects to Board. A Project's Task also opens inside the shell at `/projects/:projectId/tasks/:taskId`, rendering the same page as top-level `/tasks/:taskId`. `/projects/:projectId/notes` mounts the shared Notes workspace hoisted to the Project collection, with the same editor/actions as global Notes and Project-scoped notebook chat. Every Area is served by the shell's single floating **Capture** composer: the Project shell declares the Project and an Area that knows what it is currently about declares that object (Inquiry declares its focused Thread; no other Area declares one today), which is what makes the object-marginalia destination reachable. Every destination writes an `activity_record` first; the two marginalia destinations additionally project the text into the caller's own private note in the same transaction. Notes may be shared into another Project by explicit confirmation on placement, shown and revocable from the note's `Shared` status chip. Pulse (the index route) is the Project's front page: quick starts (new chat, add a Task, write a note; the last two only for a writer), what needs this person followed by their own Tasks due today, where they left off, what is in progress, what is coming up, the latest reported updates and the goal (first only while there is none), each section only when there is something to show — and hosts no Area's working surface. It carries no Health field, Autonomy switch, or Pause (nothing writes them), no generated "Next" links (the tabs already lead there), no "Recent activity" (the raw-material queue under another name), and no per-entity summary rows (the Areas list again with counts). Goal edits append an immutable Brief Version and focus edits update Project presentation metadata. Attention is a count on the Overview tab and a list in the Project header on every other page; Pulse renders the same list unfiltered, so the two cannot disagree about whether anything is pending. Every item carries an `attention_class` — `gate` (a decision is blocked on a person), `remainder` (a bounded pipeline offering to spend more), `next_step` (the system's own recorded suggestion) or `uncertain` (the Agent flagged its own doubt) — and Pulse labels and orders by it, because a decision, a spend, a suggestion and a doubt are acted on differently; the server refuses an adapter that emits an item without one rather than let it vanish from a surface that renders only the four. Nothing else belongs there: "confirm what I already did" is an Updates row, and one item per element of a decomposition the person asked for is what teaches a person to stop reading the list ([ADR 0017](../decisions/0017-authorization-by-cost-not-authorship.md) §4). The Updates page shows what an Agent did directly, folds one turn's writes of one kind into a single expandable row, and offers Undo on each row that can be put back. **In progress** is every kind of running work, not only Tasks: the overview carries the Project's unfinished Operations (`in_progress`, the fields `researchOperationDetail`/`researchOperationPercent` read), so a research acquisition screening 873 documents shows its stage and "848/873 materials classified" on the front page — with a percentage and step position beside the bar, so a stage that counts nothing of its own (synthesis) still says how far along it is instead of showing only a spinner — and links straight to that Operation's row — Pulse renders the Area's own sentence rather than a second one, and still fetches nothing an Area owns. There is no setup checklist: Pulse asks for a goal until one is defined, and each Area's empty state offers its own first action. nothing hides or converts another Area's objects; zero-Folder Projects keep every Area reachable. |
| **Inquiry Area / Problems** | Enabled | `/projects/:projectId/inquiry` is the project-local problem workspace: bounded list, definition/boundary/criteria/judgment, server-projected Frame/Plan/Act/Verify/Conclude, explicit select/skip/return/reference, independent round closeout and cognitive history. Task multi-association and bound Research live in the selected problem. Stage navigation writes no progress. Map/Review/Experiments remain sibling legacy views; FINER is optional. See [problem engine](INQUIRY_PROBLEM_ENGINE.md#project-local-workspace-p5). |
| **Experiments** (Inquiry view) | Enabled | `/projects/:projectId/inquiry?view=experiments` (`/experiments` redirects); manages Definitions, immutable protocol Versions, manual and managed comparison Runs, Observations, reviewed Interpretations, and explicit conversion to Inquiry Signals. Managed setup selects an execution-enabled Folder and active Agent by name; the Agent carries the governed runtime profile. The Run list shows recorded observations and marks the primary metric. Terminal reconciliation returns status and parsed metrics to the Experiment Run. The launch contract names the Experiment Run whose outcome reconciliation owns. Manually attached Runs remain eligible for manual completion and observation recording. Parsed observations are written by governed reconciliation, which skips empty values and invalid metric names. |
| **Decisions Area** | Enabled | `/projects/:projectId/decisions`; creates standalone or explicitly Inquiry-linked Decision Cases, shows named Thread references, manages Options, Criteria, trade-off scores, Commitments, and explicit Delivery Tasks. |
| **Learning Area** | Redirect | `/projects/:projectId/learning` redirects to Pulse. `learning` HTTP routes and tables remain; the web client does not call `learningApi`. There is no Space-level Cards UI. |
| **Knowledge candidates** (Inquiry Review tab) | Enabled | `/projects/:projectId/inquiry?view=review&tab=candidates` (`/knowledge-review` redirects); summarizes new source information, selects eligible Notes/Threads/Interpretations and Agents by name for extraction, opens bounded Candidate checkpoints, supports view-all, edit-and-promote, defer/reopen, and dismiss. Canonical Knowledge writes remain proposal-gated. |
| **Board** | Enabled | `/projects/:projectId/board`; the Project's Task surface, over an ACL-filtered server read model (`GET /projects/:id/board`). Lanes are the Project's `board_columns` (a writer configures label, flow `status_key` and optional WIP limit through `PUT /projects/:id/board/columns`) or, absent any, the default flow-status lanes; `cancelled` is archived and `blocked` is an overlay drawn in an `in_progress` lane unless a column maps `blocked`. A card carries who holds it through the responsibility chain, active-run and blocked signals — and nothing else, so it stays scannable. Dragging to Done is refused with `completion_requirements_unmet` when the Task has not met what it declared; the refusal names the reasons and closing anyway records exactly which were skipped. Filters (all / mine / Agent working / needs me) are relative to the viewer the server names. A writer creates a Task from the Board itself (`New Task`, pre-bound to the Project); a viewer sees no such control and no drag handle. WIP limits are shown, never enforced. `/projects/:projectId/delivery` redirects here. |
| **Operations Area** | Redirect | `/projects/:projectId/operations` preserves query context at `/inquiry/records?tab=runs`; no historical Operation is dropped for lacking a Thread. |
| **Review** (Proposals + Memory) | Enabled | Governance area (rail label "Review"; routes `/proposals` and `/memory`). The scene sidebar links real surfaces; proposal-type filters live inside `/proposals`. `/memory` is also where an Agent's own writes are read after the fact ([ADR 0003](../decisions/0003-memory-proposal-flow.md)): filters for written-by-Agent / by-a-person / archived, and `?session=` / `?run=` (the link a paused session's — or a paused single turn's — attention item carries), an `Agent` marker on those rows, and Archive / Restore acting directly on the owner's own entry — one request, no proposal. The detail page's **History** lists every version with the rationale, run and session behind it, which is what makes a write nobody approved beforehand answerable afterwards. |
| **Knowledge** | Enabled | First-level unified module (rail label "Knowledge"; route `/knowledge`). `/knowledge` redirects to the last-used section (default `/knowledge/notes`); `/knowledge/home` is an optional overview hub, never the forced landing. Sub-areas switch via an in-header breadcrumb (no scene sidebar): **Notes** (working-knowledge Area — configurable collection tree + open-note tabs), **Wiki** (canonical, KnowledgeItem-backed, `/knowledge/wiki`), **Sources** (backend source CRUD exists; current frontend is list-only evidence browsing), **Cards**. The note editor's link picker offers every object type that is both linkable and searchable — Note, Wiki, Source, Claim, Question — built from `NOTE_LINK_TARGET_TYPE_VALUES` rather than a hand-maintained array, and guarded by `server/test/noteLinkTargetsGuard.test.ts`. Candidates for the search-backed kinds come from `POST /api/v1/knowledge/search`. `note_links` stays navigational and carries no graph authority. The reverse direction is a "jot a note" action on Research Area reading-list cards: `POST /api/v1/knowledge/notes/jot` creates (or appends to) a note and records the link in one call, and `GET /api/v1/knowledge/objects/:objectId/note-links` answers what notes cite a given object. Jotting is offered only on rows with an `object_id` — a corpus row's `source_item_id` / `evidence_id` targets have no `space_objects` row and cannot be a link endpoint. |
| **Graph** | Enabled | Space-scoped relationship projection at `/graph`; renders the shared `GraphProjection` contract through `apps/web/src/components/graph/`, reads core `/api/v1/graph/*`, persists per-user view state under `scope_key='core:graph'`, `core:graph:<lens_id>`, `project:graph:<project_id>`, or `project:graph:<project_id>:<lens_id>`, and remains read-only over visible `space_objects` / `object_relations`. `?project_id=` narrows the graph to active object-backed Project corpus rows; `?lens_id=academic_citation_v1` applies the academic citation/authorship lens. |
| **Cards** | `enabled: false, visible: false` | Standalone `/cards` hidden. Knowledge › Cards is an empty-state placeholder. Schema exists; no review API. |
| Time | `enabled: true, visible: true, planned: true` | Stub page only, labelled **Planned** (`modules/time/TimePage.tsx`); no backend, nothing recorded |

Do not add a Global Rail item for a module whose backend surface does not exist.

---

## 5. Error and Empty-State Policy

### Authentication

- An API 401 prompts a shared identity check. A confirmed `/me` denial dispatches `auth:required`. During outages protected routes keep their URL and offer retry. See [session recovery](../modules/auth.md#session-verification-and-recovery).
- Per-page auth errors should show "Session expired — sign in again" before redirect.

### 404 / Not Accessible

- 404 for any durable object must render as: **"Not found or not accessible"**
- Do not reveal whether the object exists in another space.
- Do not show raw server error text.
- Show a contextual empty state with a back link, not a toast.

Affected pages: Sessions detail, Task detail, Activity detail, and links to Agent work.

### Empty States

| Surface | Empty-state guidance |
|---|---|
| Activity Inbox (raw) | An empty Raw result in an active Space shows **No captures yet** in both mountings. Only the Space Inbox offers **Open Capture** (`/capture`). See the [shared queue guide](../modules/activity-inbox.md#what-enters-the-inbox-row-by-row). |
| Proposal Inbox | In Review (`/proposals`), a successful list result with no matches for the current filters shows **No proposals for these filters.** With no active operational Space, the page's fallback shows **Select an operational space to browse proposals.** |
| Conversation draft with no usable runtime | **Runtime environment** can show a blocker for the selected Host and workspace or name the affected Agent. In the same tab, **Configure or reconnect Host** opens the selected Host's runtime section (`/command-center?host=…&section=runtime`), or `/command-center` when no Host is selected. |
| Space Today Recent card | "Nothing yet." appears once the session list and Space summary both load successfully and there are no sessions or eligible artifacts to display. |
| Task detail | Once loading ends with no Task to display, a failed refresh after saving the Task contract, queuing a Run, or requesting a plan shows an alert with **Retry refresh**. Otherwise, an active Space shows **Task not found or not accessible** ("This task may not exist, or it may not be visible in your current space."), and no active Space shows **No space selected**. **Back** returns to the Project Board on a Project route and to Tasks on the standalone route, matching the empty state's **Back to the Board** or **Back to Tasks** link. |

### Proposal Accept/Reject

Errors on proposal accept/reject must distinguish:
- Unsupported proposal type → the Proposal Inbox and detail page show the error
  toast "This proposal type cannot be applied yet. Reject it to dismiss, or leave it pending."
- Egress approval required → handled by the `EgressReviewNotice` component

---

## 6. Current Frontend Status

The frontend is ready for personal dogfooding. The core product loop is usable:
- Capture → Activity Inbox → Consolidate → Proposals → Accept/Reject → Memory/Task
- Sessions, Runs, Artifacts, Memory, Project Folders, Settings are functional.
- Normal product forms resolve Projects, Project Folders, Agents, runtime
  profiles, Runs, Artifacts, Knowledge Items, and graph roots through named or
  contextual choices. They do not request internal UUIDs. Diagnostic workflows
  that genuinely require an opaque identifier use an explicitly collapsed
  technical-details control; detail pages keep copyable provenance identifiers
  behind the same kind of affordance.
- A static frontend test scans user-facing labels, placeholders, and accessible
  labels so new raw `ID`/`UUID` inputs cannot silently return to normal flows.
- Auth, space context, and RequireAuth wrapper are correctly wired.
- Project creation asks for a Name and an optional description, and nothing
  the Project cannot yet answer: goal, scope and success definition are set
  from inside the Project (the Brief, Pulse's goal prompt), where there is
  something to set them about and the Assistant can help. There is no Project type (ADR 0019). The server
  atomically creates the Project and the first Brief Version. It binds no
  Sources and presets nothing else. Academic research is a set of
  Sources and an extraction profile, not a Project type: every Project's
  research surface defaults to a lightweight-monitoring/on-demand-research
  choice; explicit deep tabs offer Standing and the Thread-scoped focus
  workbench as sibling views. The separate
  Research Area owns Reading List, Checklist, and Reports. Runtime profile
  selection is hidden when an Agent has only one enabled default runtime.
  Project pages show compact Sources summaries and recent Sources
  recommendations, then hand off project collection work to
  `/projects/:projectId/sources`; global source-level management remains
  `/sources`. The
  Skills page (`/skills`) is the imported skill/package review surface. Library (`/library`)
  is the shell for per-user Sources-derived reading, with scene-sidebar routes
  To read, Read, All material, Daily editions and By type; item type filters live
  under By type rather than becoming top-level Library categories. Activity Inbox daily source rows point
  into `/library/digests/:connectionId/:date`, source recommendation rows point
  into `/sources?view=pending`, and project source collection rows point into
  `/projects/:projectId/sources`; Inbox does not render source item or digest
  bodies.
  Artifacts render structured Research outputs when possible.

**Current Home / capture facts:**

- Space-scoped routes are URL-scoped (`/spaces/:spaceId/*`) and deep-linkable.
  The active Space is read from the route. In-app navigation is URL-based and
  can carry transient history-entry context in `location.state`.
  A Space the user cannot see keeps its address and says it is unavailable; it is
  never replaced by another Space. Backend access control is the source of truth.
- Cross-space Home aggregates are limited to what `/me/*` exposes (proposals,
  tasks, runs, participation, timeline, reading). There are no per-Space "captures
  waiting" / "review packets ready" / "cards due" aggregate endpoints.
- The floating Capture composer supports text and links; its voice entry is a
  "soon" placeholder. The `/capture` page adds file upload and browser voice
  recording, posted through `activityApi.upload` to the personal inbox.
  Conversation composers separately support authenticated PNG/JPEG/WebP input
  and authorized Project Folder file references.
- Home has no Assistant chat entry of its own. Open Room conversations from
  the Rooms page or the Project chat sidecar. In Project Agents, **Use in this
  Project** opens a direct conversation in the Project with no Room.


---

## 7. Backend Security Boundaries the Frontend Must Respect

### Space oversight and disclosure upgrades

The create-Space form exposes the immutable `none` / `summary` / `content` /
`full` oversight choice with plain-language descriptions and an explicit
"cannot be changed" notice. Space Settings displays the chosen mode read-only.
The mode is included in every member's Space DTO, not hidden behind an admin
surface. When editing a private or `selected_users` content policy in a Space
whose mode is not `none`, `ContentAccessControl` keeps a persistent oversight
hint visible. For `space_shared` content at summary level, the same control
offers a member picker for per-user `full` disclosure upgrades; it does not
offer grants at full base level because grants never narrow disclosure.

| Backend rule | Frontend implication |
|---|---|
| All data routes require `resolveIdentity` | Every data call inside `RequireAuth`; session verification coordinated by `AuthProvider` |
| Sessions are user-owned within a space; cross-space access → 404 | Sessions detail must treat 404 as "not accessible" |
| Task visibility: private or ungranted selected-user tasks return 404 on direct access | Task detail shows "not accessible" empty state |
| Board task list is filtered by visibility | The Board displays the returned task cards and filter counts. The [shared-space visibility notice](../plans/unimplemented-from-guides.md#26-frontend-modules-that-are-only-stubs-or-absent) is deferred. |
| Activity process/consolidate enforces visibility | Same 404 handling in Activity detail |
| Proposals: accept/reject → 422 for unsupported types | Proposals page distinguishes unsupported-type errors |
| Egress approval is a cross-space exception | Handled by `EgressReviewNotice` component |
| Publications expose immutable target snapshots, never live source reads | Shared Content previews the snapshot and opens only imported copies |
| Space oversight is read-only, creation-time immutable, and transparent to every member | Creation form explains the four modes; Space Settings is read-only; private/selected policies show the active oversight hint |
| `space_shared` grants can widen disclosure from summary to full | Content access editor labels the picker as a disclosure upgrade and sends its per-member grant levels |
| Cross-person reads are owner-visible privacy audit | The content access editor exposes the selected resource's log only to its owner; admins do not get a query bypass |
| Demotion cannot retract prior exposure | A shared-to-narrower save first renders linked readers, consuming Runs, and still-shared derived outputs; only a second explicit confirmation submits the demotion |
| Raw activity is not memory — it is input awaiting processing | Labels reflect this: Activity Inbox = captured input |

---

## 8. Orchestration and evolution command paths

The clickable dogfooding path is intentionally structured rather than canvas-based:

- `/tasks` → New task (natural-language goal + optional selectors) → Task Detail → Ask Agent to plan or start work → progress, decisions and Outputs on the same Task page.
- `/tasks/:taskId` → Ask Agent to plan → planning Run → current Plan/Plan
  Detail → pending `plan_review` Proposal → Execute approved Plan → root Run →
  Reconcile. `/plans` is the cross-Task review index for this flow.
- `/automations` → Workflow target → template/version/resolution/input → Run now
  or schedule → Workflow Execution → child Runs/checkpoint → root Run; the
  backend revalidates all asset and policy constraints and never creates a
  Plan.
- `/evolution` → select asset → Create candidate version → Candidate/Testing →
  Evaluation Case → existing candidate Run evaluation → Promotion Proposal →
  `/evolution/inbox` approval.
- Conversations → work waiting for review → Resume or Abandon beside it; abandon requires no
  database-side recovery and is terminal.
- Outputs → Sharing, data access and reuse (succeeded/degraded, passed evaluation) → Save as workflow →
  sanitized Preview → Save. A low-risk extraction creates a draft
  `workflow_template` version and the drawer shows an "Open draft" link to
  `/spaces/:spaceId/evolution?asset=<id>`, the work's own Space; a higher-risk one
  creates a `workflow_save` Proposal and the link is "Review proposal"
  (`/spaces/:spaceId/proposals/:id`), whose accept response
  offers "Open in Evolution". Both links come from the save/accept responses
  and last for that page visit; the asset's `metadata_json` records
  `source: run_extraction`, the extracted `risk_level` (which floors its
  promotion Proposal's risk) and, for the reviewed path, the `proposal_id`.
  The draft then follows the `/evolution` promotion path
  above, and an approved version is launched through the `/automations`
  Workflow target. `?asset=` only preselects an asset the Space can already
  list; the links bypass no gate.

These surfaces use structured forms plus Advanced JSON for extensibility. The client
does not apply proposals or infer approval; all mutations go through the server authority.

## 9. Stub or absent frontend modules

| Module | Current fact |
|---|---|
| Graph | Implemented at `/graph` over `GraphProjection` |
| Cards | Schema only; `/cards` hidden; Knowledge › Cards does not schedule reviews |
| Time | `planned: true` stub; no backend |
| Editor / Calendar | No standalone Editor module. Calendar is available at `/spaces/:spaceId/calendar` in the user's own Personal Space and in Household Spaces. |
| Automation triggers | `manual` and `schedule` only |



### Reading, Project updates and question research

Reading (`/library`) defaults to `/library/reading`: My reading across retained
days, pending until completed or privately set aside. Read, All material and
Daily editions are explicit views; `/library/digests?date=` remains fixed history.
The original item/type/briefing/Reader deep links remain valid. Cards use one
shared ReadingWorkspace and server reading projection; the browser does not
merge sources, filter candidates into recommendations, or invent pagination.

My reading and Project reading both keep an **Add material** entry in view, on a phone
too. It opens one dialog for files, a link or something Rainver holds, and shows
what is still being added ([Adding material](../modules/library.md#adding-material)).
A row of something a person added has **Delete**, here and under By type
([Deleting](../modules/library.md#deleting-what-a-person-added)).

Project `/sources` is labeled Reading, titled Project reading, and uses that same
workspace scoped to the Project. The personal opt-in is default off and changes
only one's own list. Source settings owns candidates/configuration/diagnostics;
review goes to the canonical pending proposals surface filtered by Project.
Old sources/raw/materials/digest tabs preserve their intended destination.
Empty recommendations, first run not started, processing, no permission and
request failure have separate presentation. Search updates its URL only on explicit submission and aborts superseded GET
transports. State updates re-read the loaded window (bounded server pages of
100) without dropping mounted cards; errors clear the entire stale window and
409 restarts from a fresh page.

Home adds a bounded three-item preview of the pending queues of every Space
(`GET /me/reading`); its cross-Space work summary remains unchanged. Reading locale follows
the one browser i18n instance and formats stored edition days/timezones separately
from arrival and article timestamps. Scene selection understands query views
on both desktop and mobile. Project mobile navigation remains collapsible.

The Project Research landing asks what the person wants to find out and links
to existing Inquiry questions. Continue research, report and Run history remain
explicit. Default arrival initializes no Research Area; existing tab/setup deep
links redirect to the problem workspace or records with their Thread context. This UI
iteration does not retire the underlying Research workflows, expand source
sharing or change permissions/budgets. See the
[Research compatibility summary](PROJECTS.md#deep-research-compatibility-and-retirement).


Home summary-only previews remain text, while full entries may open Reader.
Project candidates, linked-source cards, Source annotations and Research Reading
List links pass project origin. Reader returns are bounded to Reading, Source
management candidates/settings, the research reading-list tab, or fixed personal/
Project daily editions, with a label matching the destination. Edition item links
keep the snapshot date and actual Project context; dated Project returns reject
a missing/mismatched context, extra query, invalid dates and encoded path tricks.
Re-extraction preserves that origin. Reading Refresh,
extraction and Inspector controls use the English/Chinese locale catalog.
The personal project picker explains preference isolation once; standalone
Project controls retain the same explanation.
