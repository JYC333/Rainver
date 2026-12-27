# Rainver UI 2.0 design and review guide

## Authority and scope

Use this guide for Web and PWA presentation, including public pages, nested
routes, dialogs and bundled plugin views. Apply it to the surface being changed.
An older screen, mockup or acceptance screenshot may illustrate a workflow.
It does not define defaults for new UI.

- [index.css](../../apps/web/src/index.css) defines the theme values, type scale
  and shared CSS. [Shared controls](../../apps/web/src/components/ui) own their
  variants, sizes, interaction and focus behaviour. Change a shared default at
  its source and check its consumers. Keep feature-specific styling local.
- [Frontend Layout](../modules/frontend-layout.md) owns workspace geometry,
  breakpoints, scrolling and safe areas. The [Shell](../modules/product-shell.md)
  and [information architecture](FRONTEND_INFORMATION_ARCHITECTURE.md) own
  navigation and scope. Preserve entry points, order, independent collapse,
  permissions, data visibility and approval flows during visual changes.
- Read the owning module guide for local behaviour. Link here for shared
  rules. When a convention changes, replace its old guidance in the same
  change and check the linked examples.

## 1. Theme, surfaces and typography

### Colour and hierarchy

Use a neutral grey canvas with one raised workspace. Light mode uses a white
workspace and dark mode uses charcoal. Reserve purple for emphasis. Let
spacing, alignment and type distinguish sections before adding a new panel.

| Role | Use | Avoid |
| --- | --- | --- |
| Shell, rail, scene sidebar, authentication and standalone plugin backdrops | `bg-canvas` around the working area | Tinting the whole application purple or framing each navigation column |
| Main workspace and content | `bg-background text-foreground` on the workspace, `bg-card text-card-foreground` on distinct cards | A second workspace frame or a bordered card around every section |
| Secondary groups, fields and overlays | `bg-muted` for grouped metrics and Board lanes, `bg-input` for fields, `bg-popover text-popover-foreground` for menus and dialogs | Reusing the parent background for a hover state that becomes invisible |
| Primary action and selection | `bg-primary text-primary-foreground` for solid primary actions, `bg-accent text-accent-foreground` for selected navigation | Solid primary fills on every selected row or secondary action |
| Messages and links | `bg-accent text-foreground` for user prose, ordinary foreground for assistant prose, accent text for links | Using primary foreground on a pale bubble or treating imported messages differently |
| Status and focus | Semantic success, warning, destructive and info roles with a label or symbol (info is the calendar blue: a date or meeting, never an error or an action), `ring-ring` or the shared focus outline for keyboard focus | Fixed utility colours, colour-only status or a focus ring clipped by a container |

Use `border border-border` for an ordinary visible boundary and a semantic
border colour for state. The base layer supplies a border-colour fallback.
Keep separators subtle and reserve elevation for the workspace, floating
controls and overlays. Check text on its actual surface, including selected
rows and muted backgrounds. Keep secondary information legible.

### Theme implementation

The default dark values live on `:root`. Light mode overrides them on
`html.theme-light`. Use the same semantic classes in both modes, including
plugins. Tailwind's `dark:` variant expects a `.dark` ancestor that the app
theme switch does not add. Avoid component palettes, fixed white/black
surfaces and per-page theme branches. Where an integration needs CSS values,
use the corresponding `var(--…)` tokens. Terminal canvases, annotations,
charts, brand artwork and modal scrims have distinct colour semantics.
Preserve the Reader's document appearance settings.

Never put `:has()` on the page root (`html`, `body`, `:root`) or on no element in
particular (`:not(:has(…))`, `* > :has(…)`): each typed character then matches the
styles of the whole page again. The component that owns the state writes it as an
attribute above what depends on it, and CSS matches the attribute. `:has()` stays
for a named element looking at its own content. `src/styles.test.ts` checks this,
reading `:is()` and `:where()` as if written out.

When changing the canvas, check the default browser chrome in
[index.html](../../apps/web/index.html), the PWA manifest colours in
[vite.config.ts](../../apps/web/vite.config.ts), the saved light preference
before first paint in [theme.js](../../apps/web/public/theme.js) and both
runtime values in [ThemeContext](../../apps/web/src/contexts/ThemeContext.tsx).
Verify a reload and a live theme switch.

### Density and type

Use Inter with the configured system fallbacks for prose. Reserve monospace
for code, hashes and technical values. The root is 14px and Tailwind's
`text-sm` and `text-xs` are customised. Use the named styles below instead
of assuming Tailwind's stock pixel sizes.

| Surface | Pattern and reference |
| --- | --- |
| [Home](../../apps/web/src/modules/home/HomePage.tsx) and [Space Today](../../apps/web/src/modules/today/TodayPage.tsx) | Open sections, `text-lg font-semibold` headings, `text-base` content and muted groups for related metrics. Home's greeting uses `text-3xl sm:text-4xl`. Keep the decorative landscape hidden from assistive technology and pointer events. Fade the ridges inside the SVG and leave room for wrapping descriptions. |
| [Notes](../../apps/web/src/modules/knowledge/NoteEditor.tsx), Reader and [conversation](../../apps/web/src/components/ai-elements/message.tsx) | Prioritise readable line lengths, generous line height and quiet toolbars. Preserve the editor's responsive title and body styles and the Reader's own typography. Conversation prose uses `text-base leading-relaxed`. |
| Management pages, forms and tables | Use `text-xl font-semibold` for ordinary page titles, `text-sm` for controls and compact rows, `text-xs text-muted-foreground` for metadata. Keep compact uppercase labels in their owning components such as `CardTitle` and table headers. Do not copy them to dashboard headings. |
| [Project overview](../../apps/web/src/modules/projects/ProjectPulse.tsx) and the PhD desk | One bordered list per section, not a card per item: `WorkSection`, `WorkList` (`limit` folds the rest behind "N more") and `WorkRow` from [WorkList](../../apps/web/src/modules/projects/overview/WorkList.tsx). A row has a left colour bar, an icon with its state or time in words, a short title, one basis line and its action at the right. Red is urgent, orange a decision, blue a date, green done; only the first action on the page is filled purple. An action sits beside the text only while the text keeps a readable column; a wider one, such as a paused state with its Resume or an error, takes the line below instead of squeezing it. `ScheduleRow` is one line of date, title and detail whose time drops under its date rather than running over the title, and `WorkDisclosure` folds what is rarely needed. On a phone a row's action is 44px high (`rowTouch`); write `44px`, because the root font is 14px and `min-h-11` is only 38.5px. Plugins receive these, and the shared Dialog parts, through the Slot host port. |
| [Project Board](../../apps/web/src/modules/projects/board/BoardColumnLane.tsx) and [file status](../../apps/web/src/modules/project_files/ProjectFilesParts.tsx) | Keep lanes compact and cards distinct. Preserve independent list scrolling, reachable end columns and file status letters alongside semantic colours. |

Use `rounded-sm`, `rounded-md`, `rounded-lg` and `rounded-xl` (8, 10, 12 and
16px) for the shared scale. Let controls choose their size. For example,
[Button](../../apps/web/src/components/ui/button.tsx) uses `rounded-md` and
[Card](../../apps/web/src/components/ui/card.tsx) uses `rounded-xl p-5`.
Use `gap-2`, `gap-3` or `gap-4` for related groups. Denser repeated items can
use `p-3` or `p-4`. Avoid one-off shadows, dimensions and inline styles for
ordinary controls. Runtime measurements, editor positioning and progress
values can require dynamic styles.

### Phone density

Use compact controls across phone views. Keep the normal type scale and
reading line height. Reduce excess vertical padding in headers, toolbars,
list rows and cards first. Keep icon backgrounds small and use the smaller
shared corner radii where available.

- Aim for a visible primary button height of 32px for a single line. Keep
  the interactive element at least 44px tall and 44px wide, including for
  icon buttons. Centre the visible surface inside that target. Keep adjacent
  targets separate and the focus outline visible. A `Button` gets this from
  [phoneCompact](../../apps/web/src/components/ui/phoneCompact.ts): the spare
  height is a transparent border inside the element, so the whole 44px takes the tap.
- Use a short label with an icon and no surrounding border for routine
  secondary actions. Reserve a solid fill for the main action. Keep search
  fields and segmented controls visually light using the same spacing rules.
- Let controls grow or wrap when labels or enlarged text need room. Check
  at 320px as well as 390px with populated content. Verify that neighbouring
  actions remain easy to tap and that compact spacing preserves safe areas.

### Icons and motion

Use Lucide line icons at the size of neighbouring controls. The
[global rail](../../apps/web/src/components/shell/GlobalRail.tsx) uses 18px
icons in both expanded and collapsed states. Keep the target larger than
the glyph. Use the existing active background, spacing and attention badges
to help people scan a busy rail. Keep the accessible name when labels fold.

Use short colour changes for hover and focus without moving adjacent content.
Respect reduced motion. Keep the destination visible when suppressing a flash
or fade, as in the Reader and [note jump marker](../../apps/web/src/modules/knowledge/notes.css).

For fine pointers, shared horizontal and vertical scrollbars use thin thumbs
that expand on hover or drag where supported. The track size stays fixed so
content does not shift. Browsers without thumb styling use native thin
scrollbars.

## 2. Shared controls are the default

| Purpose | Canonical component | Rule |
| --- | --- | --- |
| Action | `components/ui/button.tsx` | Use supported variants/sizes; do not recreate a button with a bare link or local CSS |
| Navigation styled as an action | `Button asChild` + `SpaceLink`/safe link | Preserve link semantics and scope while matching the action group |
| Dropdown | `components/ui/select.tsx` | Use `options`, `value`, `onChange`, accessible label and disabled state; no bare `<select>`. Keyboard: Enter/Space/arrow opens on the selected option, arrows/Home/End move (disabled skipped), Enter chooses and returns to the trigger, Escape closes only the menu (also in a dialog), Tab leaves from the trigger's place in the page |
| Single/multiline entry | shared `Input` / `Textarea` | Retain token surfaces, border, focus and disabled behaviour |
| Card/dialog/tabs | shared `Card`, dialog and tabs | Keep shared surface, selection, focus and keyboard conventions |
| Date entry | `components/ui/date-picker.tsx` | ISO `YYYY-MM-DD` value with an accessible label. By default the calendar renders inline beside its trigger, so a modal Dialog keeps it inside its focus trap and pointer scope. Outside modals, a trigger in a clipping list or narrow column passes `portal` for the shared Radix popover (collision-aware, scrolls within the available height); never pass it inside a modal Dialog. Inline, Escape closes only the calendar (before a Dialog's capture-phase handler), Tab out of the whole control closes it and leaves focus on the new field, and a surrounding `<label>` cannot reopen it after a selection. Arrows move dates across months; Escape and selection return focus to the trigger |
| Searchable single choice | `components/ui/searchable-select.tsx` | For lists too long to scan (for example Projects across Spaces): a search combobox over a listbox in the shared Radix popover. Options carry a `description` line (source and access to tell same names apart) and search `keywords`; the caller supplies loading/failure notes with their own Retry through `status`, and an optional named clear button. ArrowUp/Down/PageUp/PageDown move the active option, Enter chooses and returns focus to the trigger, Escape closes only the menu. The active option is held by value: options that arrive late, reorder or disappear never move it to another option, and a removed one leaves none active until the person moves, even if it comes back. Keys that confirm an input-method composition (Enter, arrows, Escape, Tab; `isComposing` or keyCode 229) are left to the input method, and a composing Tab is kept from the popover's focus scope without being cancelled. A focused Retry that disappears hands focus back to the search field; Tab between the search field and a Retry stays in the menu, and Tab past its last control or Shift+Tab before its first leaves from the trigger's place (`focus-order.ts`, shared with `Select`; Radix focus guards are not stops), or stays on the trigger when no control lies on that side. Reopening scrolls the chosen option into view. Multi-choice uses `searchable-multi-select.tsx` |
| Docked panel divider | `components/ui/panel-resize-handle.tsx` | One focusable `role="separator"` with its value and bounds: pointer drag, Arrow keys (16px), Home/End, and Enter for an optional collapse; `onReset` restores a default by double-click, and by Enter where nothing collapses. `PANEL_DIVIDER` is its 1px look with a wider grab area. The owner clamps the width to its container and remembers it; Reader panels, the Agent Work list and the Project notes tree use it |
| Name cut to one line | `components/ui/overflow-tooltip.tsx` | `OverflowTooltip` around a control holding a `truncate` element, or `TruncatedText` for plain text: the whole name on hover and keyboard focus, only while it is cut off. Do not add a native `title` with the same name |
| Interactive floating detail | `components/ui/popover.tsx` | Use the theme-token Radix surface for source/context cards; keep collision handling and dismissal with Radix. Tooltips remain for noninteractive hints |

Use [projectNavClass](../../apps/web/src/modules/plugins/ProjectPluginNavigation.tsx)
for both Project and plugin entries. Its hover uses a translucent foreground
so it works on muted and card surfaces. Preserve keyboard navigation, focus
traps, portal placement, scroll ownership and focus return in shared controls.

Plain underlined links belong in prose and citations. Inside an action group
use a link with the shared Button treatment. Project subpage
headers use an icon-only left-arrow back link with a translated accessible name
and tooltip. Reuse the shared ghost icon Button with link semantics and an explicit
parent destination so the control also works on a direct link.
Keep native form elements inside their canonical wrappers. When a shared
control needs a variant, add it to the owning component once the need is
demonstrated. Avoid parallel implementations in feature pages.

## 3. Action hierarchy and Reading cards

- Lead with the user's primary action. A reading card opens/continues reading;
  preview, save and improvement are supporting actions. A newly added maintenance
  action must not precede or visually outweigh the reading action.
- Reuse the existing group's sizes, alignment and spacing. Use `outline` or the
  established emphasis for the primary reading action and a compact `ghost`
  treatment for a secondary improvement action. Destructive styling is reserved
  for destructive actions, not generic failures or emphasis.
- Use a short translated visible label. If the surrounding card supplies context,
  the label need not repeat a full sentence. An accessible name or supporting
  description can retain the full meaning. Do not shrink fonts or force a wider
  action column solely to accommodate a verbose new label.
- A link inserted into the action group uses `Button asChild`; it should align
  with neighbouring controls, not appear as a large multiline underlined block.
  Check the group as rendered, including the primary action, not only the new
  component in isolation.
- Preserve the [ReadingCard](../../apps/web/src/modules/library/ReadingCard.tsx)
  layout owner. On narrow screens actions may wrap as complete controls; on
  desktop they follow the existing compact/expanded card arrangement. Keep the
  primary action easy to identify and avoid clipping, collisions and isolated
  oversized rows.
- Touch targets use the existing coarse-pointer/responsive rules in `index.css`
  (including `reading-touch`). Do not globally force every desktop link/button
  to 44px using a page-wide selector or inline height. A different target size
  must be justified by the control/context and verified visually.

## 4. Page headers, forms and states

- Page headers show the user's task/title, meaningful scope/status and one current
  primary next action. Technical IDs, hashes and raw state objects are secondary
  details, not the page's leading explanation. Secondary controls use consistent
  outline/ghost treatment and may live in an existing advanced disclosure/menu.
- Group form labels, explanations, controls and validation with a consistent
  vertical rhythm. Give each control an accessible name; a placeholder is not
  its only label. Use concise error guidance close to the affected action.
- Use the shared translation dictionaries and `useAppTranslation().t`, not
  inline `locale.startsWith` branches for new page/control copy. Both bundled
  locales must have the same keys and placeholders. Format dates/numbers using
  the shared formatting helpers.
- Maintain visible keyboard focus, selected and disabled states in both themes.
  Keep disabled styling local to controls so read-only content stays legible.
  Do not fade an entire information row or apply opacity twice. Check that
  inline styles do not leave a pointer cursor on a disabled action. A muted
  fill and dashed border distinguish disabled [ledger actions](../../plugins/official/finance_ledger/web/src/FinancePage.tsx)
  without fading their labels.
  Switch tracks use muted foreground when off and primary when on, with a
  visible focus indicator on the track for visually hidden checkboxes.
  Do not express errors or selection by colour alone. Decorative icons must not
  replace an accessible action name; icon-only actions need names and tooltips
  when their meaning is not obvious.
- Loading, empty, failure, withheld and stale are distinct. Same-scope refresh
  keeps the stable frame with honest progress; do not flash full-page skeletons.
  Never preserve data after a permission refusal merely for visual continuity.
  Scope/session/late-response protections stay in force during presentation work.

## 5. Visual acceptance is not just overflow detection

Start with the changed surface and its consumers. For shared themes, Shell
or component changes, trace [registered modules](../../apps/web/src/modules/registry.ts),
nested routes, public pages and [bundled plugins](../../plugins/official).
Check for local overrides, inline colours, fixed palette classes and custom
controls that bypass the shared treatment. Sample both a reading or writing
surface and a dense management view when both are affected. Include detail
pages and overlays in the sample. A Home screenshot alone cannot show
whether a shared change reached these consumers.

For changed controls/pages, the implementer and visual reviewer must inspect:

1. The actual entry in its parent card/list/header and its destination, alongside
   neighbouring actions. For a context link, test the click and return path.
2. Both dark and light modes in English and Simplified Chinese at phone
   (390px) and desktop (1280px) widths. Include an intermediate width
   (e.g. 900px) for responsive layouts and check affected breakpoints.
3. Hierarchy, control consistency, label wrapping, alignment, surface/border
   contrast, spacing, focus, disabled/loading and relevant error states.
4. Keyboard access and usable touch targets without disruptive desktop sizing.
5. No unintended page overflow, clipping or obstructed controls. For intentional
   horizontal scrolling, reach the final column or tab. Check floating actions,
   safe areas and the composer with a shortened viewport when affected.

Use the existing built-app Chromium fixtures with synthetic APIs. Include
populated data so error or empty states cannot hide the actual layout. Save
screenshots outside the repository (normally `/tmp`). Show the changed entry
alongside its neighbouring primary control in at least one screenshot.
Inspect representative images across themes and locales.

Report the views, states and widths inspected, any mismatches and their
corrections, and remaining gaps. Distinguish source inventory, automated
checks, direct visual inspection and reused evidence. Simulated safe areas
cannot establish native keyboard behaviour.

Presentation changes need affected consumer tests where behaviour could regress,
type/build checks and suitable browser evidence; avoid unit tests that merely
assert the exact utility class string. Do not run unrelated server/database suites
for a visual-only change. What runs before a commit and before a push is in
[COMMANDS](../COMMANDS.md#affected-tests-of-your-own-checkout).

## Live data on open pages

A page showing data that can change through an Agent, another session or a
background job must refresh its visible data automatically after committed
changes. Reuse the owning surface's live invalidation and normal authorized
read. Keep the current route, selections and unsaved edits during refresh.
Manual refresh may remain a recovery control.

A row that stands for a conversation or Agent work shows its state only through
`ConversationStatus`, or `StatusIndicator` with `NeedsActionBadge`, by the rule in
[Conversation status](../modules/agent-attention.md#conversation-status). Do not
add a local spinner, unread dot or status badge. An unread number or navigation dot
follows [When unread is prompted](../modules/agent-attention.md#when-unread-is-prompted).
