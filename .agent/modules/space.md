# Module: Space

## Purpose
A Space is the product-level isolation boundary for core data. A single
instance can host personal, household, and team Spaces. A User has an
instance-level account and can belong to multiple Spaces.

## Owns
- `Space` (primary key `spaces.id`, name, type)
- `SpaceMembership` (`space_id` references `spaces.id`, `user_id` references
  `users.id`, with a role and status per membership)

Project Folders (`project_folders`) are owned by the `projectFolders` module,
not Space — a Folder inherits its owning Project's ACL completely and has no
separate Space-level membership table.

## Does Not Own
- User identity lifecycle and authentication (`users` is authored by the auth schema/module)
- Calendar events ([Calendar](calendar.md)), which use the current Space and membership
- Memory content (memory module)
- Agent definitions (agents module)

## Key Models

```
Space: id, name, type (personal|household|team), created_at
SpaceMembership: id, space_id, user_id, role, status
```

## Main Flows
- When registration completes, auth creates a Personal Space only if the
  user has no active membership in any Personal Space. In the same transaction
  it assigns the new Space a generated UUID, adds the user as an active
  owner, and calls `seedSpaceDefaults`.
- `seedSpaceDefaults` seeds the code-owned [builtin Skill catalog](skills.md#paths-and-invariants)
  inside the Space creation transaction. It creates immutable Space-local
  package/source rows without seeding Skill bindings. Startup also syncs the
  catalog into existing Spaces. The same creation transaction seeds the seven
  bilingual Note types. A bounded scheduler sweep fills the catalog for
  existing Spaces. See [Note types](knowledge-base.md#note-types-properties-tags-and-views).
- A non-personal Space owner/admin can create a seven-day email-bound invitation. The same fragment link authorizes a new account's registration and Space membership, or lets an existing active account with that email accept membership through an authenticated, atomic claim. Personal Spaces cannot invite additional members.
- Space writes are core operations (`server/src/modules/spaces/operations.ts`, writers in `writers.ts`; human API only, keyed, identity-only receipts): `space.create` (`POST /spaces`; household or team, creator becomes owner), `space.invitation.create` / `space.invitation.accept`, `space.snapshot_defaults.update`, `space.content_egress.update` and `space.retrieval_settings.update`. The person's user and membership rows are held `FOR SHARE` until commit, so a concurrent role change, exit or account disable serializes against the write; owner/admin standing is required again before a replayed receipt is released. The caller generates the invitation secret (256-bit base64url) and keeps it for the claim link; the server stores only its hash and the fingerprint keys it, so no receipt or replay can disclose it. An embedding-dimension change queues the existing retrieval embedding backfill Job in the same transaction. Reads stay the legacy GET routes in `routes.ts`.
- The Web personal Assistant shares the browser reads for Space detail,
  members, snapshot defaults and the copy-out setting. The URL names the
  Space whose active membership the reader checks. Model delivery is
  attributed to that Space and, for a roster, to the users returned.
- The Web app reads the active Space from the URL. The
  [Shell switcher](product-shell.md#current-navigation) opens the selected
  Space’s list or Today page and offers every list over all Spaces. A direct
  `/spaces/:spaceId` link still redirects to that Space’s Command Center.
- `SpaceContext` sets the transport's default Space from the active route or
  the preferred Space when available. The transport sends `X-Rainver-Space-Id`
  by default, using an explicit `spaceId` when supplied. Requests such as the
  person-scoped `/me/summary` omit the header with `includeSpaceContext: false`.
- For request identity, a `/spaces/:spaceId/...` URL bound by `spaceParam` acts
  in exactly that Space. The header takes precedence over the `space_id` query
  parameter, and a selected value that conflicts with the bound URL is refused
  with 404. With no explicit selection, identity prefers the signed-in user's
  owned Personal Space among active memberships, then their oldest active
  membership. The separate person identity resolver uses the session
  independently of the browsed Space.
- Runtime Context requires explicit Space identity and raises on missing or drifting authority

## Invariants
- Every core data record must carry `space_id`. Each module enforces that scope.
- Ordinary reads and context builds stay within the request Space. Looking up
  a resource by ID outside that Space returns 404.
- [Personal aggregated retrieval](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#8e-personal-aggregated-retrieval)
  is a [read-only exception](../decisions/0001-space-model.md#3-isolation-is-user-centred-with-one-enumerated-exception).
  Each source Space independently checks access for the same user. The read
  grants no write authority. Before [sending a row to its model](../decisions/0013-personal-team-content-boundary.md#cross-space-reading),
  the personal Assistant checks that the user can still read it, the source
  Space allows model egress, and any applicable Source release checks pass.
- One deployment instance hosts many spaces — never create one instance per space

## Related Files
- `server/src/db/schema/auth.ts` — User schema authority
- `server/src/db/schema/spaces.ts` — Space and SpaceMembership schema authority
- `server/src/db/schema/projectFolders.ts` — Project Folder schema authority; Folder access is inherited entirely from the owning Project's ACL, not a separate membership table
- `packages/protocol/src/` — shared Project Folder/space DTOs when exported
- `server/src/modules/auth/registration.ts` / `server/src/modules/auth/identity.ts` — personal Space creation at registration and default Space selection
- `server/src/modules/spaces/` — Space GET readers (`routes.ts`), core operations (`operations.ts`, `operationRoutes.ts`) and their writers (`writers.ts`)
- `server/src/modules/runtimeContext/` — typed acquisition, Delivery authorization, and continuity with Space boundary enforcement

## Related Decisions
- [0001-space-model.md](../decisions/0001-space-model.md)

The personal Assistant attributes the current copy-out setting to the
verified Space in the request path. A disclosed Team read records that Space
in the egress ledger. Personal reads keep the same Space pointer in the
Agent data read log.
