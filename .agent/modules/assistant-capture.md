# Module: Assistant Capture

## Status
**IMPLEMENTED** — capture entry and four destinations
(`server/src/modules/capture/`, `apps/web/src/components/FloatingQuickCapture.tsx`).
The Capture page and `POST /api/v1/activity/upload` store a file or a voice memo
as an Activity record (`file_capture` / `voice_capture`). The voice recorder
accepts one microphone request at a time and releases any stream granted
after the page closes. The floating composer
does not accept a dropped file; that path stays text and URL. There is no
browser-extension capture.

`POST /api/v1/captures` is a strict keyed `capture.create` operation (201 receipt), also used by the typed client. Personal/Project placement, current writer/target authority, marginalia serialization and lock-then-rediscover checks precede the existing Activity/Note writers; state, audit and receipt commit together. Replay reauthorizes the current capture and Note. Relocation is a separate keyed `capture.relocate` operation on the retained URL. It discovers both Spaces and all Project/Folder/root dependencies before the canonical global locks; only the current host-keyed receipt supplies replay-output roots. Current source/Note/destination authority, move standing and Space copy-out settings gate first use and replay. The original relocation writer still copies current Note text, removes only selected blocks for a move and emits pointer-only egress notices in the same state/audit/receipt transaction.

Personal filing is a keyed human-only `capture.file` core command on
`POST /api/v1/me/filings` (200 succeeded envelope). The typed browser helper
requires a caller-owned retry key. Real Personal Space receipt/audit storage is
independent of request-Space authorization. All referenced Project audiences,
people/memberships and source/replay roots are locked before ownership/full-read
and destination writer rechecks; filing state, Note/provenance, mandatory policy
audit and receipt commit together. Replay reauthorizes current access and never
files twice. Direct `CaptureFilingService.file` uses the same admission/writer.

## Purpose
Records thoughts and clips as they happen. Raw input becomes an
ActivityRecord first — not active memory.

## Owns
- Quick capture UI (text, URL, paste)
- ActivityRecord creation for capture events
- Relocation and filing

## Does Not Own
- Long-term memory storage (memory module)
- Activity-to-proposal pipeline (activity module)

## Capture Types

These are usage examples, not stored types. A capture is distinguished only by
its destination; its Activity `source_type` is `web_capture` when the text is a
URL and `user_capture` otherwise.

| Type | Example |
|---|---|
| Thought | "I want to learn Rust" |
| Life log | "Had lunch with the team" |
| Idea | "What if we added X feature" |
| Reflection | "Today I noticed I work better in the morning" |
| Chat import | Paste from an external chat (whole-session import belongs to imported sessions) |
| URL clip | Save a web article for later processing |

## Destinations

The floating composer and the Capture page's text form both use
`POST /api/v1/actions/capture.create`. The dedicated page saves text and
links to the personal inbox and opens the record named by the receipt.
After a file or voice upload is queued, the page shows **Upload queued for
Activity Inbox** and opens the Personal Space's [Activity Inbox](activity-inbox.md).
Outside a Project the only destination is the personal inbox; inside one there
are three, plus `object_marginalia` when the composer has a target object. Ownership and pipeline are separate axes (ADR 0013 decision 4):

| Destination | Scope | Visibility | Pipeline |
|---|---|---|---|
| `object_marginalia` | the Project | `private` | projected into a note |
| `project_marginalia` | the Project | `private` | projected into a note |
| `project_raw` | the Project | `space_shared` | stays `raw` |
| `personal_inbox` | none | `private` | stays `raw` |

A link the person asks their Web personal Assistant to save does not go
through capture: the Agent uses `library.link.save`, which files it as their
private Library reading item (see [Library](library.md#saving-links-from-a-conversation)).

The default is inferred from **where the text came from**, not what it says: a
paste event or a URL defaults to Project raw material, hand-typed text to
marginalia. Both are deterministic, both are overridable in one click, and the
choice is never remembered across captures (ADR 0013 decision 2).

The floating composer keeps unsent input in memory by Space, Project and focused
object. Navigating to a different target opens that target's draft. Returning
restores the original input and its destination choice.

Marginalia lands in a per-user, per-target `private` note — the Project-level
one bound by `notes.marginalia_project_id` / `marginalia_owner_user_id`, the
object-level one by its `note_links` edge plus owner. Row-level visibility is
why there is one note per member rather than private blocks in a shared note.

## Main Flow

```
User submits capture (text, URL, paste) with a destination
    ↓
API creates ActivityRecord — always, for every destination
    ↓
marginalia?  ── yes ─→ projected into the caller's private note in the
    │                   same transaction; record marked `processed`
    no
    ↓
Record stays `raw`, awaiting processing
```

Consolidation and proposal creation are owned by the activity / memory
modules, not by this capture entry.
The View action follows the capture receipt to its note or exact Activity record.
The dedicated Capture page uploads a recording only after Stop & save.
When an upload is pending retry, the page names the file whose upload could
not be confirmed and disables **Capture**, **Attach file**, and **Record voice**.
**Retry upload** uses the same file or recording and request key. Leaving the
page or choosing **Dismiss retry** clears the pending retry. After dismissal,
the buttons follow their usual availability rules. The Personal Space must be
available and the page must be idle (no submission, upload, microphone request,
or recording in progress). The text **Capture** button also requires text that
is non-empty after trimming whitespace.

## Invariants
- Capture always creates an ActivityRecord first — never writes directly to
  memory. This holds for the Project destinations too: marginalia is a
  projection of the record into a note, not a bypass of it.
- The personal-inbox destination always lands in the user's Personal Space;
  browsing a team Space does not change it and there is no persisted
  write-target mode.
- A marginalia note is one member's own. It is never displaced or shared by
  another member's capture, and it carries no `project_role` — a role is one
  note per Project by construction, which is the opposite of what marginalia
  needs.
- Captured chat transcripts enter as activity records, not as memories

## Related Files
- `server/src/modules/capture/` — the capture entry and its destinations
- `server/src/modules/knowledge/noteMarginalia.ts` — the note projection
- `server/src/modules/captureFiling/` — filing a personal capture into a Project
- `server/src/modules/agents/` — assistant agent/role behavior
- `server/src/modules/memory/` — memory proposal/reflection behavior
- `apps/web/src/components/FloatingQuickCapture.tsx` — the floating composer
- `apps/web/src/modules/capture/CapturePage.tsx` — the Capture page, including file and voice upload
- `server/src/modules/activity/routes.ts` — `POST /api/v1/activity/upload`
- `apps/web/src/contexts/CaptureContext.tsx` — how a Project
  and an Area declare what a capture may attach to

## Relocation and promotion

A capture can be moved or copied to another destination after the fact
(`GET`/`POST /api/v1/captures/:activityId/relocation`). Promotion — private
marginalia becoming team material — is the same mechanism seen from the other
end, which is what makes shipping marginalia as `private` affordable.

Anchoring is by `notes.attrs.blockId`, recorded on the capture's
`activity_record` at write time. An index would not survive the user inserting a
line above the block.

Authority follows ADR 0013 decision 9. **Move** needs the content's
owner, or — for a Project-scoped capture — the Project's owner or a Space
owner/admin; a capture with no Project is movable by its owner alone. Taking
*another member's* content out of the Space needs
`spaces.member_copy_out_enabled` (default off,
`PATCH /api/v1/spaces/{spaceId}/content-egress`); your own content is never
gated by it. Any crossing of a Space boundary — by either verb, to any
destination — announces itself to the other members as pointer metadata when
the Space has egress notifications on.

The capture and its note are read as the caller alone, without Space
oversight: a relocated block becomes a row other people read, and oversight is
audit, not a route to publish. A colleague's private capture an admin can read
only by oversight answers 404 to both preview and relocation.

What counts as leaving is the *resolved destination Space*, not the destination
name: a Project destination takes its Space from the caller's `project_id`, so
`project_marginalia` can cross a boundary too.

The preview offers rather than decides: the anchored block is preselected and
the blocks after it, up to the next capture or heading, are listed unchecked.


## Today and the weekly review

Today’s **Quick note** submits through the same keyed capture command with
`personal_inbox` and the caller’s Personal Space. The receipt opens the original
Activity. The draft stays in tab memory under the account, browsing Space,
and Personal Space. Returning to that scope restores the draft. Editing can
continue across local midnight. A save that fails across midnight keeps the
text and reuses its request key when retrying the same text.
An in-flight save settles only its own draft. Authentication changes clear
all drafts and fence late responses. Today links to Diary when the optional
module is enabled and visible. Diary entries and reflections retain their
existing owner-only surface.

From the Project Overview, open **This week’s review**, then **Choose a personal
capture**. The picker shows the current caller’s raw, private text captures
from the local week. The confirmation shows an excerpt of the selected row.
Confirming shares that capture’s full text as a Project Note through personal filing. The original remains in
the Personal Space as provenance. The server checks ownership, full access and
current Project writer authority again at filing time. A terminal filing
refusal (404, 409 or 422) removes that choice from the open picker and refreshes
the list. A retryable failure, including an in-progress idempotency conflict,
keeps the choice and its request key for an explicit retry. Source-derived
captures with Source lineage must use their Source sharing path. The
real-PostgreSQL filing test exercises this guard using a synthetic provenance
link to a Source item. The review picker
does not enumerate Diary content, marginalia, or raw URL clips.
