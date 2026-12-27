# Module: Product Shell

## Status
**IMPLEMENTED** — `apps/web/src/core/Shell.tsx`.

## Purpose
The persistent application frame: space-aware chrome, two-tier navigation,
quick capture, and account controls. The expanded quick capture panel sits
above the personal assistant launcher on desktop and mobile.
Use [Frontend Layout](frontend-layout.md#current-pattern) for the responsive
frame and [UI 2.0](../architecture/UI_STYLE_GUIDE.md#theme-implementation)
for theme startup, switching and shared colours.

## Owns
- Top-level layout (`Shell.tsx`)
- Space switcher (`SpaceSwitcher`)
- Global rail and mobile tab bar (`RAIL_ITEMS` / `MOBILE_TAB_ITEMS` in
  `src/core/navigation.tsx`)
- Scene sidebar / scene tabs (`SceneSidebar`, `SceneTabs`)
- Floating capture (`FloatingQuickCapture`)
- [Account personal assistant](agents.md#account-personal-assistant) in a nonmodal desktop panel and a full-screen phone dialog
- Account and settings menu, theme toggle, logout
- Browser-local UI locale (`en` default, `zh-CN` available), changed in Settings or on public authentication pages and shared across tabs

## Does Not Own
- Page content (feature modules)
- Space or user data
- Proposal apply logic

## Current navigation

The desktop rail has three fixed groups in this order:

1. Home, Conversations, Inbox.
2. Projects, Tasks, Calendar, Automations.
3. Information, Reading, Knowledge.

The primary rail scrolls independently above the footer when the window is
short. Its labelled controls also work in icon-only mode. Inbox owns the
Review entry and its pending count in the effective Space. Information owns
Source settings and keeps its sidebar there. Reading (`/library`) has its own
sidebar, whose entries are all pages of Reading. Calendar is usable in a Personal Space the person owns and in
Household Spaces. The disabled desktop entry explains supported Spaces on
hover and keyboard focus. An unsupported Calendar deep link shows the page's
unavailable state and leaves the rail entry unselected. Automations has its
own primary entry and title without an Agents sidebar or scene tabs.

The footer contains **Agents** (My agents, Command Center and Evolution) and
the **account avatar** (Settings, Connectors, Shared, and admin destinations
for the effective Space or instance). Enabled optional features with manifest
navigation entries are available here, including for members who cannot
manage modules. Space plugins appear under the named Space, and account plugins
appear under Enabled features. Project-bound packages keep their Project entry and standalone
route. The avatar is in the header on phones.

The bottom bar starts with Home, Chats, Inbox and Projects, followed
by fixed **More**. Use **Customize shortcuts** in More to replace and move
the first four entries and save the order. Automations starts in More and
can be pinned. The bar steps aside inside a Project, whose six tabs take the
phone's navigation ([Frontend Layout](frontend-layout.md#current-pattern)). The browser stores only the static destination order for each
account. Unavailable shortcuts give their slots to other destinations without
editing the saved order. More lists unpinned destinations (Reading among
them), Review, Source settings and the Agents entries. More highlights when its list owns
the current destination and no shortcut is selected. Attention stays in view when Inbox
or Conversations moves into More.

**Switch space** is in the header and lists All spaces plus authorized
memberships. Every list has an all-Spaces page at its address without a Space
prefix (`/tasks`, `/knowledge/wiki`); Conversations, Information and My Agents
use `?space=` filters. The rail, the phone's shortcuts and More, scene links and
Home shortcuts keep the current scope, and pages that exist in one Space alone
ask which (`/choose-space`). Rules and helpers are in the
[scope model](../architecture/FRONTEND_INFORMATION_ARCHITECTURE.md#3-home-and-space-scope-model).
An explicit unavailable Space, in the path or the filter, keeps its URL and
withholds the page, Space links, pending-review count and Space plugins.
Use the switcher to choose a membership or All spaces. The global navigation
and user-level features still work. Old `?scope=all` Project links open `/projects`.
Switching Space opens the same list with its portable filters, or a landing
page, without copying object IDs from the previous Space.

Opening a list item keeps the browsing scope for the switcher, list links,
navigation and Inbox count. For example, opening a team Project from All spaces
keeps Conversations over all Spaces and the Project's back link returns to
`/projects`. The Project header shows its owning Space below the name and
keeps the switcher visible on phones. Notes also keep the chosen source for
the list beside an open note. A new visit to a shared detail URL starts in
the object's own Space.
The Inbox badge counts pending reviews of the current scope: the sum over every
Space, or the one Space. An answer for an earlier scope, account or membership
is never shown. While a Space cannot be counted the number is a lower bound
(`4+`, or a neutral `?` when the others have none), and the accessible name says
so; it replaces an earlier exact number, and the next refresh that every Space
answers shows the exact one again. A refresh that fails altogether for now leaves
`?`, and a refused one shows nothing.
Locale changes translate names and leave routes, preferences and permission
checks intact.

The Agents scene includes a distinct Skills link (`/skills`, “技能库” in
Chinese). Both desktop sidebar and
mobile scene tabs use `SCENES` in `navigation.tsx`; registering a module in
`registry.ts` alone does not add it to this navigation. The Skills route keeps
the Agents scene active after navigation.

See the [navigation model](../architecture/FRONTEND_INFORMATION_ARCHITECTURE.md#3a-navigation-model)
for Knowledge's in-header section switcher. There is no `CommandPalette`,
Project Folder switcher, or `RuntimeStatusBar`.

Shell chrome (rail, scene sidebar, header and tabs, mobile tab bar, floating
capture) and the Project area's navigation and side chat are wrapped in
`data-shell-chrome` (`display: contents`, so layout is unchanged). The Reader's
focus mode sets `html[data-reader-focus]`, which hides exactly those; the
Reader removes it when focus mode ends or the Reader unmounts.

The release notice sits below the header and scene tabs, above the scrollable
outlet. It shares one version watcher with the public pages and stays above
the mobile conversation when its navigation is hidden. See
[Mobile Client](mobile-client.md) for update and deferral behavior.

## Related Files
- `apps/web/src/core/Shell.tsx`
- `apps/web/src/core/navigation.tsx`
- `apps/web/src/components/shell/`
- `apps/web/src/modules/registry.ts`
- `apps/web/src/i18n/`

## Related Decisions
- [0001-space-model.md](../decisions/0001-space-model.md)
- [0005-desktop-runtime.md](../decisions/0005-desktop-runtime.md)

## First load

A signed-in page is several lazy layers: entry, `/me`, Shell and dictionary,
module, page. The last ones load together, not one after another.

- `core/loadFirstScreen.ts` starts the code of the address's page as soon as the
  signed-in chunk runs: the page the module registry or a package's standalone
  entry renders there, and the deeper layers `core/firstScreenRoutes.ts` lists.
  Add an address to that list when its first screen has more than one lazy
  layer, and declare those layers with `lazyPage`, which renders a module that
  has already run without suspending.
- A page load that finds someone signed in shows the loader without `<Suspense>`
  until the signed-in app is there (`useAppStillLoading` in `App.tsx`), with its
  first page if that arrives within 100 ms. After a sign-in the app suspends
  instead, so the sign-in page stays until it is ready.
- React holds a reveal for up to 300 ms after a fallback,
  so each avoided fallback saves that wait even when every file is cached.
  `loadFirstScreen` must stay in the signed-in chunk: called from the entry, it
  makes the build split the Shell into dozens of files.
- `LazyPart` (`core/SuspensePage.tsx`) loads part of a page when it is first shown. If
  that download fails, only this part shows the failure, and `onFailed` tells the
  page. Pass it whenever the page waits for something the part would have reported.
- Declare such a part with `lazyPart` (`core/lazyPart.ts`), not `React.lazy`, when
  its code can be fetched before it is shown. Call its `preload` through
  `core/preload.ts`, which skips it offline and when the person saves data:
  `preloadWhenIdle` for what a person is likely to open next, `preloadNow` beside
  the read that the part waits for. Fetch only what this person may be shown. A
  part whose code has arrived by its first render has no fallback; a plain lazy
  part shows one even when its file is cached, and costs that same 300 ms.
- Each fact is read once. A page inside a Project uses the overview its layout
  reads and keeps current. A Room hands its detail to the execution settings
  beside the conversation, which read it again only when the execution context
  names an Agent it does not list, or a draft has no managing Agent yet. Quota
  waits for the first page of messages. Returning to a tab fires both
  `visibilitychange` and `focus`: use `lib/tabReturn.ts`, which counts one return.

`vite.config.ts` keeps all `lucide-react` icons in one file and lets Rollup
merge other side-effect-free chunks under 6 kB.

Do not preload the signed-in files before `/me` answers. Measured at 120 ms and
10 or 50 Mbps, that delayed the session check behind the files: between 200 ms
faster and 130 ms slower depending on the page, and slower for a Project
conversation over HTTP/2.

**Reuse / Dependency Check** — Rollup's own chunk options and `React.lazy`
cover this; no dependency was added, and `motion` was removed
because a CSS animation replaced its only use.

## Connections shared by the tabs of a browser

Over HTTP/1.1 a browser opens at most six connections to an origin, for all its
tabs together, and every open stream keeps one. The tabs therefore share their
long-lived streams, and an ordinary request always finds a free connection:

| Stream | Tabs that share it | Hidden tabs |
|---|---|---|
| [Agent Attention](agent-attention.md#global-aggregation-and-delivery) | all tabs of one account | take part: alerts depend on it |
| [Project updates](../architecture/PROJECT_WORK.md#live-project-read-invalidation) | visible tabs of one account | take no part |
| [Web release](mobile-client.md) | visible, online tabs, whoever is signed in | take no part |
| [A reply under way](../architecture/CONVERSATION.md#the-turn-stream) | visible tabs over HTTP/1.1: one reply in all; over HTTP/2 or later each visible tab streams its own | drop it |

`lib/tabFeed.ts` (`TabFeed`) decides which tab holds a stream. Tabs meet on a
BroadcastChannel; the newest claim stays. A follower asks every 10 s whether the
holder is still there and takes over after one second without an answer. A holder
that closes, is frozen or enters the back/forward cache says so and is replaced
at once. A tab with no known account, or a browser without BroadcastChannel,
holds its own streams.

The ask also renews what the tab needs of the stream. The holder drops that after
30 s without an ask, so a crashed tab leaves nothing behind. A tab that needs
something therefore asks on its own clock, however much it hears meanwhile; one
that needs nothing asks only after 10 s of silence.

Finding the other tabs takes 40 ms. A visible tab therefore joins Project updates
when the Shell opens, before it shows a Project, so opening a conversation does not
wait for it. The stream itself opens only while some visible tab shows a Project,
and is asked for before anything the page reads in the same moment: over HTTP/1.1
it would otherwise wait behind those reads for a free connection.

- A feed of account data is named after the opaque `account_handle`. Tabs
  of two accounts never hear each other.
- What passes between tabs is identities, versions and on/off choices. Never
  content, never a permission: each tab reads for itself, with its own
  authorization, and the server checks that read as any other. Do not relay
  content between tabs to save a request.
- Another long-lived stream needs a place in this table. Do not open one per tab.
- The election says which tab holds a stream, not that the stream works. A socket can
  look open for good after the network dropped it, so a stream every tab depends on
  gets a time for its first answer and one for silence (`lib/deadline.ts`), the latter
  longer than two of the server's heartbeats, and its tabs are told when it is lost.

What a hidden tab would only throw away is not read. The pending-review count,
the plugin states and the assistant's latest reply pause in a hidden tab and are
read once on return (`usePeriodicRefresh`, `lib/tabReturn.ts`). A periodic read still
out when the tab was hidden neither holds that one up nor has a say after it: the return
ends it, so however often the tab is switched `usePeriodicRefresh` has one round out for
all the returns. A round is all a surface reads until the promise it gave settles, and the hook
owns it: the return, another `refresh` or the end of the surface ends it, a change of pace does
not. The read a return makes in place of an unfinished one is told so (`resumes`), for a surface
that spaces out its own reads. A round that had its six intervals in front of the person ran
out of time: its signal's reason is a `TimeoutError`, which `untilAborted` hands to the surface
as a failed read. Every other end is a cancellation, also the six intervals of a round behind a
hidden tab, and is never reported as a failure. While the tab stays in front a slow read keeps its three intervals. The launcher
looks for a new assistant reply after a tenth of the time since the panel was
used, at least 3 s and at most 30 s: private assistant conversations are outside
every live projection.

**Reuse / Dependency Check**
- Existing repository capability found? `attentionDelivery.ts` elects one tab for
  sound with a Web Lock. A lock needs a secure context and stays with a tab the
  system has suspended.
- Existing installed dependency found? No.
- Mature external option evaluated? `tab-election` 4.6 (built on Web Locks, same
  limits) and `broadcast-channel` 7.4 (four dependencies; prefers Web Locks and can
  fall back to storing messages in IndexedDB or localStorage). A SharedWorker
  holding the streams would be a second client, with its own copy of the session,
  account and sign-out handling the pages already have.
- Chosen approach: build, on the browser's BroadcastChannel.
- Why: which tab listens for whom follows the account and visibility rules above.
  The election is small and is tested against a real browser in
  `shared-streams.browser.mjs`.

## Authentication surfaces

`/login`, `/register`, `/invitations/claim`, and `/reset-password` are public
routes outside the authenticated shell. `/settings/security` is an authenticated
user surface inside the shell, with Settings available in the account menu;
`/instance-settings` contains the instance-admin Users & Security
panel. Protected routes wait for verified identity before mounting the app.
An unavailable check keeps the requested URL and shows recovery with automatic
and manual retry. A mounted workspace stays hidden and inert behind a modal during
recovery. Its editors stay mounted for the same account. Confirmed expiry redirects to `/login`.
Trusted offline notes retain their dedicated access path.

A package's [standalone entry](../architecture/OFFICIAL_OPTIONAL_MODULES.md#standalone-entry)
(`/apply` for PhD Application) is a signed-in route outside the Shell: no rail,
tab bar, capture, assistant or release notice; sign-in returns to it. Its frame
opens the same Project overview as the main app. Open in Rainver returns
to the matching Project page. Routine application work stays in the frame.
Links to core editors open the full app.

Conversations (对话, formerly Agent Work) is a personal module at `/agent-work`, under RequireAuth, with a Global
Rail entry and an explicit Home button. It never registers a Space-prefixed route
and is a mobile primary tab. The page owns selection, expansion and scroll. Room and direct
drafts follow the existing Session editors. The account-keyed `AssistantDock`
lets the launcher place the same personal assistant inside the selected detail.
The launcher returns when that detail closes, retaining the unsent draft. Shell mounts the account-keyed
`AgentAttentionProvider`, which owns the authorized personal aggregate stream and
mounted filter windows. Global Rail shows an accessible red dot when needs-you
or unread work is nonzero ([when unread counts](agent-attention.md#when-unread-is-prompted)); Home exposes needs-you/unread-work counts;
Conversations exposes freshness and explicit, default-off sound/desktop controls.
Sound/system delivery uses per-user Web Locks/BroadcastChannel. The tab that holds
the shared stream names one visible tab for each in-app toast. That tab broadcasts
the revision identity it has shown, clearing the others' pending copy and
suppressing later duplicate display. Foreground
replay skips only works known as read in a settled single-page shared-store window;
multipage/unstable windows intentionally retain pending reminders. Hidden arrivals remain pending until
visible unless already toasted elsewhere; a hidden leader does not consume them.
Without BroadcastChannel, in-app deduplication is local to one tab. Background desktop
notifications and later in-app toasts remain two explicit channels.
A connection still delivering frames is retained on foreground return; a silent or refused one is opened again. Capability degradation and
logout cleanup remain explicit; see [Agent Attention](agent-attention.md#global-aggregation-and-delivery).
The provider owns no message store, per-Run content stream or execution path.

Settings ends with Application version: a per-build identifier embedded in the
running JS and emitted as `/version.json`. Checks fetch the same-origin manifest
with no-store and compare IDs (not ordering); failures never report current.
Nginx and Workbox do not cache this manifest. Update requests the existing SW
registration to update and waits for activation before reloading. Main.tsx
registers the worker without listening for activation-triggered reloads, so
open tabs can finish drafts and recordings. Development uses a per-Vite-process
ID. Builds have distinct IDs even when made from the same commit.
An opt-in layout diagnostic text area exposes build, browser, display mode,
viewport/screen/scroll geometry and resolved safe insets, with no account,
conversation, URL or workspace content. It is not transmitted automatically.


Reading keeps its route/module identity `library`. The shared desktop/mobile
scene offers To read, Read, All material, Daily editions and legacy By type
routes. Query-based views select the matching scene item. A Project's
Materials tab holds its Sources Area as Reading; the page distinguishes Project
reading from My reading. Home adds only a short preview of the reading queues of every Space.

Settings navigation is owned by Shell's `SettingsNavigation`: Settings owns
Providers, Usage and Security; Space Settings owns Optional Modules, Network,
Retrieval Settings and Prompt Library; Instance Settings owns its root and nested
routes. The Shell shows one return link named for the parent settings page.
For example, Network Profiles shows **Back to Space Settings**. The three
settings roots have no extra navigation row or Back to Home button. Links use
deterministic parent routes and preserve the active Space instead of depending
on browser history.
The account menu uses `railItemActive` for Settings highlighting on Providers and Usage in both layouts.

The generic Prompt Library entry uses the Shell return link. A Reading Method
workbench with an explicit Reading/Project origin owns its contextual return link
instead; Shell suppresses its settings link there. Both decisions share the
prompt-route helpers so only one return target is offered.

Mobile Project conversation mode hides Shell-owned `data-app-chrome` below `lg`
while keeping the shared providers and one conversation mounted. See
[Frontend Layout](frontend-layout.md) for safe-area/keyboard ownership and the
content-free Settings diagnostics. Normal Project pages keep their Shell.

`useIPhonePwaViewport` selects normal-flow C height for narrow installed iPhones
on ordinary pages too; browser tabs and desktop PWAs keep the fixed Shell.
It shares keyboard/zoom geometry with mobile conversations and preserves the
single bottom-safe-area owner. See [Frontend Layout](frontend-layout.md).
