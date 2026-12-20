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
- User menu, theme toggle, logout
- Browser-local UI locale (`en` default, `zh-CN` available), changed in Settings or on public authentication pages and shared across tabs

## Does Not Own
- Page content (feature modules)
- Space or user data
- Proposal apply logic

## Current navigation

Rail (from `navigation.tsx`): Home · Conversations · Command Center · Inbox · Reading ·
Source settings · Review · Knowledge · Shared · Tasks · Projects · Agents ·
Evolution · Instance Settings (instance admin) · Space Settings (space
admin) · Connectors · Settings. The desktop rail scrolls when its entries exceed
the viewport height. Connectors is a person-scoped destination.

The mobile tab bar is the short daily subset: Home · Conversations · Projects · More. Command Center is also available in More. Static shell and
navigation labels are translated through `apps/web/src/i18n/`; route IDs, Space
scope, and permission gates remain language-independent.

Calendar is available in the desktop rail and mobile More menu when the
navigation Space is Personal or Household. It opens the active calendar
within that Space. See [Calendar](calendar.md) for the views and access model.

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

## Authentication surfaces

`/login`, `/register`, `/invitations/claim`, and `/reset-password` are public
routes outside the authenticated shell. `/settings/security` is an authenticated
user surface inside the shell, with the Settings rail entry remaining available;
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
or unread work is nonzero; Home exposes needs-you/unread-work counts;
Conversations exposes freshness and explicit, default-off sound/desktop controls.
Sound/system delivery uses per-user Web Locks/BroadcastChannel. A visible in-app
toast broadcasts its revision identity to other same-account tabs, clearing their
pending copy and suppressing later duplicate display. Near-simultaneous arrivals
in two visible windows remain best-effort until that broadcast arrives. Foreground
replay skips only works known as read in a settled single-page shared-store window;
multipage/unstable windows intentionally retain pending reminders. Hidden arrivals remain pending until
visible unless already toasted elsewhere; a hidden leader does not consume them.
Without coordination, in-app deduplication is local to one tab. Background desktop
notifications and later in-app toasts remain two explicit channels.
A live connection is retained on foreground return. Capability degradation and
logout cleanup remain explicit; see [Agent Attention](agent-attention.md#global-aggregation-and-delivery).
The provider owns no message store, per-Run content stream or execution path.

On mobile, More exposes the remaining rail destinations and enabled plugin links,
with the same Space/instance admin visibility gates. Review attention remains
visible on More; Conversations reuses the personal attention badge. The menu uses
the shared accessible dialog, closes on selection, and scrolls within the viewport.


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
routes. Query-based views select the matching scene item. Project navigation
labels its existing Sources Area Reading; the page distinguishes Project reading
from My reading. Home adds only a preferred-Space preview of the same reading API.

Settings navigation is owned by Shell's `SettingsNavigation`: Settings owns
Providers, Usage and Security; Space Settings owns Optional Modules, Network,
Retrieval Settings and Prompt Library; Instance Settings owns its root and nested
routes. The Shell shows one return link named for the parent settings page.
For example, Network Profiles shows **Back to Space Settings**. The three
settings roots have no extra navigation row or Back to Home button. Links use
deterministic parent routes and preserve the active Space instead of depending
on browser history.
Desktop Global Rail and mobile More share `railItemActive`, including Settings
highlighting on Providers and Usage. This adds no permission or backend changes.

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
