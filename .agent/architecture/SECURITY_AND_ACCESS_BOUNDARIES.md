# Security and Access Boundaries

This document records the durable access control principles for the Rainver backend.
It covers authentication boundaries, space isolation, object visibility, session and task
policy, activity policy, proposal/memory governance, intentional cross-space exceptions,
credential secrecy, path safety, and current dogfooding readiness.

---

## 1. Authentication Boundary

All durable-data API routes require authentication via `resolveIdentity()`
(`server/src/modules/routeUtils/common.ts`) or, for the cross-space `/me` routes,
`resolveAnySpaceIdentity()`. An unauthenticated request to any such route must return 401.

### Intentional public endpoints

| Endpoint | Rationale |
|---|---|
| `GET /health` | Health probe for load balancers and monitoring |
| `GET /api/v1/features` | Frontend feature-gating bootstrap |
| `GET /api/v1/auth/config` | OAuth, bootstrap-registration availability, and password policy (public booleans and numeric bounds only) |
| `GET /api/v1/auth/google` | OAuth redirect initiation; Better Auth validates state/origin |
| `GET /api/v1/auth/callback/google` | Explicit Better Auth callback adapter |
| `POST /api/v1/auth/sign-in/email` | Generic email/password login with bounded IP/email throttling; the body never carries the session token, only the cookie does |
| `POST /api/v1/auth/registration-intents` | Bootstrap or invitation admission; no open signup |
| `POST /api/v1/auth/register`, `POST /api/v1/auth/register/google` | Registration completion for an issued intent; authorized by the intent's claim secret (stored hashed), not by a session |
| `POST /api/v1/auth/recovery/request` | Generic reset request; never returns a raw link |
| `POST /api/v1/auth/recovery/complete` | Password reset; authorized by the single-use Better Auth reset token |
| `POST /api/v1/auth/logout` | Better Auth session termination for every account the browser holds; accepted from a stale tab |
| `POST /api/v1/hosts/register` | Host pairing; authorized by the short-lived pairing code ([`modules/hosts.md`](../modules/hosts.md)) |

All other routes, including system-metadata endpoints, are auth-gated:

- `GET /api/v1/auth/browser-accounts`, `POST /api/v1/auth/browser-accounts/switch` — the accounts this browser is signed in to and the choice of the active one, judged by Better Auth per HttpOnly cookie; responses name people only, never a session id or token ([auth guide](../modules/auth.md#several-accounts-in-one-browser)). The gateway refuses stale tab account handles with 409 `account_switched` before dispatch. Sign-out remains available to stale tabs, and the public `GET /api/v1/auth/config` serves the same instance configuration during account transitions.
- `GET /api/v1/auth/reauth/status` — reports only whether the current user's signed recent-auth grant remains valid and when it expires; the browser uses it to gate Security-page controls, while each sensitive mutation still enforces the grant server-side.
- `POST /api/v1/auth/admin/invitations` — instance-admin only; creates an email-bound account invitation, never a shared-Space membership or administrator grant.
- `POST /api/v1/invitations/accept` (core `space.invitation.accept`) — an active account may consume only an unexpired, available invitation addressed to its own normalized email; Space membership (if present) and token consumption commit together. Instance-only invitations grant no membership. The token reaches the idempotency store only as a keyed digest, and a replayed receipt is released only while the person is still an active member of that Space.
- `GET /api/v1/skill-packages`, its content/binding reads, and `/api/v1/skills/*` selection/overlay APIs
- `GET /api/v1/server/catalog`, `/catalog/capabilities`, `/catalog/agent-roles`
- `GET /api/v1/server/notifications/webhooks/policy` (shared with the personal Assistant as `notifications.webhook_policy`: any active member, attributed to one `server_setting`), `POST .../webhooks/dispatch` (`notification.webhook.dispatch`: a keyed system command; the send runs after commit and its result is the issuer's status read)
- `GET /api/v1/jobs/handlers`
- `GET /api/v1/system/backups`, `POST /api/v1/system/backups/manual` — instance-admin gated (the manual backup is `system.backup.create`, a keyed system command; non-admins get the hidden 404)
- `POST /api/v1/hosts/{hostId}/installations/{runtimeKey}`, `.../rollback`, `DELETE .../{installation}` — instance-admin gated for the built-in host, owner-gated for a paired machine
- `GET /api/v1/providers/vendors`, `/api/v1/providers/presets`

---

## 2. Space Isolation

Durable objects are scoped by `space_id`. All service queries that look up objects by ID
must include a `space_id` filter. A cross-space lookup must return 404 — not 403 — so
the response does not reveal whether an object exists in another space.

Rules:
- Raw `Model.id == id` queries without a `space_id` filter are forbidden in authenticated
  service methods.
- Space_id comes from `resolveIdentity()`, not from a request body field or a fetched object.
- User-space authority comes from `SpaceMembership`. `User.space_id`,
  `User.default_space_id`, and global `User.role` are not part of the backend
  schema.
- Cross-space access fails closed (404) unless the route is an intentional exception
  documented in section 8.
- Durable object `project_id` associations are not read grants. List filters and writes
  that accept `project_id` validate that the project exists in the current space
  (`assertProjectInSpace`) before using it; missing, deleted, or cross-space projects
  return HTTP 422.

---

## 3. Content Access

`access/contentRowAccess.ts` supplies the canonical row and guard reads that
Agent authorization uses. Source item full reads use the same row and
registered guard, with the caller’s existing oversight setting. The generic
content decision also applies the Research and Retrieval release gates for
Artifact reads.

All persisted content uses one read model. An active membership in the
resource's Space is required first; project_folder/project scope gates are applied
second; owner, visibility, and explicit grants are evaluated last. Visibility
has exactly three values: `private`, `space_shared`, and `selected_users`.
Unknown values fail closed.

Invocation Delivery and safe Invocation Snapshot records contain references,
budget decisions, semantic roles, and content hashes, not rendered prompt or
context bodies. Optional raw replay is stored only as a separately encrypted
Sealed Payload under a positive immutable retention control. It has no normal
product read path: a dedicated authorizer must revalidate and lock permission in
the payload-read transaction, successful plaintext access is audited before the
read returns, and deleted, expired, unauthorized, metadata-tampered, or
cross-Space reads fail closed.

### Creation context

User-initiated content creation has one access-owned authority:
`resolveContentCreationContext`. It resolves Space, Project scope, and initial
visibility as one decision. A creation inside an active Project requires
reading the Project (`canReadProject`; a Project the person cannot read is
answered 404, and a Space owner/admin role grants no implicit reading) and
writing it (`canWriteProject`, else 403), and produces
`(project.space_id, project.id, space_shared)`.
A creation with no Project context ignores the browsed Space and produces
`(the user's unique Personal Space, null, private)`. Request-supplied
`space_id` and `visibility` never override this result.

The operation core's server-only `userContentCreation` option applies the above
creation rule before key/policy admission for registered ungrantable human-only
draft commands (currently Source Recipe creation), plus exactly the named
user-only durable Source Monitor creation command `source.channel.create`.
Monitor creation retains its existing active/paused scheduler semantics; it
does not gain Agent authority or permission to run an external scan. It preserves principal and
origin, checks request and effective memberships, and records the browsed Space
only as audit metadata. It does not authorize cross-Space existing-content
reads/transfers or allow Agent/Run/approval commands to change their Space.

This rule applies across root resource types, including Agent/role
creation, Runs and conversations, Activity, Tasks/Boards, Memory,
Knowledge/Notes, Sources, and relation/academic objects. System materialization
and child-resource writes, including Reader annotations, do not invent a new
context: they inherit the source row's Space, Project, owner, visibility,
access level, and grants.

Reader annotations are the one deliberate exception (ADR 0013 decision 5).
They inherit their document's Project scope but default to `private` even on a
`space_shared` document, because a margin note is personal marginalia and full
inheritance would publish it the moment it is typed. The author may opt in to a
wider visibility, bounded by the document's own — an annotation can never be
more widely visible than the thing it annotates — and grants are inherited only
when the annotation itself is `selected_users`. An annotation in a PDF is private
or shared with the Project of its file, and nothing else (`READER.md` → Annotations in a PDF).

The user-facing access ladder is **only me → in this project → whole Space**;
`selected_users` is a separate explicit share. Moving an existing row into
another Project remains an explicit filing operation, and filing a personal
capture into a Project is `POST /me/filings` (section 8e).

The canonical in-memory decision, SQL predicate, resource registry, and grant
query live under `server/src/modules/access/contentAccess*.ts`. Explicit grants
are normalized in `content_access_grants`; module-local owner/visibility SQL is
not an authorization boundary. Enforcement applies at:

- list endpoints
- detail endpoints
- sub-resource endpoints (runs, artifacts, proposals attached to a parent object)
- export endpoints
- mutation endpoints (PATCH, DELETE)
- consolidation / process endpoints

Denials return 404 ("not found"), not 403 ("forbidden"). This is the correct fail-closed,
no-oracle behavior — the caller cannot distinguish "not found" from "not permitted."

`private` content is owner-readable, `space_shared` is readable to scope-eligible
members, and `selected_users` is readable to the owner and active same-Space
grantees. `access_level=summary` withholds full content from non-owners.
**It fails closed:** `bodyWithheld` (`access/contentAccessTypes.ts`) serves a
body only when the viewer's computed level is exactly `full`, so an
unexpected level value withholds. Every serializer that carries a body takes
only a row with the level computed: `WithAccessLevel<Row>` (Agents,
artifacts, activity, knowledge items, claims, knowledge sources, notes,
source items, evidence, post-processing decisions, memory), `VisibleRunRecord`
for Runs, or an explicit level for Run detail records. The base row types have
no level field, so a read path that forgot to compute the level does not
compile. Write responses (Agent, activity, source item, evidence, knowledge
source) are read back through the gated query, so they carry the writer's
level instead of withholding from their own author.

A summary viewer is withheld, on these surfaces:
- **Knowledge / Notes:** detail bodies, list previews, retrieval text, note
  `content_hash`, and note revision history (a summary reader gets 404 there).
- **Knowledge sources:** `raw_text`, `content_ref` and metadata.
- **Claims:** `claim_text`, `subject_text`, `normalized_claim_hash` (an
  unsalted hash of the normalized text confirms a guess at it) and metadata,
  and the claim evidence's quote and locator. The claim trajectory and the
  contradiction scan (`knowledge/claimReviewLoop.ts`) read the same level: a
  summary-level seed claim's subject text is not returned, and a
  summary-level claim's body is neither compared nor sent to the LLM judge,
  since a finding's reason quotes what two claims differ by and a
  `space_ops` report is persisted for the whole Space.
- **Item↔source links and item `source_refs`:** the link quote and note, and
  the evidence excerpt. Item↔source link lists also withhold the locator when
  either endpoint is summary-only and omit links to unreadable endpoints.
- **Activity:** `content` and `metadata_json`.
- **Inquiry:** Question/Hypothesis state and work notes; history, Steps,
  Signals, advice, and attention-derived reasoning require full Thread access.
  Titles/status metadata remain discoverable; retrieval returns only the root
  summary to summary readers, after both Project and Thread read gates.
- **Artifacts:** inline bodies and export. Source-derived copies also require
  full access to their live item/snapshot origin for body reads, including
  through Reader; historical artifact permissions do not bypass a demotion.
  Where such a copy is judged as an internal origin for a model release or a
  member's notice, that origin must be read in full as the person alone (no
  oversight), and a release pins and locks it with the copy.
- **Runs:**
  - `output_json`, and the turn / turn-stream body;
  - in `contract_snapshot_json`, the inputs the Run was given (workflow
    input, upstream node outputs, attachment manifest, definition of done,
    acceptance criteria); budget, source and policy metadata stay;
  - on `/trace`, the step input/output summaries, event summaries, and
    error text and metadata; Artifact and Proposal summaries retain their
    collection read gates and title withholding. Each collection selects its
    trace rows in one ordered query, without crossing pagination snapshots;
  - the free-text and JSON detail of attempts, supervisor decisions,
    evaluations, finalizations and verifications;
  - a Task's run list;
  - every derived copy: an Evolution evaluation case created from the Run
    (its baseline is the Run's `output_json`), an evaluation of a candidate
    Run, a workflow previewed or saved from the Run (or any of its child Runs,
    which `listChildRuns` returns with the viewer's level under the same
    content, Room and domain read gates as `getVisibleRun`), and a Reading
    method trial's output text. These callers check `bodyWithheld` on the
    `getVisibleRun` level and refuse (422) or return no text. The Evolution
    copies additionally require `ownRunBodyLevel` = `full` for the Run and
    each listed child — the caller's own level with oversight excluded —
    because oversight is audit and never a route to copy out. A child the
    caller cannot discover is omitted, never named in a refusal. Internal
    settlement, publication and the evaluation Job read `runs` directly.
- **Agents:** `system_prompt` on the Agent row, version snapshots, and every
  write response, which is computed for the acting user.
- **Decision Cases** (`decisions/caseService.ts`): `framing` and every
  Option, Criterion, score and Commitment; title, status and decision
  metadata stay, and the DTO carries `effective_access_level`. Every Case
  mutation (admission/receipt replay, execution, `decide`) uses
  `assertWritableSpaceObject`, so a `selected_users` grantee, a summary reader
  and an oversight admin read a Case but never change it.
- **Relations** (`relations/service.ts`): a person's `summary`, `pronouns`,
  `headline`; an organization's `summary` and `homepage_url`; identity
  values, note bodies, source-link `external_ref`/`note`, and affiliation
  role/title unless both endpoints are full. Names, status, kinds and
  structure stay; person/organization DTOs carry `effective_access_level`.

Reader
`research_notebook` uses the same `space_object` gate as Notes and requires
`full` to return a body; the Note's Source lineage must also admit the reader, for
the document and for its annotations, comments and positions. Project Folder
and project scope are independent from visibility. Space owner/admin roles may
manage access policy but do not bypass read policy **by default**; the single
exception is the creation-time, immutable Space oversight mode (below), scoped
to reads within that Space.

Every persisted context-snapshot item records the source content's owner and
visibility, taken from the canonical retrieved row rather than the instructing
user. The Run aggregates those rows into `context_taint_json`: the
narrowest input visibility and the distinct owners other than the instructing
user. Durable Run outputs consume that summary. An output influenced by another
user defaults to `selected_users` for the instructing user and contributing
owners; a direct visibility widening is rejected. Publication to the whole
Space uses an `egress_review` proposal and requires an unrevoked
`egress_granting_user` approval from every contributing owner before the
proposal applier may widen the target.

Successful reads through the registered content boundary are privacy-audited
in `content_access_logs` only when `viewer_user_id <> owner_user_id`; a database
CHECK makes owner-read rows impossible. Retrieval audits only final,
live-revalidated results, never filtered candidates. Ordinary detail reads audit
through `recordDetailRead` (`access_type = 'detail_read'`) on Task, Activity,
Artifact, and note/`space_object` fetches (Decision Cases and relation
people/organizations and their sub-resources included; their lists record
the full-level rows they serve in one batch as `list_read`, and a failed audit
answers 503 instead of serving the body; write-path authorization reads are
not recorded), so a demotion disclosure does not
report an empty reader list for content that is read through a detail endpoint
rather than through retrieval. The resource owner is the
only default reader of these logs (`GET
/api/v1/content-access/{resource_type}/{resource_id}/access-logs`). The existing
retention scheduler prunes this shared table.

Visibility demotion is forward-only. Narrowing a resource first requires an
owner-only disclosure request that lists recorded readers, Runs whose immutable
Invocation Snapshot source refs consumed the resource, and artifacts/proposals from those Runs
that remain non-private, with UI links. A listed Run, artifact, or proposal the
owner cannot read appears by pointer only, never with its instruction or title;
a Run's title is its instruction, so it needs full-level access (a summary
reader gets the pointer). Owning the source never authorizes the objects it
names. Creation, readback (including an expired or consumed disclosure) and the
confirming recompute apply one title decision to every entry, each by that
object's own detail reader: `runReadSql` plus the Run's full level;
`artifactTitleReleased` (Artifact ACL, Run Room, Source-derived gate, research
and retrieval/report release); `proposalTitleReleased` (Proposal ACL, Run Room,
report-derived release). A revoked grant, a move to private, a lost Project
membership, a withdrawn Source consent or a withheld report therefore leaves
only the pointer, while an ordinary summary-level output keeps its title. An
Artifact whose research origin is unavailable or requires reconciliation also
keeps only its pointer so the disclosure can proceed.
Creation and readback each run in one transaction. That transaction
share-locks the named objects' whole read closure in one global order
(`lockDemotionReleaseClosure`, see DATABASE_AND_TRANSACTIONS), taking a Room
before its members, Runs, groups and conversations as the Room writers
(roster, context reset, "Continue anyway") do. It re-reads
ownership and every decision after the locks and builds the response before
commit, so a concurrent revocation is either seen or waits. The stored
snapshot is not rewritten by reads; it stays what confirmation compares
against.
The subsequent policy update must carry
the short-lived confirmation id. Confirmation locks the disclosure, recomputes
the exposure inside the policy transaction, rejects any changed snapshot, and
consumes the id atomically with the update. Admin policy-management authority
does not authorize confirming another owner's demotion.

### Additional project scope (cross-Project sharing)

Project scope is the one gate a per-user grant cannot reach past: it is a hard
AND evaluated before visibility and grants, so an object owned by Project A is
unreadable to a non-member of A however many grants exist. Widening it therefore
needs its own term, declared rather than hand-written (B12G).

`ContentAccessibleDeclaration.projectShare` names a table, a resource column, a
project column and a revoked column; the registry composes an `OR EXISTS (…)`
inside the project-scope conjunct from those identifiers, and callers never pass
SQL. Exactly one resource declares it — `space_object`, backed by
`space_object_project_shares`. **Where it is not declared the term is not
emitted at all**, so every other resource's predicate is unchanged rather than
equivalent (`server/test/contentProjectShareDeclaration.test.ts`).

What a share is and is not:

- It widens **scope only**. `visibility`, `access_level` and
  `content_access_grants` are separate conjuncts evaluated afterwards, so
  sharing a `private` object into a Project does not make that Project's members
  able to read it. A share removes the Project barrier; it is not a grant, and
  it carries no access level.
- **Governance ownership does not move.** `primary_project_id` stays with the
  Project that first held the object.
- Both directions are writes: opening an object to a Project requires write
  access to that Project *and* to the one that owns the object, so a member of B
  cannot pull A's note into B.
- It is never a side effect. The note placement path refuses a cross-Project
  placement with `409 note_cross_project_share_required` until the caller
  re-issues with the share confirmed, and the drag/reorder path refuses
  outright — a permission change must not be disguised as a drag.
- Revoking withdraws the share **and** the object's placements inside that
  Project's folder subtree, so that Project's tree is never left with rows its
  members cannot read.

Boundary coverage: `server/test/noteCrossProjectShareDb.test.ts`.

Memory is the one resource whose access change is not a column update: who
may read a version is part of what it was, so `PUT /content-access/memory/:id`
is owner-only (a Space owner/admin who can see someone else's entry cannot
widen it) and the Memory applier writes a new version carrying the content,
provenance and the new grants (`modules/memory.md`). The receipt names the new
version's id.

The three content-access writes are core operations
(`server/src/modules/contentAccess/operations.ts`; human API only, keyed):
`content.access.update` (`PUT /content-access/:type/:id`),
`content.demotion.disclose` (`POST .../demotion-disclosures`) and
`content.publication.request` (`POST .../publication-proposals`, the canonical
`egress_review` proposal, gate class `exposure`). Authority is the
ContentAccessService rule (owner, or Space owner/admin; disclosure owner only)
with the person's membership held until commit; grantee memberships are locked
`FOR SHARE`, so a concurrent exit refuses the grant. Receipts carry identities
only: the policy is reread through `GET /content-access/:type/:id` and a
disclosure's recorded exposure through the owner-only
`GET .../demotion-disclosures/:confirmationId`. The disclosure and taint codes
(`demotion_disclosure_required`, `demotion_exposure_changed`,
`context_taint_approval_required` with `required_approver_user_ids`) are typed
refusal metadata.

On `space_shared` resources, `content_access_grants` rows are per-user
disclosure *upgrades*, not narrowing: the effective level is the widest of the
resource's own `access_level` and any active grant for that viewer (a
`summary`-base resource can grant a specific member `full`; a grant never pulls
a `full`-base resource down to `summary`). On `selected_users` resources, an
active grant's `access_level` is authoritative for the grantee — it is not
narrowed by the resource's own `access_level`.

Space membership roles remain separate from persisted policy rows. Shared role
helpers live in `server/src/modules/access/roles.ts`, and route-level
owner/admin responses are centralized in `server/src/modules/routeUtils/access.ts`.
These helpers do not replace `PolicyGateway`; sensitive action gates still go
through the policy module.

### Types with a guard

The rules above judge one row by its own policy. A content type whose rows also depend on something else
declares `guarded` in `ontology/entities.ts`, and its module registers a `ContentPolicyGuard`
(`access/contentPolicyGuards.ts`) from its init path. Today that is `reader_annotation`: an annotation in a
PDF is readable only to who reads that version of the file now, and only its author manages it.

- `contentDecisionFromDb` and `contentOwnerFromDb` ask `readable` after their own answer, with or without
  oversight. A Task link to such a type asks it too.
- Policy, access logs, disclosure and `content.access.update` ask `manageable`, otherwise 404. A Space owner or
  admin is no exception. An update first takes the guard's locks (`lockForUpdate`), then its rules
  (`checkUpdate`, 422), then the ordinary steps.
- The guard asks for the person alone, whatever oversight the caller allows, and answers for the rows it covers;
  for others everything stays as without one. While a guarded type has no guard registered, all of these deny.
- A covered row takes no demotion release closure, because it reaches no Run; an exposure that names one is
  refused with `demotion_exposure_changed`.
- The three `content.*` operations authorize before they lock the person, since Projects are locked before people.

### Space oversight modes

A Space chooses, at creation time only, how much read visibility its
owner/admin members get over other members' otherwise-private content within
that same Space. The mode is one of `none` (default), `summary`, `content`,
`full` — strictly increasing capability — stored on `spaces.oversight_mode`
and immutable after creation. Personal Spaces are always `none` (there is no
request body in the OAuth-bootstrap creation path, so the column default is
the only enforcement). The mode is visible to every member of the Space
(transparency requirement); there is no admin toggle and no update path that
accepts the field.

Oversight is implemented inside the canonical predicate
(`contentAccessSql` / `contentAccessLevelSql` / `decideContentAccess` in
`server/src/modules/access/`) as a widest-wins merge with the ordinary
visibility/grant result, so every registered content resource type inherits it
from one place — not a per-resource special case. Concretely, for an active
owner/admin member of a Space with oversight enabled: `summary` mode
contributes `summary` access to that member's otherwise-invisible content;
`content` and `full` both contribute `full` access to ordinary content.
`highly_restricted` memory is the one gate oversight does not automatically
pierce: only `full` mode pierces it (`memoryReadAuth.ts`); `none`, `summary`,
and `content` all still deny it, and neither an owner's explicit grant nor a
lower oversight mode pierces it either (sharing `highly_restricted` content
requires an explicit, auditable sensitivity downgrade by its owner, not an
oversight escalation).

A read that needs the row in full uses `contentFullReadSql`: the read predicate
and a level of `full` as one condition, which names the viewer's grant and
oversight once. Do not write `contentReadSql(…) AND contentAccessLevelSql(…) =
'full'` in a gate that others nest; the repetition multiplies with each level.

#### How the SQL form is written

A gate is never pasted into another gate as text: nested, that once made statements of 150,000 characters, which
PostgreSQL parses and plans anew each time. The builders in `access/` compose database functions instead
(the access-rule step in migration `0026_project_work_docs_reading_and_execution.sql`), of two kinds:

| Kind | Functions | For |
| --- | --- | --- |
| Inlined: `LANGUAGE sql`, planned as part of the statement | what a person belongs to, reads or holds (`access_spaces`, `access_projects`, `access_grants`, `access_overseen_spaces`, …), the entitlement to a Source connection, one Source item (`access_source_item` by subscription, `access_source_document` by the connection's consent), snapshot or Space object by id, the Runs behind a workspace change set (`access_change_contributors`) | a rule that every row of a list asks |
| Called: `LANGUAGE plpgsql`, keeps its own plan for the life of a connection | `access_reads` (any content resource by id), `access_run_room`, and the rules that nest others: `access_research_outputs`, `access_source_context`, `access_source_origin_level`, `access_pdf_text_level` | a referenced row, or a rule behind a cheap condition that few rows meet |

- The row that a statement lists or locks keeps `contentReadSql` or `contentFullReadSql`. A call for each row makes a
  scan of a long list many times slower, and the recheck after a lock wait must read the locked row's own columns.
  An inlined function over the row's columns is no way around it: PostgreSQL then looks up the viewer's Spaces,
  Projects and grants again for each row instead of once (20,000 rows: 200 ms for 10 ms). So a statement carries
  700 to 1,400 characters of rule for each kind of row it lists. Do not write such a rule twice in one statement: name its
  result once, in a CTE or a `CROSS JOIN LATERAL`.
- A row reached through another one uses `contentReferenceReadSql` (a Run it came from: `runInheritedReadSql`).
- All functions read with the caller's rights: no `SECURITY DEFINER`, no `SET`. An inlined one with either, or one not
  `STABLE`, would be called instead.
- `contentRuleSql` is the one text of the content rule. The functions are generated from it and from the lists it names
  (`src/composition/accessRuleFunctions.ts`), so a changed rule needs a migration
  ([Migrations](../../server/migrations/README.md#access-rules-as-functions)).

Owner-only rows are the second exception. An entity's content-access
declaration may carry an `ownerOnlyPredicate` (`ontology/entities.ts`); rows it
matches are readable by their owner alone — the space-shared, grant and
oversight branches of `contentAccessSql` do not apply, and the access level is
`deny` for anyone else, in every oversight mode. Today it marks the owner-only
Proposals (`OWNER_ONLY_PROPOSAL_TYPES`, among them the Gmail monitor draft and
`file_share`, which names a private file), the Gmail match reminder
(`OWNER_ONLY_ALERT_KINDS`), the Run that drafted such a proposal or showed it
again (`proposal_card_placements`; its trace, turn, I/O and tool results name
the draft), a Run that may read the owner's
mail (`OWNER_ONLY_RUN_TOOLS`) and every later Run of a conversation holding
sensitive reads (`sensitive_conversation`, [ADR 0030](../decisions/0030-plugin-agent-data-access.md#vendor-session-isolation-and-reset-fencing)): what a person is waiting for in
their own mailbox, where an oversight read is itself the disclosure. Only the
owner manages such a row's access, and it is never widened (409
`owner_only_content`). Readers that do not use the
predicate apply `contentOwnerOnlySql` themselves — among them a Run's
authorization requests, which an owner-only Run lists and lets decide to its
owner alone (`authorizationRequestService.ts`)
([Sources → New-mail monitors](../modules/sources.md#new-mail-monitors-gmail-v2-first-version)).

Oversight applies to **reads only**. It does not extend to publishing,
visibility changes, grant management, proposal creation, or any other write
path — those keep their current owner/role requirements. In particular,
`contentAccessSql` / `contentAccessLevelSql` / `contentReadSql` take an
`includeOversight` flag (default on) specifically so that queries whose output
becomes a new, more-widely-visible artifact can opt out: project public
summary generation (`projects/publicSummaryGenerator.ts`) passes
`includeOversight: false` on every candidate query, because its output can
be published and readable by the whole Space — an
oversight admin's own extra visibility must never leak another member's
private content into that space-wide artifact. A **thread reference** does the same
(`rooms/threadReferences.ts`, through `importedSessions/read.ts`): a person may
open a colleague's private transcript by oversight, which is audit, but copying
it into a thread other people read is publication, so the copy is read with
`includeOversight: false` under the attacher's own identity. See "Copying
content across an audience boundary" below.

Retrieval and per-run context injection do inherit oversight by design (an
admin-initiated run may compile other members' otherwise-private content into
that run's own context/output, scoped to that run), which is a deliberate
consequence of the same canonical-predicate mechanism, not a separate
feature. Person-private derived Runs whose domain promises their starter alone — reading-method
generations and trials, and plugin Note drafts — add a domain read gate on
`getVisibleRun`/`listRuns` that admits only the instructing person, so oversight
does not reach their output; such a domain must not claim privacy for anything
oversight still reads (a plugin Note draft saves only into a Note no other member
reads with oversight included, decided under the Note root, Space and audience
locks in the save's transaction — a member who joins the Space meanwhile waits on
the Space audience fence, see below — and the saved Note inherits the inputs' Source
lineage, pinned to the Sources it was derived under, so later sends keep the
Sources' egress consent and later body reads their reader consent).

**Space audience fence.** A decision resting on a Space's whole current
membership (who besides a person reads an object, Space oversight included) holds
the Space row `FOR SHARE` before it enumerates the members, and every writer that
adds an active Space membership — invitation acceptance (`acceptInvitation`) and
invited registration (`RegistrationService.complete`) — first takes the same row
`FOR NO KEY UPDATE` (`access/activePerson.ts` `lockSpaceAudienceForChange`). It is
the Space-level counterpart of `lockProjectAudience` /
`lockProjectAudienceForChange`: a new member, an oversight admin among them, joins
before the decision reads the members or waits until it commits.

**Source lineage of Note bodies.** A Note's Source lineage (its own
`source_item`/`source_snapshot`/`extracted_evidence` provenance, including lineage
inherited from the Notes its text was derived from, with any pinned connections)
answers for its body on every read, as retrieval's Source gate does:
Knowledge's single-Note entries (`getNoteRow`: detail, history, links, shares and
the mutation gate), the plugin Note read/release gate (`referenceReadable`), a Project's Knowledge
review summary counting a Note's revalidation results, a content-egress notice naming a Note, the
Reader `research_notebook` document with its annotations, comments and positions,
the Project Research notebook (`getArea`; ask-AI and notebook-chat context, rechecked
before each provider attempt of a queued Run, retries and corrections included) refuse
a viewer (or an Agent acting for them) that a lineage Source no longer admits
(`retrieval/sourcePolicy.ts` `sourceLineageReadable`; a missing or archived Source
denies). Ask-AI and notebook chat also freeze the Sources their prompt was built
under (each selected item's connection; the lineage connections of each Note whose
body was copied, Ask-AI's target Note included) and check them beside the live
lineage at every attempt and publication, so a rebind or detach after queueing never
drops the original Source. Admission holds every lineage entry of the copied Notes
`FOR SHARE` before reading their bodies, so a concurrent rebind or detach cannot
separate the copied body from its frozen Sources. A Run that froze them incompletely
is refused, and a notebook follow-up omits every earlier answer not tied by its
message row to a Run with that evidence (metadata-only or unattributed answers
included) rather than back-filling it from current bindings. Selected excerpts use full Source-item access
(`sourceItemFullContentReadClause`) at every read, send and audience check.
Automatic writes keep that policy or are refused: a notebook-chat
write-back inherits its context Notes' lineage (`inheritNoteSourceLineage`; an
in-place edit re-pins the target Note's own lineage too), a
directly selected excerpt written by notebook chat or Ask-AI adds pinned
`source_item` lineage (`recordNoteSourceItemLineage`), and the write is refused when
a reader of the written Note does not read those Sources or the lineage cannot be
kept. A monitoring comparison, whose outputs are Project-shared, never takes a Note
with any Source lineage as its `understanding` baseline (at queueing, before each
attempt, and again before a terminal result is merged by the standing or focused
publication; a Run without a frozen baseline id is refused at each point). The
focused publication rechecks every staged batch's Run, refusing a staged result
whose Run is unknown; before it, the generic Project Operation read withholds the
staged results' text and Run mapping, keeping only their count and item ids. The
same boundary holds for the batch Runs, focused and standing alike:
`PgRunRepository.getVisibleRun` and `listRuns` cap a comparison batch Run at
`summary` for every viewer (`isMonitoringComparisonRun`), as do a Task's Run list and
`runViewFor`, so Run detail, I/O, lists, trace and the turn stream keep its status and progress but never its body; only
the comparison publication paths, reading `runs` directly, release its results.

Oversight does not pierce project_folder/project scope gates, source consent
gates, **the Room boundary**, or any other post-visibility deny gate besides
the `highly_restricted` exception above. A Room is a visibility boundary
([ADR 0018](../decisions/0018-room-as-visibility-boundary.md) decision 3), and
because oversight sits *inside* the visibility disjunction it would otherwise
admit an admin who is a member of the Project but not the Room. Every read of
Room-derived output therefore carries `roomRunReadAccessSql` alongside
the content predicate (which also ANDs the Run's conversation audience,
`roomConversationAudienceSql`, for a conversation frozen when someone joined
without its history, [ADR 0018](../decisions/0018-room-as-visibility-boundary.md#6-conversation-history-on-room-join)), so a list cannot show what its detail page then 404s
on. It is applied by `runs.listRuns` and `runs.getVisibleRun`; the Home and
cross-space Run lists and the failed-run count, and the Home Proposal and
Artifact lists (`access/contentAccessSql.ts`'s `runReadSql`,
`proposalReadSql`, `artifactReadSql`, which `frontendSupport` calls); the Project Pulse in-progress count; and the canonical
Proposal and Artifact repository reads. It also gates Proposal accept, reject
and egress approval (`proposals/applyService.ts`), so widening it widens a
write authority. The predicate has no mainline exemption even
though the mainline's `room_user_members` row is written lazily, on first open
of the Project. Not seeing a mainline Run until you have opened the Project
once is stricter and self-healing; exempting the mainline would have let a
Project member who never opened it decide that Run's Proposals.

Some reads are covered by their parent rather than by this predicate.
`listRunIdsForGroup`, `listArtifactIdsForRuns` and `listProposalIdsForRuns`
sit behind `requireReadableGroup`, which checks Room membership directly.
`listTaskRuns`, `listTaskArtifacts`, `listTaskProposals` and
`listTaskEvaluations` carry both terms: the content predicate and the Room term,
through the shared `runReadSql` / `proposalReadSql` / `artifactReadSql` in
`access/contentAccessSql.ts`. An evaluation and a Project work event are judged
by the Run that produced them (`runInheritedReadSql`), and a work event names
its Run inside `data_json`. The Board and Task work-view run, evaluation, and
output columns (`boardReadModel.ts`) read through the same helpers, so a shared
Task cannot surface another member's private Run status, evaluation summary, or
output types — from a Room or otherwise. Task dispatch refuses a `session_id`
that names a Room conversation, so no Room-scoped Run reaches `task_runs` in the
first place; the Room term on those lists is the second of the two.

**The close gate is computed in the asking person's view.** `taskCompletionState`
and `missingRequiredOutputs` take a required viewer: an optional one meant a
caller that forgot it judged the Task against the whole ledger, so a close that
succeeded, or a shorter `missing` list, told the person that an evaluation or an
output they cannot see exists. The settlement worker, which decides what actually
happened to a Task and must see every output, says so by name
(`missingRequiredOutputsForSettlement`). `listPolicyDecisionRecordIdsForGroup`
and the group timeline's `listDelegations` join each delegation's parent (and
child, when present) Run and apply the Run content predicate, so a readable
group does not leak PDR ids or delegation text from a private child Run. The daily-report artifact
reads (`dailyReports/`) carry no Room term either; in practice they are
restricted to the viewer's own non-Room artifacts, but they have not been
audited against this rule. Cross-space reads always fail regardless of oversight;
targeted publications (8c), capture relocation (8f) and the file copy (8i) are the only cross-space transfer
paths.

### Usage events

`token_usage_events` is registered as `token_usage_event` in the canonical
content resource registry. Direct user and CLI-import events are private and
owned by that user. Run/Agent-backed calls snapshot the source resource owner,
project_folder/project scope, visibility, disclosure level, and active disclosure
grants for both `selected_users` and `space_shared` sources at call time. Ownerless events are accepted only for an explicit
Space-system task and must be `space_shared`.

Every user dashboard query applies the canonical SQL predicate to event rows
before aggregation. `summary` access contributes only to a de-identified
summary group; event, session, dimension, and budget-subject details require
effective `full` access. Detail filters also exclude summary-only rows to prevent
filter-difference inference. Space owner/admin and instance-admin roles do not
bypass this predicate. The instance-admin operations endpoint returns only
aggregate totals and no user, prompt, run, session, or source-resource dimensions.

### Imported CLI history

`imported_sessions` is registered as `imported_session` in the canonical
content resource registry. A session imported from a paired host lands with the
visibility its owner chose at import time and is read through the canonical
predicate like any other Project content — a shared one by Project members, a
private one by its owner alone, with a fail-closed 404 and no existence oracle
either way.

Two rules are specific to it and are load-bearing:

- **A transcript requires effective `full` access, not merely a non-deny
  decision.** `summary`, which oversight grants an admin over a colleague's
  private content, does not open one: the transcript *is* the content, and this
  is someone's own terminal history.
- **Only sessions at `space_shared` can be extracted from.** A Project Brief has
  no per-object visibility, so a private session feeding extraction would
  publish its content to every Project member through the Brief. This is
  enforced in the extraction query, not by the caller.

Mutating paths — importing, changing a Location's import policy, changing a
session's visibility, deleting — additionally require the host's registered
owner ([ADR 0016](../decisions/0016-control-plane-execution-hosts.md)'s hard
rule), except that a session whose Location has since been unregistered stays
administrable by its owner so unbinding a folder cannot strand its history.
See [modules/imported-sessions.md](../modules/imported-sessions.md).

### Copying content across an audience boundary

A **thread reference** copies content a person picked into another thread. It
is the one path that deliberately moves content between audiences, so it is
gated twice.

The copy is read under the **attacher's own identity**, with
`includeOversight: false`. Oversight is audit; a copy other people will read is
publication, and an admin's audit reach must not become a route to publish.

Where the destination's audience is wider than the source's, the attach is
**refused** with a coded 409 naming `gains_access_user_ids`, and proceeds only
when the request confirms it. The confirmation is server-enforced, not a client
courtesy, and it must name people — the client echoes back the ids the refusal
gave rather than a bare `true`, because a roster can grow in between.

Audiences are computed by asking the read gates themselves, never by a second
description of them — the roster is not the mainline's audience, and a Room
membership is not a Project readership. Which gate answers for which kind of
source is [modules/rooms.md](../modules/rooms.md)'s to state, and stating it
twice is how the two drift.

Reading original records from an imported reference requires full source
access for the Run's instructor and all current conversation readers.
Admin oversight does not grant this access.

See [modules/rooms.md](../modules/rooms.md) and
[ADR 0018](../decisions/0018-room-as-visibility-boundary.md).

### Work authority (scheduled and automatic work)

One decision, `decideWorkAuthority` (`server/src/modules/access/workAuthority.ts`,
[ADR 0040](../decisions/0040-project-work-authority.md)), answers `view`, `manage`,
`execute`, `write` and `notify` for a work item. Each answer has a fixed reason and next step.
An Agent acting for a person must also be admitted to the Project (person ∩ Agent).
Ownership (`project` / `personal` / `system`) is explicit and stays separate from
creator/modifier audit, the execution basis (resource offer and consent), credentials and
run version. Project work never borrows an admin's or a departed person's permissions.
The notification conversation never widens who reads. Personal work is managed by its owner
only. Surfaces show the decision; they do not compose their own.
Every schedule control path (Agent tools, owner cards, the `/automations` center's
`work.center.control`) reaches a kind's adapter only through `scheduleTarget()`
(`monitoringStatus/scheduleTargets.ts`), which decides `manage` before a change or run and
`view` before a stored answer; `server/test/workAuthorityBoundary.test.ts` fails a direct
adapter import or an unregistered kind. Failure notices (`access/workFailureRouting.ts`) go
only to people the decision names and never carry titles or content.

### Commands on shared records

Reading a record and acting on it are different standings. Each kind of
command has one authorizer, and every path that issues the command goes
through it:

- **Agents.** `assertAgentOwner` (`agents/agentAccess.ts`) gates identity,
  config and version restore: the owner; for an unowned system-managed Agent,
  the Space's owner or admin; never the Assistant. `canConfigureLoadedAgent`
  decides runtime profiles, system resources, and Agent-scope asset versions,
  pins, Skill overlays and binding proposals: the same people, except that a
  managed Assistant's belong to its one configurer (`canConfigureAssistant`),
  never to a Project writer or Space admin by role. An automation may name only
  an Agent its creator can read.
- **Inquiry Threads.** `assertThreadReadable` (`inquiry/threadAccess.ts`) is the
  root's content predicate, 404 on refusal, on every Thread path: sub-resources,
  signals and candidates, advice, retrieval, and knowledge extraction and
  promotion. Its purpose argument keeps Space oversight to reads: a change needs
  the person's own reach, and a publication such as a Delta Brief draws only on
  Threads shared with the Space. Only a Thread's owner reassigns it; a child or
  superseding Thread, and a Knowledge candidate taken from a Thread, start no
  wider than their source.
- **Runs.** `authorizeRunCommand` (`runs/runCommandAuthority.ts`) gates
  execute, stop, finalize, resume and abandon: the Run is visible, and the
  caller is its owner or instructing person. Granting a policy pause's approval
  is decided instead by approval authority over the recorded risk
  (`roleMayApproveRisk`). A child Run's parent must be readable by its creator,
  child lists apply the Run predicate, and a person-started create refuses
  `trigger_origin` and `run_type: system`.
- **Proposals.** `authorizeProposalDecision` gives accept, reject, rollback and
  egress approval one reach rule (same Space, the decision's state, readable,
  inside a readable Room for a Run's proposal); each decision adds its own
  authority.
- **Roles.** `assertCanGrantRole` (`access/roles.ts`) gates every role grant: a
  known role, no higher than the granter's, and owner only from an owner — Space
  invitations and Project member add, role change or removal (taking a role away
  needs the standing to grant it). Room roles never come from a request:
  invitations add `member`, and only the current owner transfers ownership. The
  one other way to Room ownership is claiming a suspended Room — one whose owner
  can no longer write the Project — by the Project owner or a Space owner/admin,
  a recovery path rather than a grant between people.

---

## 4. Session Access Policy

Public `/sessions*` conversations are non-Room sessions owned by one user
within a space. Room conversations are shared, Project-bound aggregates and
are readable/writable only through `/rooms/{roomId}/conversations/*`.

- `GET /sessions/{id}` requires authentication. `space_id` and `user_id` are extracted from
  the request identity and forwarded to `PgSessionRepository.getSession()` as SQL filters.
- `GET /sessions/{id}/messages` follows the same pattern.
- `GET /sessions` lists only the caller's own active direct sessions in the
  request Space (Project-bound ones only while that Project is readable). Each
  row's `agent_id` names the Agent the chat is held with (recorded Agent, else
  its bound backend, else its latest Agent reply's Run), or null. It grants no
  Agent read: opening the chat still reads that Agent through its own gate.
- A cross-space request returns 404 (session not found in that space).
- A same-space non-owner request returns 404 (session belongs to a different user).
- A Room session returns 404 on every public `/sessions/{id}` read, message
  write, and reflection command. RoomService rechecks active Room membership
  and the Project ACL before its own reads and dispatch.
- Public `POST /sessions/{id}/messages` accepts only `content`; the server
  assigns `role='user'` and does not accept client metadata. Assistant role,
  Run identity, artifact references, and action previews are server-owned.
- An unauthorized request must not return any message content.
- Room `room_display = internal` instructions stay off the human transcript,
  the Project conversation list preview/count, and conversation summaries.
  Agent replay reads them.

Enforcement is at the SQL query layer: `Session.space_id == space_id`,
`Session.user_id == user_id`, and `Session.room_id IS NULL` are all applied as
WHERE-clause filters. Room-specific repository commands use the Room,
conversation, Project, and membership relations as one scope.

---

## 5. Task Access Policy

Tasks enforce visibility on all read, mutation, and sub-resource paths.

- `GET /tasks` and `GET /tasks/{id}` use the canonical content predicate.
- `PATCH /tasks/{id}`, `DELETE /tasks/{id}` (a soft delete), and `POST /tasks/{id}/runs`:
  visibility enforced before mutation.
- Sub-resource endpoints (`GET /tasks/{id}/runs`, `/artifacts`, `/proposals`): the
  route resolves the caller with `resolveIdentity` and calls the identity-scoped
  `PgTaskRepository` method (`listTaskRuns`, `listTaskArtifacts`,
  `listTaskProposals`), which checks task visibility before the sub-resource
  query.
- `GET /boards/{board_id}/tasks`: task visibility is applied per-row to the
  result set before returning. Private tasks are filtered from the board view
  for non-owners.
- `GET /boards`, `GET /boards/{board_id}` and its `/tasks`: a Board of a Project,
  or of a Project's folder, is read only by who reads that Project
  (`boardReadableSql`, over the shared Project and folder predicates). The list
  applies it before its total and pages; the other two answer 404. One Board is
  judged and read, with its columns, in one snapshot. A Board of no Project is
  the Space's own.

Private tasks are not readable by same-space non-owners.

---

## 6. Activity Access Policy

Activity records enforce visibility on read, mutation, and consolidation paths.

- `GET /activity` and `GET /activity/{id}` apply the canonical SQL predicate.
- `PATCH /activity/{id}/review` and `PATCH /activity/{id}/archive`: `viewer_user_id`
  forwarded to the service; non-owners of a private record receive 404.
- `POST /activity/{id}/consolidate`: `svc.get(activity_id, space_id, viewer_user_id=…)` is
  called before consolidation begins; non-owners of a private record receive 404.

An unauthorized consolidation attempt must not create proposals. If visibility check fails,
the handler returns 404 before calling the consolidation service.

---

## 7. Proposal and Memory Boundary

Activity does not directly become active memory:

1. `PgActivityConsolidationRepository` creates **proposals** from activity records.
2. Proposals must be reviewed and accepted via `POST /proposals/{id}/accept`.
3. `ProposalApplyService` handles the durable mutation — the only path through which
   activity-derived content becomes memory.

Additional invariants:
- Proposal apply is space-scoped: `accept(id, space_id=…)` returns None on space mismatch.
- Proposal types with no registered applier raise `UnknownProposalApplierError`
  (422, `proposals/applierRegistry.ts`) and leave the proposal in `pending` status.
  The fail-closed behavior is tested.
- Memory writes require policy/proposal gating: there is no public direct-write
  active-memory path accessible without policy enforcement.
- Person-facing run create (`POST /api/v1/agents/:agentId/runs` and Task
  dispatch) always records `trigger_origin = manual`. The client cannot label a
  live turn as unattended to apply a persona without in-turn owner review, or
  treat an attended write as automation. Unattended origins are stamped only by
  scheduler and automation writers.
- A persona write applies from an unattended Run only when the person
  responsible for that work — the root Run's `instructed_by_user_id` — is the
  Agent's owner (ADR 0003 §5). Another member's Automation, autonomy tick or
  job leaves a proposal pending for the owner, exactly as their turn would, so
  scheduling work against an Agent is not a way to rewrite what every Room it
  sits in will see. Unattended writers stamp the responsible person: firing an
  Automation without supplying a prompt runs the Automation owner's configured
  prompt and is instructed by that owner, not by whoever pressed fire. That
  holds for the two targets that run an Agent — `agent_run` and `workflow`.
  The retrieval-maintenance, context-ops and information-digest targets still
  stamp the firing person on their `automation` Runs; those Runs run in
  process, dispatch no system action and reach no memory write, and their
  person is the owner of the owner-private output they produce.
- Publication import of a memory snapshot writes through
  `PgMemoryApplyRepository.applyPublicationImport`: a new private user-scope
  row attributed to the importer, with user-confirmation provenance. It does
  not insert `memory_entries` from the publications adapter, and it cannot
  import agent-scope types.
- `PgMemoryApplyRepository.applyOnly()` (ahead of `applyCreate()` / `applyUpdate()`) blocks grant-derived proposals
  from applying to non-personal target spaces without prior egress approval.

### Project-level memory access (retrieval surfaces)

Memory rows may carry a `project_id`. The **memory retrieval** surfaces
(`POST /memory/retrieval/search` and `POST /memory/create-safety`) enforce
project membership inside the memory adapter's `revalidate` gate, in addition to
`canReadMemory` + summary-only redaction:

- Personal space (single member): the sole member can access every project.
- Shared (team/household) space: the project `owner_user_id`, or a user with an
  `active` row in `project_members`. Everyone else fails closed.
- `project_id = null` memory is not project-gated. A missing/deleted/cross-space
  project fails closed.

The gate covers **all user-facing memory read surfaces**: the retrieval surfaces
(adapter `revalidate`) and the `PgMemoryReadRepository` paths (`GET /memory`,
`GET /memory/{id}`, `POST /memory/search`, batched after `canReadMemory`).
Membership is managed via the projects module
(`GET/POST /api/v1/projects/{id}/members`, `DELETE …/members/{userId}`; add/remove
require the project owner or a space owner/admin).
Proposal apply preserves the same association: memory proposals carry
`proposals.project_id` through to `memory_entries.project_id`, after validating the
project still exists in the proposal space. Missing/deleted/cross-space projects
fail closed before any active memory row is created.

### Project public summaries (high-level discovery)

The project public summary is a separate discovery layer, not a bypass around
project memory ACL. Its published snapshot
(`project_public_summary_publications`) is intentionally readable within the
current space and indexed as retrieval object type `project_public_summary` so
projects can inspire each other at a high level; the draft
(`project_public_summaries`) is read only by Project writers.

Public-summary writes require project writer authority: the project
`owner_user_id`, a space `owner`/`admin`, or an active project member role of
`owner`/`member`. A project member role of `viewer` can read concrete project
memory through the memory ACL but cannot mutate project metadata or public
summary rows.

**Publish governance.** A write saves the draft and bumps its
`draft_version`; readers see nothing new. Publishing a named draft version as
the space-public snapshot, or revoking it, requires project-**owner**-level
authority — the project `owner_user_id`, a Project member with role `owner`, or
a space `owner`/`admin` (`assertProjectOwnerLevelForMutation`, inside the
publish transaction). The draft row is locked and its version compared there, so
a draft edited between review and approval is refused (409) rather than going
public unreviewed. A project `member`/writer and the draft generator only ever
write the draft.

**Database-level consistency.** `projects` has a composite candidate key
`UNIQUE (space_id, id)`; `project_public_summaries` and `project_members` carry
a composite FK `(space_id, project_id) → projects(space_id, id)`. A summary or
ACL row cannot be associated with a project in another space even via raw SQL.

**Project metadata visibility.** `projects.settings_json` is free-form
configuration and may hold private operational detail; `GET /projects` and
`GET /projects/{id}` redact it to `null` for non-writers. `name`,
`description`, and `current_focus` remain space-visible descriptive metadata.

The summary payload must stay redacted: `summary_text`, `topics_json`, and
`highlights_json` are high-level fields; `source_refs_json` is pointer metadata
only. It must not embed raw private memory, memo/document excerpts, artifact
payloads, Project Folder file content, or other concrete project content. The
Projects search route only permits `project_public_summary`, so it cannot be
used to probe Knowledge or Memory retrieval projections.

The draft generator
(`POST /api/v1/projects/{id}/public-summary/draft`) follows the same writer
authority rule and writes only the draft. Its prompt version is
`project_public_summary.prompt.v1`; provider routing uses auxiliary task
`project_public_summary` unless the request supplies a model provider. The
generator bounds and filters the source context before the model call: no
Project Folder files, no artifact file bodies, no `highly_restricted` memory, and no
sensitive/restricted memory content. Model-returned source refs are accepted
only when they match source IDs that were actually supplied to the prompt. The
worker rechecks the requester's read consent on both frozen and live Source
connections, the frozen objects' read access and Project write authority
under closure locks before saving the draft and succeeding the Run. A change
to Provider destination consent applies to subsequent sends. The generator
writes a best-effort `policy_decision_records` audit row
(`action = project.public_summary.generate`, `decision = allow`) recording that
authorized project context was sent to a provider — pointer metadata only
(counts, provider id, model, prompt version), never project content.

Approved summaries are also a candidate source for the shared system assistant:
the chat candidate collector includes a `project_public_summary` source so the
assistant can surface cross-project inspiration. Only the sanitized,
space-public summary is read; concrete project memory remains behind the
`project_members` ACL.

**Runtime:** Runtime Context acquisition applies the Project cut before planning
or rendering. A Run bound to Project P may acquire P's Memory only when the
`instructed_by_user_id` can access P, plus Project-free Memory; a Run without a
Project acquires Project-free Memory only. The Gateway reauthorizes those rows
again when persisting the Delivery. Memory retrieval remains current-Space only;
cross-Space Memory retrieval is not implemented.

---

## 8. Intentional Cross-Space Exceptions

These routes are the cross-space exceptions. Egress approval (8a) still resolves
the request Space and returns 404 when `proposal.space_id` is not that Space.
The routes below either aggregate across the caller's memberships or discard
the request `space_id`, and each names its own authority.

### 8a. Personal Memory Egress Approval

**Route:** `POST /api/v1/proposals/{proposal_id}/approvals/egress-granting-user`

The proposal lives in the **target space** (the space where the run executed), and the
granting user approves it from that Space's context: the route resolves the request Space
like every other proposal decision, and `authorizeProposalDecision`
(`proposals/applyService.ts`) answers 404 when `proposal.space_id` is not the request
Space. What makes this route an exception is **who** may approve — the person who made the
grant, who need not be the proposal's owner or a reviewer in that Space — not which Space
the request is made from.

Authority comes from the guard chain in `validateGrantApproval`:

| Guard | Invariant |
|---|---|
| `proposal.space_id == request space_id` | Same-Space fail-closed 404, as for every proposal decision |
| Proposal not expired (`pending` past `expires_at`) | 409 `operation_approval_expired`, also on keyed replay; no approval is written |
| `grant.granting_user_id == approver_user_id` | Only the exact user who created the grant may approve |
| `grant.status` not revoked/expired/failed; payload `grant_id` / `personal_memory_grant_ids` name this grant | Proposal and grant refer to each other and the grant is live |
| `proposal.space_id == grant.target_space_id` (and payload `target_space_id`, when present) | Proposal must belong to the specific target space |
| `source_run_id == grant.target_run_id` | Proposal must trace back to the specific run the grant covered |
| Deadline check (`egress_review_expires_at`) | Approval window enforced |
| Payload safety markers | `raw_private_memory_included` blocked; `personal_summary_persisted` recorded false |

The Run-level facts (`run.space_id`, `run.instructed_by_user_id`) are checked once, when
the grant is created; this route trusts the grant row rather than re-reading the Run. A
context-taint owner approval (payload `required_egress_approver_user_ids`) takes the same
route with no grant and is authorized by membership in that list.

### 8b. PersonalView (`/me`) Cross-Space Aggregation

Project Notes editor detail uses the Space's audited Note detail gate and
the same summary redaction as other Note reads. Oversight-only body reads
and summary grants provide no write authority. The editor checks the
ordinary write gate independently before restoring a draft.

The Notes workbench reads `GET /me/notes` and `GET /me/notes/organizer`
as the authenticated session person. The browsed Space is ignored. A snapshot
applies active membership, Note visibility, current Project and Source lineage
access per source. Body or hashtag matching requires full content access. The
list returns metadata, visibility, owner and a preview of up to 160
characters. It selects only Notes the person may read in full, so a preview
shows no body that a detail read would refuse. It checks current write eligibility to present
archive, trash and restore controls. Every source command still enforces its own
authority. The organizer returns authorized projects and their directories plus
ordinary personal directories in the current person's own Personal Space. A
directory names its home Note only to a person who may read that Note. Folder
counts apply the same predicates as the list and count what the person may read.
Inbox and team source folders are separate from personal filing targets.
A background tab checks the authorized summary and full-read flag without
a detail read or log entry. Source placement uses the original Space and
the existing Project writer and explicit cross-Project sharing gates. Restore
cannot rebind ownership or substitute another Project's entry.

The workbench also reads `GET /me/notes/graph` and `GET /me/notes/preview`
as the session person. Neither route accepts a caller identity or derives
authority from the request Space. Both endpoints must pass their own active
membership, Project/content scope, full read without oversight and current
Note Source lineage within one snapshot. Global diagrams use active Notes.
Local diagrams and citation lists also allow readable archived Notes.
Indexed candidates are reauthorized before parsing. Traversal cannot bridge
a withheld Note or a trashed Note.
The preview rechecks the host and active target even for a historic version,
records a target detail read, and returns inert text. An unchanged conditional
read returns 304 after the same checks without another disclosure or log. Block previews refuse
queries and nested references. Personal pointers confer no grant, copy no
resolved content into the host and have no Space graph or Agent resolver.
Both responses are private and no-store.

The person-only organizer command records favorites, folder references,
positions and Project display flags under the current person's account. A
stale reference is withheld on each read and can return when the source grant
returns. The command and its receipt contain no title or body, and it never
changes any canonical Note placement, grant or visibility. Editors open and
save through the Note's existing source-Space endpoints. The workbench has no
Agent entry.

`GET /api/v1/me/summary`, `/api/v1/me/timeline`, `/api/v1/me/pending` are intentionally cross-space.
They aggregate across all spaces the user has an active membership in (a `space_memberships`
join in `server/src/modules/frontendSupport/`).
Visibility filters are applied to tasks and proposals. No raw
artifact payloads or full memory content is returned — pointer metadata only in timeline.

`GET /me/lists/:list` and `GET /me/reading` (`frontendSupport/allSpacesLists.ts`)
are the person's own lists over every Space: activity, proposals, tasks, Boards, memory,
Knowledge items and sources, domains, library items, Artifacts, direct Sessions,
Plans, and the reading queues. They decide nothing about access. The route
resolves only the session person (`resolvePerson`) and ignores the browsed
Space. Each active membership is read separately through that list's own
one-Space read (its `personReads()` entry, or `ReadingService` with the reader's
private Project links), so membership, module, Project, visibility, redaction and
oversight rules are exactly those of opening the list in that Space. The rows
are then merged, and every row names its `space_id`. Memberships are read again
after the lists: if one ended meanwhile, the read starts over without it, and
none of its rows or counts is answered. A Space that refuses the list (4xx) is
left out unnamed. One that cannot be read now is reported as `failed` with no
error text, and never leaves part of its rows on a page. A filter naming an
object is applied only in the Space that owns it, and an object of a foreign
Space is answered as one that does not exist. A reading cursor is bound to its
person and to the filters and order it was asked with, and each Space's part is checked
by that Space's own read. If a Space the
cursor began with is no longer a membership, or refuses, the next page is 409 even
when that Space had no more rows: its rows are on the pages already shown. For the
same reason a Space read to its end keeps its place and a 128-bit digest of its access
fingerprint, so losing a Project in it is 409 too. A Space
that only cannot be read now is `failed` and keeps its place. Responses are
private and no-store. The routes grant no write: whatever is done with a row is
a command to its own Space, under that Space's authority. They are not shared
with the Assistant (`personReadCoverage.json`).

`GET /me/plugins/effective` (`plugins/routes.ts`) is the same kind of read for plugin
enablement: the effective map of each Space the person is an active member of, the one
`GET /plugins/effective` answers there. It resolves only the session person, names no
other Space, and grants nothing: every plugin operation checks its own enablement.

`GET /me/agent-attention`, `/me/agent-attention/item`, `/me/agent-attention/item/results`
and `/me/agent-attention/conversation` are also intentional
user-level cross-Space readers (the last two read one explicit source Space; the
conversation read resolves only the session person (`resolvePerson`), so its
`space_id` never meets the browsed-Space check's 403, and first passes the source Space's active-membership gate, the
conversation channel's own visibility with WeChat personal conversations excluded
and the Session's own attention read gate, each refusal the same 404 and all
before any data is read, then returns only reasons owned by authorized Runs in
that Session; the last two never create the personal attention baseline), as are `GET /me/agents` (My Agents: each Agent through its own Space's
Agent content gate or Room execution gate in an active Project; a Room-only entry carries only its
name and the person's admitting Rooms, with no description, plugin source or plugin state, and every
Project/Room named is one they read; the route resolves only the session person (`resolvePerson`),
ignores the browsed Space header/query, answers a person with no active Space an empty page (a
missing, invalid or expired session is still 401) and grants only reads; see [agents](../modules/agents.md),
"My Agents"), `GET /me/agent-attention/stream` and
`GET /me/agent-attention/snapshot`. Stream/snapshot windows may include authorized
work titles and use the same source visibility gates below.
`GET /me/project-updates/stream` watches up to 32 named Projects, in any of the
person's Spaces, and carries no content. It resolves only the session person and
checks each Project's active Space membership and read gate before it says anything
about it and every 30 seconds; a Project the person does not read is answered
`denied`, whether or not it exists. A changed conversation is named only to someone who
reads that conversation. Every read that follows passes its own gate.
`GET /me/information-center/follows`, `/items`, `/relations` and `/similar`
are intentional user-level cross-Space readers: they resolve only the session
person, ignore the browsed Space, and read each active-membership Space through
`SourceGoalService.list` (including its unavailable-Source set), `goalVisibleSql`
and `goalItemReadableSql` at request time, so lost access hides content
immediately. A copy read only in summary carries no selection judgment, reason,
evidenced change or Reader link, and relation history never names a topic the
person no longer reads. Merged items keep per-Space
provenance and are pointers, never copies. The keyed `information.*` commands
write only the person's own relation and supply rows. A supply grant feeds a
Project in the **same Space** only, re-checked on every
`GET /projects/:projectId/information-supply` (owner still a member who manages
the topic and writes the Project; only Sources the owner explicitly listed in
the grant that are theirs, credential-free and whose consent names no other
subject — a missing subject list proves nothing and refuses; and every current
Project reader must read each item through its own gates, so supply never
widens access; pointer metadata only). Cross-Space supply is refused
(`information_supply_cross_space_unsupported`) until an ADR enumerates it as a
B4 exception. See [Information Center](../modules/information-center.md).
`GET /me/information-center/sources` ("All Sources") lists, per active-membership
Space, each Source connection the person reads through its own
`source_connection` read decision **without Space oversight**, its follows through
`goalVisibleSql` and item counts through `goalItemReadableSql`; account use is
told only to the Source's owner, Source settings links only to its owner or a
Space owner/admin who reads it, and another person's private follows, bindings
and change history are never named. A follow's Source choice
(`source.goal.source_preference.set/undo`) is a keyed command of the goal's
manager in the goal's own Space; it re-checks that the person still reads the
Source and only changes what that follow collects.
`GET /me/information-library`, `/entries/:entryId`, `/export` and `/backfill`
read the person's own Information Library: retained copies of public originals
stored in the Space they were collected in (never copied into another Space).
Each entry's only read gate is its owner while an active member of that Space,
independent of the follow, Project and Source, so leaving the Space hides it (B4)
while stopping a follow, archiving or leaving a Project or deleting the Source
does not; origin labels (follow, Project, Source name) show only while the owner
still reads them. Intake keeps only what it can prove public and never assumes
it: an `external_url`/`feed_entry` item the person reads in full, from a live,
unarchived, credential-free Source whose consent names no other subject and
whose current policy retains full text, with a body that is the latest
deterministic, non-analysis, non-Agent original passing `sharedOriginalVersions`
(full snapshot/Artifact/Source ACL and reader consent at capture time) and an
http(s) address without credential parameters. It is automatic for a personal
Space owner's follows there; in a shared Space only by the person's explicit star
or keep of an item and Source shared Space-wide and restricted to no Project.
Annotations, comments, notes, discussion and credentials never enter it; nothing
in it is released to an Agent or model, shown to another member or Space admin,
or announced. Exporting household/team copies is egress: it requires the Space's
`member_copy_out_enabled` (withheld Spaces are listed, never silently dropped)
and records a B11 read of each exported Source item for its owner. The keyed
`information.library.*` commands change only the person's own rows; remove and
block act on a merged same-text result whole or refuse.
`PATCH /me/agent-attention/read-state` and `POST /me/agent-attention/views` write only
the session user's personal reading row for a currently authorized source.
Each source requires its own active Space membership and live Run/Task/Project/
Room read gate; a direct Session also requires its owning user. Filtering cannot
supply authority. Summary-only members cannot expose messages or human questions;
counts never include hidden members. Reading rows do not restore revoked access
and grant no business write authority. See [Agent Attention](../modules/agent-attention.md).

The Web personal Assistant may request an account display through the
Run tool gateway. The project list is resolved when the signed-in account
reads the private conversation and uses live Space membership and Project
visibility. The Run records the query selector only. Project rows do not
enter the tool response, persisted conversation text or WeChat delivery.

The WeChat connector is also person-scoped. The active binding identifies one
person independently of any browsed Space. Project names, Task status counts and visible unfinished titles
come from each source Space's current membership and Project/Task visibility.
The member copy-out setting governs cross-Space relocation independently of
access through the bound account. Enterable conversations additionally require the source Room
roster, the Conversation audience and initialized execution context. The bridge
checks source authority before sending, including between parts. The managed
personal Run receives no cross-Space authority from these reads. A selected
Room handles the person's message under its own existing authority. For Project request forwarding, the numbered offer holds the sealed original.
Only a successfully delivered offer can be consumed. Consumption, receipt
deduplication, permission revalidation and Room enqueue share the receive
transaction, and the usual Room dispatch authority applies at release. See
[Notifications](../modules/notifications.md#personal-and-project-conversations-over-wechat).

Named WeChat lookup uses the server's personal lexical registry. A lexical
command can identify the lookup. The
server applies the original input's no-export restriction before retrieval.
The lookup confirmation phrase applies only on the personal route. Only short
results with current source and Space permission can leave the server, under
the same generation fence as the physical reply. Team lookup egress requires
advance confirmation scoped to the rendered result and notification settings.
The shared egress ledger records pointer metadata per Team Space and emits
pointer-only notifications when enabled. Link-only delivery writes no content
read audit. The owner-only result endpoint pins the current connector row and
rechecks resource access within its own read transaction.

### 8c. Targeted Publications

`/publications` never resolves a live source resource for a target Space. Publishing
requires source ownership/full access plus active membership in every explicit target.
Discovery requires active membership in the current target Space. Import verifies the
immutable snapshot hash and creates a new private target-Space resource through
the owning domain writer (Memory uses `PgMemoryApplyRepository`). Revocation
blocks future imports without deleting existing copies. After revoke, list and
GET still name the publication to a target Space that already imported, but
they return an empty snapshot payload there; only the publisher still receives
the snapshot body. The imported copy is the surviving content, and it stays
private to the importer.

The three Publication commands use strict protocol inputs and the same
core-owned transaction through both their retained REST URLs and generic action
URLs. The canonical `PublicationService` joins the branded transaction port;
snapshot/target rows, imported resources/provenance and the operation receipt
commit or roll back together. Source creation pins Project read authority,
active person and sorted source/target memberships, then the source row and
rechecks ownership/full access. Import/revoke serialize on the Publication row;
replay rechecks current authority and never discloses another importer's private
copy ID. All three are human-only and grant no Agent execution authority.
The browser helpers accept explicit retry keys and unwrap the core envelope.
Real-PG evidence lives in `publicationOperationsDb.test.ts`; read-view and
snapshot-adapter checks remain in `publicationsRoutes.test.ts` and
`publicationRegistry.test.ts`.

### 8d. PersonalMemoryGrants

The three `/personal-memory-grants` POSTs use strict keyed person core admission
(request body `space_id` is rejected); the two GETs retain their user scope. Grants are
user-centered objects that span two spaces by design: the personal space (where private
memory lives) and the target space (where the run executes). Authority is `granting_user_id`
throughout. Creation separately pins current target Run/Agent audiences and
the active granting person through commit; the owned Personal Space supplies
receipt/audit storage only. Owner revocation remains available after target exit.
Receipt replay never substitutes for live target/read authority. No grant
command reads private Memory or approves Source egress or a derived write.

### 8e. Personal aggregated retrieval

The content-bearing cross-Space exception is restricted to this explicit route
set; no ordinary detail, list, search, context-build, or mutation route inherits
it:

- `POST /me/retrieval/search`
- `POST /me/retrieval/pointers/resolve`
- `POST /me/retrieval/summaries`
- `POST /me/retrieval/egress/disclose`
- `POST /me/retrieval/fused-conclusions`
- `POST /me/filings`

`POST /me/filings` is the personal-capture filing path, and it carries content
in the opposite direction. It reads nothing across the boundary: it loads a
capture the caller owns in their own personal Space, re-checks writer authority
on the target Project through `resolveContentCreationContext`, and creates a new
object there. The capture is neither copied nor moved — it stays put, is marked
`processed`, and records where it went in `payload_json.filed_into`.

Filing's retained REST URL and generic `capture.file` action use typed person
admission. The session identifies an active person without trusting the browsed
Space; their real owned Personal Space stores audit/receipt rows only. Current
source ownership/full read and destination Project writer access are pinned in
canonical lock order and checked again on replay. No Personal Space membership
substitutes for target authority. The existing Note writer preserves Activity
provenance; state, policy audit and receipt share one transaction.

The retrieval route enumerates the protocol retrieval vocabulary and executes a
separate `RetrievalSearchService` pass for every active member Space. Each
domain adapter revalidates against the resource in that source Space; its
`contentAccessSql` membership, scope, visibility, grant, access-level, and
oversight rules are never replaced by a union predicate. Single-resource routes
remain same-Space and return 404 across the boundary.

Only `(resource_space_id, resource_type, resource_id)` rows persist in
`cross_space_retrieval_pointers`; titles, snippets, excerpts, and synthesized
text are absent. Pointer resolution calls the owning adapter's live
`revalidate`, so membership or grant revocation takes effect without cleanup.
The user's query may persist in the pointer session because it is their own
message, not retrieved source content.

A summary whose pointers all resolve to one source Space is stored as an
owner-private artifact in that Space. A multi-Space conclusion is never written
by retrieval. Explicit storage requires a prior, unconsumed, short-lived
disclosure covering the exact pointer set; the private artifact lands in the
user's Personal Space with lineage. The same transaction writes one
`content_egress_records` row per source Space. Egress rows and member
notifications contain only actor/time/source-pointer metadata, never conclusion
text.

The ledger has three exclusive targets: a stored fused-conclusion Artifact
with its disclosure, a WeChat lookup receipt, or a Web personal Assistant Run
(`target_run_id`, migration `0037_person_read_run_egress`). A Run target is
written when `personal.account.read` releases a non-Personal Space's rows to
that Run's model: one row per Run and source Space, later releases in the same
Run merging their pointers. Each release also appends its own delivery to the
row's `deliveries_json` (migration `0049_content_egress_deliveries`): its
receipt id, the notification setting read live for that release and its
pointers, so a setting changed between releases of one Run is recorded per
release; `notification_enabled` keeps the first release's setting, and rows
written before 0047 have an empty list. Pointers are the canonical B11 keys each catalog
read declares from its route's body (a Board's cards as `task`, a Thread as
`space_object`); a released row without them is not released. When the Team's
setting is on, every release notifies its members row by row
(`crossSpaceRetrieval/egressNotificationPointers.ts`): each released row is one
group, rooted in the row's own object (the Room of a Room detail, the Project
of an overview) with everything else it carries or names attached. A member is
told of a row only when they may read its root, by their own read gate without
oversight: a limited Room by its roster and Project, a Project-scoped row by its
Project, an Inquiry step or closeout by its Thread, a relation by both objects
it joins, a Source item by its connection and the reader's subscription (as
its own routes read it; one copied from an internal origin — an Activity, a
Run's event, an Artifact — only while every origin is read as the member alone,
`unreadableOriginCopies` without oversight), a Project's Source item link as the Project's item
list shows it (`projectSourceItemLinkGateSql`: link and binding active, item
live and readable, and delivered to Project members by its binding or
admitted by connection and subscription), a WeChat-released conversation by its Room and frozen
audience, evidence by B11 and the Source item, snapshot and Space object its
text was derived from (`evidenceProvenanceReadableClause`, as its own routes
and a Relations source link list it) and, for a copy of an internal origin, that
origin read as the member alone (as its detail route refuses otherwise), a content object by B11 and its Run's Room
(a Note also by its Source lineage, `sourceLineageReadableTargets`, as its detail reads it — at generation and when
listed, so a Source reader grant withdrawn later withdraws the Note's pointer). A row that is a Reader body the
personal Assistant's model was given (`reader.documents.get`, `EgressGroup.reader`, notices marked `reader_groups` 1;
an earlier unmarked notice when its receipt proves that read) has its Source item, Artifact and snapshot judged by that
read's own release gates instead (`readerBodyRootsReadable`: the Reader's document gate for the item — a reader its
Source's consent names, subscribed or not, but no consent admin admission — and the Artifact with its whole Source
context and the snapshot with its connection's consent, each in full), at generation, read back and dedupe alike; a
research Note section that read gives (its Note alone, no Source item, Artifact or snapshot) is a general-gate group,
new or recovered. Attached pointers are
shown as far as the member reads each; a type without a gate there is not
shown, and participant pointers (a Room's users) appear only beside a row
whose other pointers the member reads whole. A row that is a Task–Inquiry
Thread link (`EgressGroup.association`) is shown only to a member who reads
the whole link as its browser reads serve it — the link still recorded, the
Project, the Thread live and its content in full and the Task in full, as the
member alone (`readableTaskInquiryLinks`), at generation and when listed — and
is otherwise dropped whole, never reduced to the Thread or Task the member
reads, which would tell them the link; a link counts as told only by an
earlier notice still showing it. Each link group names the link records that
linked its ends when the notice was written (`EgressAssociation.records`; an
older notice is anchored to the records existing at its row's `created_at`),
and is shown only while one of them still does, so a link removed and made
again never revives an old notice or suppresses the new one. A row that tells
nothing but its link (a Task history's `task.entity_linked`,
`PersonReadEntry.linkOnly`) is announced only as that link group, named by its
own link record alone, never as a group of its Task alone; a link group never
counts a group bound to no link as told. An unmarked (earlier build's) history
notice keeps a group naming no Thread only when its receipt's page could hold
no link event, since such a group may be a link event's with its Thread
filtered out. A grouped notice written before groups named
their link (`storedNoticeGroups`) has it recovered from the notice's trusted
receipt (the successful account read event of the ledger's Run that delivered
rows of the Space): each group of a link read is judged as the link its read
and root name, one whose link cannot be named is dropped, and a receipt of any
other read leaves the notice as it was, except a Task's work view or history
(`tasks.work`, `tasks.work_history`), whose Threads beside one Task root are
split into their own link groups; a notice with no such receipt drops each group naming a Task
beside an Inquiry Thread, and — because its writer filtered each group to what
the recipient read, which may leave one end of a link alone — each group
naming a Task or a Thread unless the ledger Run's trusted read events prove no
delivered read of the Space carried links (`linkReadsPossible`); a flattened
personal Assistant notice follows the same rules. The same judgement gates the link
for the model (`personalSourceRelease`): released only while the person reads
the whole link, pinned with its Thread's grant generation and the link's own
record (`task_inquiry_links`), and judged again on every continuation, so a
link removed or remade or a Thread deleted, demoted, revoked or re-granted
stops the context. A Task's work view or history gives the model an event
naming a Thread (a link event, or one referring to the Thread) only as that
whole link — current, its own link record for a link event, both ends read in
full with no oversight — so a Task held at summary or only through oversight
never tells the model a link through its events. A Task the model was served through is pinned under the
Task's own read-policy revision (`tasks.access_revision`, migration 0050) with
the reader's grant, so a share withdrawn and restored between two checks stops
it too. Groups are judged before anything
is left out as already told: a later release in the same Run omits a group
only when the member's earlier notices of that ledger record still show,
judged now as the listing judges them (`visibleNoticePointers`), every
pointer of it they see under the same kind of gate — a general group by
earlier general groups, a link group by an earlier group of its link record,
a Reader body group only by an earlier Reader body group of the same whole
root (item and body version) — and otherwise announces it whole, root
included; a group of one kind never tells one of another, since either may be
withdrawn while the other still shows — a notice withdrawn since (a Room the
member left) has told nothing. An earlier notice is judged only when the
pointers it stores could tell such a group: a Run has one notice for each page
it read, and judging all of them for each new one grows with their square. The
listing pages stored notices by their stored time at full precision (a
separate `created_at::text` key), so none in the millisecond a batch ends in
is skipped; the public `created_at` is unchanged. A member who may read none gets no notice, so a limited Room gives
no existence signal (ADR 0018 decision 3) — not even through the Project its
detail names; the ledger row keeps every pointer. The release pins the
Projects and Rooms the person reads in each consulted Team Space with their
grant generations, and the Room-backed Runs its rows came from
(`access/readerAuthority.ts`), so a Room or Project revocation commits before
the release's snapshot (and the read runs again) or waits for its commit;
only the person's own readable Projects and Rooms are locked. The personal release and Research
readers share the grant, Source admission and Project share generations in
`access/contentGenerationSql.ts`. A Session's
retained model context is not resumed for a turn in which a Space whose rows
it holds would no longer pass the gate, a Team Space's recorded Projects or
Rooms are no longer read by the person under the same grant (a revocation
followed by a re-grant counts; so does a Run output now outside its
conversation's frozen audience, after a re-invitation without history), its
authority is missing, of an earlier form or pinned under two different
grants (counted as revoked until the vendor session is retired, never
filled in by a later read), a Source its released rows carried (any Space,
the Personal Space included) is no longer released to the person, the Agent
and the destination, or no longer at the grant revision it was released
under (`source_connections.access_revision`; a withdrawal followed by a
re-grant counts; a record that is missing, of another version or pinned at
two revisions counts as withdrawn and is never filled in), a Run whose own
text its rows carried is no longer read by the person, at the level its text
was served at, under the same grant generation (`runs.access_revision`,
migration 0040, with the person's grant row; a revocation, full to summary,
or a revocation followed by a re-grant counts) — or an upstream Run, Artifact
or Source snapshot that text was derived from, judged by its own read gate in
full under its own generation (`artifacts`/`source_snapshots.access_revision`,
migration 0042; a body rewritten in place counts too, and, migration 0043, a
matrix's or Archive's version proof in its metadata; the generation is judged
again once the Artifact is held `FOR SHARE`, and only the critique
settlement's own append is continued past; a Note, Memory entry, evidence,
Activity or imported conversation a Proposal's text was copied from by its own
formal gate at `access_revision`, migration 0044, with the person's grant row,
and a Source item at its own generation), or whose rows
have no recorded source: the settled vendor session is retired when the turn
is queued, and a revocation committed after queueing fails the launch
(`model_sources_changed`) before anything is sent. The launch is judged by
the destination it actually reaches: the proxy lease minted for that launch
on the binding its executor resolved, with its grant still active, never the
editable Provider row alone. Managed search records its
source as an account read does, and a reply written from rows that no longer
pass is not replayed as history to a fresh model session, nor returned by the
Session's history tools (which also never return its tool activity). Each
Run keeps the Source dependencies of what reached its model, which no
retirement clears: a Personal-drawn reply is given back by those tools only
while every recorded Source is released again, at its recorded revision, to
the receiving launch's Agent and destination, and the receiving Run inherits
them; a Run recorded without them stays out (also when a later launch of the
same Run records Sources: the missing record is stored as unverifiable
first). A continuation that finds a Source newly attached to a delivered
object, and releasing, records it at its current revision for the receiving
Run and the retained context, so a later withdrawal and re-grant stops the
next one. Delivered Source items and Project links are judged by the gate
and body level they were delivered through, and a first delivery holds those
gate rows and the Artifacts on their lineage (`artifacts.lineage_revision`)
so a concurrent writer either commits first or waits. The account read and
the history read commit only while the launch's proxy lease that was judged
is still the launch's. While a Session's
retained context holds Team rows, the Assistant's Memory writes are refused, so
they are not copied into the person's own Memory. The per-read checks (live
membership and each source Space's own model egress setting; no per-turn
disclosure, confirmation or Space-type exclusion, Household included) are
described in [agents](../modules/agents.md#account-personal-assistant).

`spaces.egress_notifications_enabled` is mutable; Team Space creation sets it
on, while Personal/Household creation leaves it off. A real setting change
through `PATCH /spaces/{spaceId}/egress-notifications` creates a notification
for every active member and affects only later actions. An idempotent update
does not emit a duplicate notification. A
fused-store disclosure returns each source Space's captured setting before the
explicit store action; a setting change invalidates that disclosure and requires
redisclosure. Enabled source Spaces broadcast the resulting pointer-only egress
notification. `/me/notifications` returns only notifications for Spaces where
the recipient remains an active member, and judges each content egress notice's
groups again as the recipient now: a row whose root's Room or Project read was
revoked since is dropped whole, and a notice with none left is not returned;
older visible notices fill the page of 100 in its place (up to 2,000 stored
notices read per listing). A notice written before groups were kept shows each
pointer on its own, except a Web personal Assistant notice, which flattened its
rows: it is shown only to a member who reads every pointer its ledger record
holds. Its groups stay server-side: the listing returns `source_pointers`.

The retained setting PATCH is a formal adapter for
`space.egress_notifications.update`, with a strict target DTO and the named
Space as the operation actor's Space. Its human-only canonical writer pins the
active account, membership and manager role (users before memberships), then
locks the setting row. The setting, member notifications, policy audit and
idempotency receipt share one transaction. A cached receipt requires the same
current manager authority; replay emits no new notification. The direct service
uses the same writer. This setting adapter grants no cross-Space content access
and grants no person-scoped content authority. The five retrieval POSTs above
are separately keyed person commands under `personal.retrieval.*`. Their shared
canonical release owner discovers all source and destination scopes before one
global lock order, pins actual grantors and current Source consent, then checks
lineage drift and current access. A fresh resolve can withhold a revoked pointer;
a cached content result is refused after withdrawal. Stored source-summary and
fused-conclusion Artifact/Reader reads use that same current cross-Space gate;
they cannot release old content just because a receipt or Artifact still exists.

### 8f. Capture relocation

`GET`/`POST /api/v1/captures/{activityId}/relocation`
([ADR 0013](../decisions/0013-personal-team-content-boundary.md) decision 9,
`capture/relocationService.ts`). The capture is looked up by id across every Space the
caller is an active member of, not only the request Space: `loadCapture` joins the
caller's active `space_memberships` and applies `contentReadSql("activity")` **without
oversight**, so the preview shows only blocks the caller could already read as a member,
and never through an admin's audit reach. The request Space enters only on the write side:
`resolveDestinationSpace` resolves the destination Project (or the caller's personal inbox)
through `resolveContentCreationContext`, which requires Project write access there.
Leaving the source Space (`destination space != capture.space_id`) is unrestricted for the
caller's own content and gated by the source Space's `member_copy_out_enabled` for another
member's; `move` additionally requires owning the capture or administering its Project.
Only the blocks the preview offered may be carried. The relocated text is written as a new
row in the destination Space; nothing in the source Space is read by the destination's
authority afterwards.

---

### 8g. Plugin Agent data access

[ADR 0030](../decisions/0030-plugin-agent-data-access.md) adds no cross-Space
path. Sensitive plugin data reaches an Agent only when the Run's audience is the
person it acts for alone, the data owner consented (per Run, or read-only for
their own scheduled Runs; expiring and revocable) **and** the Run's live launch
is server-recorded as network-isolated (built-in strict Host, egress `none`);
consent never substitutes for isolation. Personal data needs the Space owner's
consent; a shared audience receives personal reads only as the rows every
current reader's own query returns. Classification is read from the raw
plugin output; every released result, including command replays, passes one
release gate that rechecks consent, audience, origin, pins, dependency
enablement and actor under a single lock order. Sensitive reads taint the Run
(merge-only), keep its outputs private and force Memory into gated proposals;
they do not restrict its other writes. B11
cross-person logging is unchanged; Agent reads on the owner's behalf
(same-owner included, from plugins, typed references, executor queries,
retrieval and runtime-context injection) are attributed in
`agent_data_read_logs`, readable and revocable only by that owner.
Implementation and tests:
[OFFICIAL_OPTIONAL_MODULES](OFFICIAL_OPTIONAL_MODULES.md#agent-data-access-adr-0030).

Core Sources tools take the same path ([ADR 0033](../decisions/0033-gmail-project-consent-and-private-delivery.md#6-in-place-reads-and-inherited-scope)):
`source.gmail.mail.read` is a sensitive read and search offered in every
ordinary conversation of a Project (the owner's private one, a Room, the
mainline) in the mailbox owner's own turn while Agent reads are on for the
connection, under a standing consent for that Project, connection generation and
purpose (`plugin_data_grants.scope = 'project'`; no per-Run, background or
Space-wide consent exists for a core tool). While exactly the owner reads the
answer that consent comes with the connection (`owner_only_read`, the reader
count rechecked before every send and at release). For any wider audience it is
the owner's authorization, once per mailbox and Project. The same
authorization lets the Project keep organised results (`project_results`), and
never lets a member search or open the mail, which is a separate delegation. No
earlier, narrower grant is upgraded into any of these. It is a **Project-bound** core
tool (ADR 0033 §6): the Run keeps the conversation's own
runtime (paired Host, native CLI login or ModelProvider) because the
credential stays on the server and only the broker's bounded result reaches
the runtime, and the result is released only while the conversation is in the
consent's Project and every reader of the Run reads that Project. Its request
exists only for the mailbox owner, freezes owner, Project, connection
generation and purpose, and approval writes exactly that or nothing and
continues the same Run; the server projects whether its card can still be
approved and names the mailbox only then. The owner's current Project access
is rechecked at admission, before each Gmail send and at release. Opt-out,
disconnect, reconnect, revocation, forget, leaving the Project and account
disable end it and any pending request for it (`expired`, never revived);
another Project and nobody else's Run uses it. Ended consents and approved
requests stay as evidence and never block forgetting the connection.
What a Run that read Gmail produces stays private, except a Project work
document's record whose every source the server can name and whose owners allow
the Project to keep it ([Sources of a turn](../modules/project-work-docs.md):
judged from recorded reads and their copies, never from what a model says it
used; unknown or incomplete stays private). A conversation with
such a read is not reflected into Memory; the read does not mark the
conversation for isolation. Every later Run of that conversation inherits the
read's taint regardless of its Host or isolation, so its outputs are private
too, and `memory.remember` / `memory.revise` refuse outright: mail-derived
history never leaves its Project through Memory. The read does not restrict
the Run's other writes. A Task, Note, Application, calendar or workspace write
needs the acting person's and Agent's own authority over its target, and
nothing else is asked of the history
([ADR 0030](../decisions/0030-plugin-agent-data-access.md) decision 7). Which shared mailbox a member's read uses is one server
resolution for the call, every send and the release (`resolveSharedMailbox`;
the tool offer only needs some live share). Its refusal reports an ended share
only to a current member with server evidence that it covered them (an
individual grant naming them, or their own delegated read under it), else
`gmail_delegation_unavailable`, so it is no oracle for past sharing; a named
address matches a past share only on the connection generation it was bound
to, so a reconnect to another address never confirms the new address to a
member the old share covered. A share that changed mid-read is not reported as
ended, and a change committed between the last send and the release keeps its
own refusal (`OperationReleaseRefusal`, the release rolled back). A person's own mailbox is never read under their
own share but under their own consent, and an owner's private grant list
(`source.gmail.delegation.list`) is never taken as the Project's sharing state. The mailbox owner's other private
content in the same context is recorded apart from the reads
(`ordinary_owner_user_ids`), and a taint summary written before that field
counts all its other owners as such.
A conversation's history is protected by source facts, not by who asked: every
Run's taint also records each owner of ordinary private content it held,
its own instructing person included (`ordinary_source_owner_user_ids`; the
turn's own framing — its message without attachments, run and Room
instructions, the Agent's and Project's instructions, Skills and the
conversation's continuity — is not such content), beside its personal
Memory grants and its plugin reads of every data class with their owners.
A message's attachments are what dispatch actually delivers with it, by the
same predicates (`loadConversationMessageContext`): every input resource
(`input_resource_ids`), a claimed image and a file reference with its snapshot
(`attachment_part_ids`); a message carrying any of them, or whose recorded
item cannot say (a field missing or malformed), is its sender's content.
A Run that joins the conversation later (`conversationInheritance`, at Run
creation and when a queued Run is bound to a conversation) inherits all of
them, and they are weighed against that Run's own instructing person: their
own content is no restriction on their own turn, while another person's —
including what the mailbox owner's own earlier turn brought in — restricts it,
and a grant or read keeps its provenance whoever instructs. So the restriction
lasts as long as the resumed session that holds the content, whichever turn
brought it in. Copies carry the same facts across conversations: a Room
history reference (`thread`, `messages`) and the owner's shared Gmail excerpt
record the source conversation's source facts besides its reads
(`source_facts`, `source_facts_version: 2`), so every later Run where the copy
lands inherits them exactly as a later Run of the source would, even when the
copy reaches the same audience. A copy whose facts cannot all be determined is
refused; an older reference without them is answered by its source, and one
marked `1` (recorded from summaries taken at their word before the attachment
classification below) keeps its record and is answered by its source as well
(older shared text counts its sender). A source purged from the Room recycle
bin answers nothing even when its row stays as a tombstone for its Runs: the
purge removed its attachment history and its copies' records, so a copy
answered by it is unverifiable (incomplete), never "no owner". Each aggregate
checks again, after it has read all the evidence, that every source it answered
with is still unpurged (`stillAnswerable`), and takes no lock on a source: a
purge is one transaction that stamps `purged_at` before it removes anything, so
one committed anywhere between a source's state and its evidence is seen by that
check and the answer is incomplete (a copy refused, an unknown-owner read
inherited), and one committed after it left every earlier read the whole
history. A source's turns, restore, deletion and purge never wait on a reader,
whatever transaction the read runs in. This inheritance record
(`source_project_id`, `sensitive_reads`, `source_facts` and their versions) is
the server's alone: no message read returns it (`readableMessageMetadata`), so
a Room reader of a copy never learns whose reads, grants or private content its
source conversation held. Every
gate that admits only the instructing person's own content asks one
predicate (`holdsRestrictedOrdinarySource`: a personal Memory grant, another
person's private content, or a non-sensitive plugin read of anybody else's or
of unknown owner): Calendar household writes, browser interaction, public
original reads and workspace publication. Sensitive reads are no part of it. Only a source-owner list marked with the current classification
(`ordinary_source_owners_version: 2`) is complete as written. Older summaries
took a message's images and file snapshots for its framing — an unmarked list
and the Room turn baseline (`room_reply_baseline_only`) alike — so an empty
answer there proves nothing: the conversation's attachment history decides
(message parts of kind image, file reference or input resource sent by that
Run's instructing person, which only purging the whole conversation removes),
and a reader that cannot consult it counts that person. A summary written
before source owners were recorded also counts its instructing person whenever
they owned any of its input, unless it proves a Room turn baseline and the
history shows they attached nothing; a summary carrying any malformed owner
list never proves a baseline (`isRoomReplyBaseline`). Rewriting an older summary records that
answer under the current mark. A base owner list (`input_owner_user_ids`,
`non_instructing_owner_user_ids`, `personal_memory_grant_ids`) that is present
but malformed makes the whole summary unparseable, so protections read it
conservatively and the conversation's facts are incomplete, never dropped
entries read as "nobody".
An approval-gated write (`application.propose_status`) is decided again from the
requester's Run when its proposal applies. The original read
provenance stays in the conversation and every Run reader must still read the
Project.
Copies keep the taint too: a Room reference
from such a conversation is fenced as untrusted and records the reads and the
source Project in its provenance, the owner's shared excerpt records them on
its message, and every later Run of the conversation they land in inherits
the reads; another member cannot widen a reference to someone else's mail
beyond its source audience (`reference_sensitive_scope_mismatch`), while the
owner may under the ordinary disclosure confirmation. A conversation with a
reader outside the Project is offered no Gmail card, and an approval rechecks
that audience. A digest (daily or rule) may deliver into
the owner's private conversation, a Room or the mainline of its Project, only
while every reader of it reads the Project — its Project readers, every
active Room roster row (including someone removed from the Project) and the
delivery Run's own audience, rechecked by one rule at start, claim, every
Gmail send, release and settlement — as a scheduled turn of that same
conversation; migration `0040_gmail_project_scope_reconfirm` ended the consents
and cards given before this scope and paused digests until their owner
confirms them again. An application-update automation
([ADR 0034](../decisions/0034-gmail-application-updates.md)) is a digest that
delivers only into the owner's own private conversation (never a Room, whose
history a later member reads), pinned to the Agent and the model its card showed —
chosen from what the owner's own conversation offers and launched as that
conversation launches its turns (ADR 0034 §3) — applied strictly: an
unavailable model stops it, and mail is released only to a Run on exactly the
frozen runtime, Provider, launch-bound lease model and session options, for the
request's own current launch; no proof of which model answered is required, and
once the runtime explicitly reports a fallback (its adapter catalog's declared
notice) the round reads and records nothing more and posts nothing, its owner
getting one notice that what was handed out before cannot be taken back
(ADR 0034 §4), counted from the report's receipt and enforced at each release's, fact's
and flag's commit boundary (a step that committed first stays; nothing sent is
withdrawn); an automation confirmed under an
earlier commitment (a ModelProvider isolated to its lease, or a runtime-native one
gated on proof of the answering model) waits for a new card instead of being
widened, and none of its queued or running rounds starts, reads, records or settles; the shared vendor-session safety
in [ADR 0030](../decisions/0030-plugin-agent-data-access.md#vendor-session-isolation-and-reset-fencing) applies to every launch) and to the rule version in force
(a new card ends the earlier version's Run, counting no attempt); its Run may make one write after reading
the mail, `plugin.phd_application.mail_fact.apply`, admitted only for a message
frozen for and released to it, an effect the owner allowed and no sensitive read
besides the owner's own mail of that Project, and never a person's decision,
deletion or anything sent. Only a contact card that also disclosed structured progress
permits progress codes, a numeric page limit and a fixed next step on a non-automatic contact.
Old cards retain their narrower contract. Message outcomes stay owner-only. Its ledger (`mail_fact.list`) is answered only to the
owner or into their private conversation, and a Run that receives it (or the
automation's `.list`) holds it as a sensitive read of the owner's mail, so what
it produces stays private. Changing it, or resuming a private automation or one
paused for a reason, is a new owner card; a shared automation (enabled from a Room
or the mainline) is visible content-free to every Project reader while its consent
is live, and a Project editor may pause it or resume one paused by hand under that
same consent — never across Projects, after the consent ended, or by ending,
reconnecting or widening it ([ADR 0034 §8](../decisions/0034-gmail-application-updates.md#8-management-and-results)). General application
history in detail and Overview excludes these effects and Applications writes
from Runs with sensitive reads. Project-shared facts and ADR 0034
notices retain their respective audience checks. A conversation in which a
Run read sensitive **plugin** data carries it forward: later Runs inherit the
taint, are owner-only and launch isolated or fail before launch. A direct chat
that may read is admitted into its own Session's host container (thread,
managed cwd, CLI profile `agents/<agent>/conversation/<session_id>/…`) before
its context is assembled; a launch that must be isolated is refused unless it
is isolated on the built-in strict Host with egress `none`, in that Session's
own profile and cwd, with nothing shared writable, and resumes only the vendor
session it was handed when that is still the thread's current pointer, bound
to an isolated launch of its thread in the same profile; its context reset
resets that Session's own thread, for its owner only
([Sources → On-demand Agent reads](../modules/sources.md#on-demand-agent-reads)).

### 8h. A person's storage

`file.upload.begin` counts what a person has stored across all their Spaces
(`files/admission.ts`), because the quota belongs to the person (ADR 0041 §8). It
sums only versions charged to them and their own open uploads, reads no name or
place, and gives the total to nobody else. A refusal carries the person's own
quota, used and reserved bytes and nothing about where they are.

`file.storage.usage` (`files/usage.ts`), behind `/settings/storage`, ignores the browsed Space
as well. It lists the files whose versions are charged to the caller, with size, dates and
count. A title, the places and the Space's name come only from a Space the person is an active
member of, and each place through its own site as the person alone, without oversight;
everything else is null. Deleting, restoring and purging act in the file's own Space under that
Space's ordinary gates.

### 8i. Copying a file into another Space

`POST /api/v1/me/files/{fileId}/copies` (`file.copy_to_space`, `files/copies.ts`; ADR 0041
§4) carries a file from the person's own Personal Space into a Project of another Space. It is
person-scoped like `POST /me/filings` and ignores the browsed Space. The person must hold the
file there and read its newest version in full as themselves alone, without oversight; a file
that is somebody else's, held by a Project, or unknown gives the same 404. The target must be a
Project they may write to. The target Space names the size, state and receipt of the copy, and
nothing in the source Space.

A job writes the bytes again: no content row, location or version is shared between Spaces,
and nothing in the target reads the source afterwards. It opens the source only while the
person may still read it, and places the copy as that person after both rights were asked
again under locks; either one gone ends the copy as `failed`. Agents have no such action, and
the other direction, out of a team Space, is not offered.

## 9. Credential, Provider, and Runtime Secrecy

- Provider API responses explicitly exclude `api_key`. Decrypted keys exist
  only in-process at resolve time and are passed as a call parameter; they
  must not appear in a DTO, log, environment variable, or HTTP body,
  including `/internal/*`. There is no HTTP credential-resolve hatch, and no
  internal route that spends a key on a caller's say-so.
- Structured request logs carry no headers and no query string: the server's
  own `req` serializer (`gateway/logging.ts`) emits method, path, host and
  remote address, and nothing else. Do not log `req.url` whole. An OAuth
  callback's authorization code and state would land on every "incoming
  request" line. No route logs a request or response body. The
  redact paths in the same file are a second check if that serializer
  changes. They are unreachable while this one is in place, and they are not
  the mechanism. pino matches a redact path exactly,
  with no substring rule, so each spelling is listed on its own:
  `authorization` **and** `proxy-authorization`, `cookie`, `x-api-key`,
  `api-key`, `x-goog-api-key`, `anthropic-auth-token`,
  `x-rainver-internal-token`, and the response's `set-cookie`. Provider error
  bodies logged from 5xx routes pass through `redactSecretPatterns` before
  persistence — that one is a live path, not defense in depth.
- ModelProvider credentials are user-owned resources. Active-space use is
  controlled by explicit grant rows; ungranted use fails before secret
  resolution. Provider edit and key replacement are owner-only; Space
  owners/admins may disable grants for their Space without reading or editing
  secret material.
- One authorizer, `authorizeCredentialSpend` (`policy/credentialSpend.ts`),
  decides every ModelProvider spend before a key is resolved or a proxy lease
  is minted. The provider invocation layer calls it for every chat, embedding
  and rerank call; a proxy lease cannot be created without its result; and the
  Run executor calls it before a built-in-host Run starts. A paired machine is
  checked when its proxy lease is minted. Each spend names its
  basis:
  - a person in the request being served (`manual`);
  - a Run, decided on its root Run, since a delegated, Plan or Workflow child
    has no authority of its own. An `automation` or `autonomous` root spends
    only while the Automation that fired it holds an active credential grant,
    read at spend time through `automation_runs`, so revoking the grant stops
    a Run queued under it;
  - an unattended job's setup, re-read at spend time: a scheduled daily
    report, scheduled imported-session extraction, Room conversation titles,
    retrieval embedding backfills, the research pipeline, and scheduled source
    post-processing. [modules/policy.md](../modules/policy.md) lists what each
    re-reads.

  An unattended spend with no authorization record is denied, not sent for
  approval, because nobody is present to approve it. A missing origin is never
  treated as `manual`.
- **A CLI's login is not a control-plane credential** ([ADR 0016](../decisions/0016-control-plane-execution-hosts.md)
  §7, B45–B49). It lives with the copy on the host that runs it, in that
  copy's own state directory. The control plane brokers none of it, stores no
  path to it, and has no row that could leak it: there is nothing here to
  redact because nothing arrives. Logging a copy in is an interactive PTY the
  daemon runs on the host and relays over the host WebSocket
  (`/api/v1/hosts/:hostId/installations/:runtimeKey/:installation/login/stream`);
  the terminal bytes cross the control plane but are never persisted.
- Runtime adapter versions are host state, not user or Space secrets, and
  there is no per-Space version selection: one version per adapter per host
  ([ADR 0016](../decisions/0016-control-plane-execution-hosts.md) §9), replaced
  by drain-then-replace with one kept previous version as the rollback target.
  Install, rollback, uninstall and login on a **paired** host are its
  registered owner's alone. The same routes on the **built-in** host require
  instance admin (`requireInstanceAdmin`), because there is one copy per
  instance and every member spends it; they answer 403 rather than 404,
  since that host is on every member's list already. Install, rollback and
  uninstall are recorded in `host_runtime_changes`; a login is not — it changes
  no version, and the row's `action` column has no value for it.
- Agent version, `RunDTO`, and `ArtifactOut` response shapes contain no credential fields.
- Run trace exposes AgentVersion system prompt presence/hash metadata only; it
  does not inline raw system prompt text, raw rendered context text, or artifact
  content.
- Agent/run/artifact/proposal outputs must not expose secret material.

---

## 10. Project Folder and Artifact Path Safety

**Scope note ([ADR 0016](../decisions/0016-control-plane-execution-hosts.md)):**
the control plane resolves no host path for *any* host (B64). Execution
isolation is a property of the host daemon's trust mode, not of this code
path: a **strict** host (the instance's built-in one) wraps every Run in a
rootless bubblewrap namespace the daemon builds on the machine
(`packages/host-daemon/src/strictNamespace.ts`); a **trusted** paired host
spawns natively with no namespace and no mount containment (B62). What this
section covers is the control plane's own file access: Artifact export and
the Project Folder reads and draft-backed Save to Folder path it serves.
For Files & Code browse reads on any host, the daemon runs the same shared
`@rainver/folder-read` PathPolicy and byte/file-count limits before returning
data over the `folder_read` channel. Direct human writes use the corresponding
`folder_write` channel on remote Locations and never enter the Agent proposal
flow.

**Project Folder file access** (`server/src/modules/projectFolders/repository.ts`):
- A registered Project Folder is one shared workspace with no personal area.
  Its whole root is available to Project-authorized readers; personal material
  belongs in database-backed personal content. File-level ACLs are
  intentionally not a second source of truth for an externally mutable
  filesystem.
- `PathPolicy` (`@rainver/folder-read`) is enforced before control-plane- or
  folder-channel-mediated disk access. An ACP subprocess can access its mounted
  workspace directly: the strict built-in Host limits mounts with its per-Run
  namespace, while a trusted paired Host runs natively under its owner's OS
  permissions. `PathPolicy` is not a per-file sandbox for that subprocess.
- `project_folder.read` policy is enforced before tree/file/status/diff reads.
- Project-writer Save to Folder uses the `project_folder.apply_patch` policy
  action, an exact draft version plus existence/SHA-256 precondition, atomic
  bounded writes, and a short-lived preimage record; it does not create a
  Proposal. A remote Location additionally requires its owning user and an
  online paired Host. History restore is draft-only and cannot mutate the
  Folder.
- [B19A](../BOUNDARIES.md#project-folder-boundaries) requires a durable
  `PolicyDecisionRecord` for protected-Folder, external-root, restricted/protected,
  full-diff and secret-like reads. The [four repository audit reasons](../modules/policy.md#wired-enforcement-points)
  include no independent external-root or restricted check. Local file and
  scoped diff paths can be refused before this policy audit. Remote reads
  force recording once they reach policy.
- Forbidden path patterns include `.ssh`, `.aws`, `.gcp`, `.azure`, `.gnupg`,
  `credentials`, `instance/secrets`, `config/secrets`, `.config/gcloud`,
  `.git/config`, `.env`, `.env.*` except template examples, private key
  filenames, `*.pem` / `*.key` / `*.p12` / `*.pfx` / `*.jks` / `*.keystore`,
  and CLI/package-manager credential stores: `.npmrc`, `.netrc`/`_netrc`,
  `.git-credentials`, `.pgpass`, `.pypirc`, `.my.cnf`, `.vault-token`,
  `.htpasswd`, `.s3cfg`, `.boto`, `.docker/config.json`, `.kube/config`,
  `.claude/.credentials.json`, `.codex/auth.json`, `.config/gh/hosts.yml`.
  File reads are not redacted, so these are hidden from listings and refused
  rather than shown; `looksSecretLikePath` (the audit reason) covers the same
  set.
- [Files & Code](../modules/project-files.md#invariants) requires single-file
  path restrictions for scoped and whole-Folder diffs. For nonempty patches,
  the [per-file check](../../packages/folder-read/src/read.ts) rejects blocked
  names returned by `git diff --name-only -z --no-renames`. It ignores the
  listing's exit code, so coverage depends on the names returned. Patch
  output is bounded, secret-like header matches are refused and matching
  key/value lines are redacted.
- Forbidden write suffixes: `.py`, `.sh`, `.bash`, `.zsh`, `.fish`.
- Paths resolved to absolute before validation; no symlink race conditions.

**Strict-host Run isolation** (`packages/host-daemon/src/strictNamespace.ts`,
built on the host, not here): an empty root receives only system runtime trees,
exact DNS/NSS/linker/CA configuration paths (never the whole `/etc`), the Run's
HOME, its working directory bound per the Run's `sandbox_mode`, and the
explicit binds the daemon materialized for it — its run directory, a managed
copy's tree, the daemon's own package. Each is bound at its own path rather
than remapped, because the daemon is the only component that resolves paths.
Other Runs' workspaces, other Agents' profiles, the instance's secrets, its
internal token and the daemon's own registration are absent from both the
namespace and the environment. Network reach follows the Run's
`egress_profile`, but **only `none` is containment** — the namespace gets
`--unshare-net`. `default` and `install` point the Run's proxy variables at the
daemon's CONNECT proxy, which refuses and records; a process that ignores those
variables reaches the network anyway. See section 10's egress paragraph, which
states the same limit.
Namespace preflight failure is fail-closed.

**Artifact export** (`server/src/modules/artifacts/` and run artifact materialization):
- paths escaping the artifact storage root return no file.
- Paths resolving into the configured sandbox root are rejected
  (`artifacts/repository.ts`). The root remains a configured location on the
  machine.
- Artifact read checks verify space and visibility before a stored file is resolved.
- Custom Source handler load and retention use the same relative-path + `isInside`
  refusal (`customSources/artifactStoragePath.ts`); a `../` `storage_path` cannot
  `require()` or unlink a file outside the artifact root.

**Official plugin personal rows.** The Diary operation package (Plan 7) keys
every read and write by the host GUC `rainver.user_id` (the person the call
acts for), its operations are `sensitive` under §8g, and its reflection Job runs
in the enqueuing person's scope; save and delete are person-only and an Agent
can only propose an append. Finance
`visibility = private` personal accounts are hidden from other Space members
on account list, ledger, balances, transaction list/directives, and Beancount
export — not only on the account catalog. Production `INSERT INTO
memory_entries` remains only `memoryApplyRepository`; a new plugin type that
wrote that table directly would bypass ADR 0003.

**Reads are grouped by what kind of data they return, and each kind has one
helper.** A list must not answer something the detail page refuses.

- **Run-derived rows** — Runs, Proposals, Artifacts, `task_runs`,
  `task_evaluations`, Project work events, agent-group messages — go through
  `runReadSql` / `proposalReadSql` / `artifactReadSql` / `runInheritedReadSql`
  in `access/contentAccessSql.ts`. Do not write that pair in the domain that
  shows a Run's output: the Room half gets dropped.
- **Room transcript** — every reader of `messages` that answers a *person*
  uses `visibleRoomTranscriptSql`, applied unconditionally rather than behind a
  flag a caller could pass `false` to. Agent replay and continuation lookups
  read the internal rows through `visibleMessagePathSql`, which is the
  point of storing them in order. A domain-event continuation is stored as a
  `user_instruction` so replay sees it in order, and is marked
  `room_display = internal`, so the Room transcript, the pick-by-id surface,
  the context window and the agent-group timeline all leave it out; the group a
  continuation opens is named after the event, not after the machine's own
  prompt.
- **Room message text to a personal model** — the personal Assistant's model
  is given a Room message only through `modelRoomMessageSql`
  (`rooms/modelTranscript.ts`), by what the server recorded when it wrote the
  message: a person's message (no Agent sender) shown in the conversation, on
  the branch the reader reads, with no marker of text a server writer copied
  from a private source (a shared Gmail summary, a Source goal's request), and
  never its attachments. The composer's `text_origin` describes how the text
  was entered and admits or refuses nothing: a client's word is not proof. A
  new server writer that copies private-source text into a person's message
  must mark it so the predicate leaves it out. Pages count only admitted
  messages and tell the model nothing of what they left out. See
  [ROOMS](../modules/rooms.md#message-text-origin) and [AGENTS](../modules/agents.md).
- **Notes and Knowledge** — one read (the content predicate plus the
  disclosure access level) and one write check, `assertWritableSpaceObject`: anything but
  `space_shared` belongs to its owner, a Project-bound object also needs writer
  authority in that Project, and a reader served the object at `summary` may not
  replace the body they are not shown. Readable is not writable — a
  `selected_users` grant hands out reading. Every note mutation goes through it:
  update, rollback, delete, placement add and remove, share revoke, tree
  reorder, a notebook-chat edit, and the capture relocation that takes blocks
  out of someone's note. The deleted-note purge deletes only notes its caller
  could have deleted. Do not purge Space-wide with no object named. That
  destroys every member's wastebasket.
  Knowledge *items* and *claims* keep their own owner-only mutation rule
  (`canMutateKnowledge`), which is stricter than this one, not looser;
  unifying them would widen who may edit a shared item and is left alone
  deliberately. Free-text search matches a *body*
  only at `full` access; the title stays searchable at every level. Do not
  match a withheld body. The search would hand it back a character at a
  time. The retrieval projection carries `owner_user_id`, not whoever created
  the row.
- **Source decision items** — a review action that republishes an item's
  content reads it as the reviewer, and demands full access
  (`sourceItemFullContentReadClause`). A Proposal built from Source material
  takes the narrowest visibility of what it quotes rather than a hard-coded
  `space_shared`, and a briefing's output artifacts go through the Artifact
  predicate.
- **Finance ledger** — `findAccountForViewer` is the one resolver for every
  account id, with a `writable` mode for close and visibility changes; import
  validation loads the ledger *this person* can see, and the server names the
  imported file so the filename filter over validation errors cannot be pointed
  at the stored ledger's own errors. An account this person may not change
  answers "not found", not one of three different 403s. An import batch — its
  entries, their original text, mapping, retry and review — belongs to the
  member who uploaded it; another member's request for it, or a second upload
  of the same file by another member, is refused without describing it.
- **Publications** — a revoked snapshot's `snapshot_hash` is withheld with the
  body it hashes, and an import block names the imported copy only to the person
  who imported it.

<a id="outbound-http"></a>**Outbound HTTP.** The control plane's
[`fetchGuarded`](../../server/src/modules/sources/outboundUrlSafety.ts) adapter
uses [`guardedFetch`](../../packages/outbound-guard/src/fetch.ts) from
`@rainver/outbound-guard` for requests such as [Source downloads](../../server/src/modules/sources/sourceFetch.ts).
Other transports can reuse just the [address checks and pinning](../../packages/outbound-guard/src/guard.ts).
For example, the Folder clone proxy checks CONNECT targets while Git handles HTTP.

- Only `http:`/`https:` URLs without embedded credentials.
- The host is resolved and refused when **any** answer is private, loopback,
  link-local (including cloud metadata), unique-local, CGNAT, IPv6 multicast or
  site-local, or one of the IPv6 spellings that carries an IPv4 address inside
  it (IPv4-compatible, NAT64, 6to4, Teredo). The [Host proxy](#a-runs-network-reach-on-the-built-in-host)
  shares the [block list](../../packages/outbound-guard/src/blockList.ts) for
  local checks. Its transport determines how it handles synthetic answers.
- **The connection is pinned to the address that was checked.** The guard hands
  the HTTP client a lookup that answers with that address, so a resolver cannot
  answer public for the check and private for the connect. TLS still validates
  against the hostname.
- `guardedFetch` handles redirects manually and checks and pins each hop.
  `requireHttps` enforces HTTPS throughout. If the initial URL uses HTTPS
  and the request has static credentials, the guard refuses any HTTP hop
  even when it would strip those credentials.
- On each hop matching the **initial origin**, the guard merges static
  `credentialHeaders` over `headers`, including on a return to that origin.
  For other origins it keeps only the static `headers` entries except
  `Authorization`, `Cookie` and `Proxy-Authorization` (case-insensitive).
  Those three names and all entries in `credentialHeaders` count as static
  credentials. Never mix API keys or other secrets into `headers`. Put static
  secrets in `credentialHeaders`.
- After pinning, the guard merges both header sets returned by `headersForHop`
  without applying the static origin or downgrade checks to them. The caller
  must authorize credentials for that specific hop. The optional `beforeSend`
  runs next, before each physical send. The [Source broker](../../server/src/modules/sources/sourceRequestBroker.ts)
  checks the route, quota and authority there. [Gmail watch](../../server/src/modules/sources/gmail/gmailWatch.ts)
  restricts its bearer to the fixed watch URL and checks admission before sending.
- Request bodies require explicit `maxRedirects: 0`, a method other than GET
  or HEAD and at most 64 KiB after encoding. The guard never replays a body.
- A 304 is terminal. The guard cancels other 3xx bodies even if `Location`
  is missing. It cancels non-OK terminal bodies unread by default. The Source
  broker and [Gmail OAuth transport](../../server/src/modules/sources/gmail/gmailOAuthTransport.ts)
  set `readErrorBody: true` to read them under the [same byte limit](../../packages/outbound-guard/src/body.ts)
  as OK responses (`maxDownloadBytes`), cancelling excess data. One deadline
  covers DNS, redirects and body reads.
- A blocked address and a name that resolves nowhere answer with the same
  message and the same persisted diagnostics, so the refusal is not an oracle
  for which internal names exist.
- The Open Skill importer uses this same guard through
  `skills/skillSourceFetch.ts`, adding a same-host GitHub allowlist on every
  hop before connecting. File bodies have a 256 KiB read ceiling and GitHub
  metadata an 8 MiB ceiling; excess and unsuccessful bodies are cancelled.
- The [Host CONNECT proxy](../../packages/host-daemon/src/egressProxy.ts)
  has no separate timeout for target DNS lookup. The subsequent 15 s socket
  or upstream CONNECT request timeout sets no end-to-end deadline. The Run's
  own budget is separate.
- ModelProvider calls are **outside** this HTTP guard. A `base_url` may name a
  private or loopback address for a self-hosted model server. Live model
  listing and connection tests can therefore probe internal endpoints.
  A private address alone does not establish [local egress](../modules/provider-policy.md#local-deployments).
  The [egress policy](../../server/src/modules/retrieval/egress/egressPolicy.ts)
  requires a `trusted_local` declaration in the Provider's home Space, use
  in that Space, a direct route to an instance-network endpoint and a
  model that is not classified as cloud-served.
- A Folder clone is the one git transport the server opens on a member's
  behalf, and it is inside the boundary: HTTPS only, through a per-clone
  loopback CONNECT proxy that resolves every host (including each redirect)
  through the outbound guard and dials only the pinned address
  (`modules/project-files.md`).

### Shared file bytes

The `files` module ([modules/files.md](../modules/files.md), B71) keeps no
permission. A byte route names a use, asks that use's site through
`authorizeFileUse`, and hands the answer to `serveFile`, which accepts nothing
else. The site is asked again for every request, ranges included.

- Three routes serve stored files: a Source item's original, an Artifact's `/content` and
  its `/export`. Each runs the gate it had before: the item with that exact snapshot, or
  the Artifact, through the item as well when a raw snapshot names it. `version_id` opens
  only a version that the use shows. The two sites answer with oversight or, for a caller
  that must read as the person alone, without it (`includeOversight`, no default).
- Originals from before files that could not be joined are no stored files. They are read
  through `storage_path` after the same gate, export included, and are the only Source PDFs or
  Project documents that are. No link below the storage root is followed to them.
- `/api/v1/files/uploads/{uploadId}` and `/content` answer only the person who
  started the upload, in the Space they started it in, while it is unfinished.
  Another member, another Space, an unknown id and an ended upload give the same
  404. After it ended the uploader can still read its state; the receipt in it
  appears only while they can open the result.
- `PATCH` is a byte transport without its own operation. Its size and rights come
  from `file.upload.begin`; session, active Space and CSRF origin checks apply as
  to any request. A request is limited to 16 MiB and to the admitted size, counted
  while reading, and a body of another content type is refused unread.
- The served type comes from the stored bytes, never from the name or the
  client. Only PDF, five image types, common audio and video, and UTF-8 text are
  served as themselves; HTML, SVG and XML are `text/plain`, anything else is an
  `application/octet-stream` download. Every answer of `serveFile` and of the
  upload's `/content`, refusals included, has `nosniff`,
  `Content-Security-Policy: sandbox; default-src 'none'` and
  `Cross-Origin-Resource-Policy: same-origin`, and is an attachment unless the
  request asks for `disposition=inline` and the type is one of those above. The two content routes show
  a PDF in place without being asked, in the same sandbox. The page's own policy allows
  `media-src 'self' blob:`; `blob:` is for the sound or video that the same tab is still uploading.
  The page shows a text as text and never puts a stored file into a frame.
- Viewing is receiving: a person who may view a type that is shown in place can save its bytes. `exportable` only
  decides whether Rainver offers the download and serves the types that cannot be shown.
- A download, picture, sound or video is fetched by the browser itself, with the session cookie and the Space in the
  `space_id` query, but without the header that names the account of the tab. So the web app first asks with `HEAD`, which
  carries that header (`contentType` in `apps/web/src/api/fileContent.ts`), and starts nothing after a refusal or
  a sign-out. What the browser asks after that is decided for whoever is signed in then: a download that began goes on
  when the person signs out, and after a change of account in another tab the next part is judged for the new account.
- A PDF's cover is drawn in a process of its own (`files/coverDrawing.ts`): one compiled file, no shell,
  an environment of `PATH`, `HOME`, `LANG` and `TMPDIR`, the open file as its input and the
  picture as its output. It is given no database address, secret or storage path. pdf.js may evaluate no code and
  load nothing from outside the file (fonts, character maps, colour profiles, XFA). `prlimit` ends it at 2 GiB
  of memory and 60 s of processor time, the server after 30 s, and its answer is accepted only as a WebP picture
  of bounded size whose headers agree with the bytes received. It runs as the server's user and without a file-system or network sandbox of its own. A
  cover leaves only through the gate of the content (`.../cover`).
- The local store opens regular files only, follows no link below its root when it reads,
  writes, creates or deletes, and refuses to work when its marker file is missing
  (503), so an unmounted disk is never taken for an empty one.
- Nothing tells a person that the Space already had the bytes they sent: every
  byte is always transferred, commit runs the same statements either way, and the
  answer has one shape. `file.upload.matches` names only files of the chosen holder that
  the person can open now.
- A place that shows a file to a Project's readers is made only when all of them can already
  read that version in full, or by somebody who manages the file
  ([Projects and other places](../modules/files.md#projects-and-other-places)). A new version
  needs the manage right at every place it would appear in.
- A purge needs the recycle bin and the manage right on every place the file had. Only a person can
  ask for it. The instance admin sees sums, counts and quotas of each person
  (`file.storage.accounts`), and neither files, names nor places; everybody else gets 404.

### Deployment and network exposure

- The deployer has host-equivalent authority because it mounts docker.sock. Its Unix
  socket is private to the deployer sidecar and is not an app, agent, evolution,
  code-patch, capability, automation, job, or scheduler surface.
- The sidecar mounts `ops/` read-only and no checkout, and receives only the internal
  token through `.deployer.env`. It is the **only** holder besides the server.
  The daemon holds a bearer token for its own Host row and nothing that
  reaches an internal route. So the integrity of a job's stage events is bounded by
  the deployer's alone: an internal-token holder can claim a queued job or report a
  stage, but only the instance administrator can create one. ADR 0020 §1 chose that reuse deliberately; confirming it is still the
  right trust boundary is an item on the instance-update acceptance in
  [`../tasks/deferred-register.md`](../tasks/deferred-register.md). `RAINVER_ENV_FILE_READONLY=1` makes the shared ops
  library refuse to create or edit the instance `.env` and refuse to regenerate the
  files derived from it. The mode root itself stays writable — the deployer writes the
  pre-migration dump there — so this is a guard on the deployment scripts, not a
  sandbox; docker.sock remains the authority that matters.
- Product deployment routes are instance-admin only
  ([ADR 0020](../decisions/0020-instance-update-through-deployer-pull.md)): creating a
  `deployment_jobs` row is the human approval, and the job's append-only stage events are
  the audit. `/internal/deployment/*` accepts the internal token alone and can report
  stages and claim work, never create it. The server gains no Docker authority under it:
  the pull loop runs in the deployer sidecar, which is the only container that talks to
  docker.sock or a registry.
- The instance must not be exposed directly to the public internet. Production TLS
  termination is a deployment concern. Mutating cookie-authenticated requests refuse
  any explicit `Origin` other than the configured frontend (`PUBLIC_BASE_URL`); there
  is no request-derived same-host fallback. Session cookies are always
  `HttpOnly` and `SameSite=Lax`, and carry `Secure` whenever `PUBLIC_BASE_URL` is
  HTTPS; a loopback HTTP instance (the development default) issues them
  without `Secure`, since production refuses any non-loopback HTTP
  `PUBLIC_BASE_URL` ([`modules/auth.md`](../modules/auth.md)). The server believes `X-Forwarded-*`
  only from the frontend proxy (`SERVER_TRUSTED_PROXY_HOST`, resolved by name,
  one hop), so `request.ip` is the client that proxy saw; a direct peer such as
  a Run on the built-in host cannot choose it. The request Rainver builds for
  Better Auth carries that `request.ip` as its only `X-Forwarded-For`, so Better
  Auth's per-IP rate limit and the recorded session address cannot be steered
  by a client-sent header. Better Auth is the sole judge of a session cookie it
  issued: a cookie whose signature it rejects is not a session, whatever raw
  token precedes the signature. Pairing-code registration is
  rate-limited per client IP (10 attempts / 10 minutes, persisted under the
  instance cache) — IPv6 by /64, because a /64 is the smallest block an ISP
  hands out and counting whole addresses let one caller take the quota once per
  address. Expired buckets are dropped and the map is capped, so an
  unauthenticated caller cannot grow it, and the window is written out off the
  request's own stack. The pairing code is 13 Crockford base32 characters — 65
  bits — with a ten-minute life. The limiter counts repeated attempts. It does
  not stand in for guessing that code.
  The host WebSocket upgrade requires a
  host bearer; a pairing code is not a bearer, and an upgrade without one is
  answered 401.
  Run tool frames are accepted only on that Host's current socket for a
  matching launch and live Run tool token. The daemon keeps the token out of
  the runtime and submits only typed tool requests from the private local
  bridge. Every request uses the existing Run-scoped grants and policy.
  <a id="guarded-get-routes"></a>**Guarded GET routes.** A top-level cross-site
  GET can carry a `SameSite=Lax` cookie even without an `Origin`. The following
  handlers call [`stateChangingReadAllowed`](../../server/src/gateway/csrfOrigin.ts)
  before checking identity. The streams can start [Host runtime installation
  login or logout](../../server/src/modules/hosts/routes.ts), [ordinary tool
  account setup or login](../../server/src/modules/hosts/ordinaryToolAccountRoutes.ts)
  or [managed subscription login](../../server/src/modules/providers/commands/routes.ts).
  [Project Folder routes](../../server/src/modules/projectFolders/routes.ts) guard
  `tree`, `search`, `file`, `file/note-backlinks`, `git/status` and `git/diff`. Backlinks
  first reuse the file read. Host I/O, Git commands and [policy audit
  records](../../server/src/modules/projectFolders/repository.ts) depend on the
  operation and location. [Run file preview](../../server/src/modules/runs/routes.ts)
  (`GET /api/v1/runs/:runId/file-preview`) can read a [Run output, isolated
  workspace or Project Folder file](../../server/src/modules/runs/filePreview.ts).
  [Material processing status](../../server/src/modules/sources/materialProcessing/routes.ts)
  (`GET /api/v1/sources/items/:itemId/processing`) retains the historical guard
  as an exception for a read-only poll. [Run finalization](../../server/src/modules/sources/materialProcessing/items.ts)
  settles the result.
  The GET check **fails closed**. A nonempty `Origin` decides first, even when
  `Sec-Fetch-Site` is present. Its parsed origin must match `PUBLIC_BASE_URL`,
  which allows a configured sibling frontend. A malformed or foreign origin
  fails immediately. When `Origin` is absent or empty, a nonempty
  `Sec-Fetch-Site` decides. Only `same-origin` and `none` pass. A sibling site
  can initiate a `same-site` navigation with the cookie, so that value fails.
  Only when both headers are absent or empty can a nonempty `X-Rainver-Space-Id`,
  `Authorization` or [`X-Rainver-Internal-Token`](../../server/src/gateway/internalAuth.ts)
  satisfy the check. These are client signals only. Each route still authenticates
  the caller and checks authority separately. Refuse requests with none of these
  signals because a cross-site navigation can lack both browser headers. A new
  route whose only effect is its response must not use it. The host usage route
  reads `host_runtime_usage`; the probe is the POST beside it. Its subscription-usage
  account projection also only reads the cache, including the full login email
  and optional workspace display name, filtering Host quota permissions
  before grouping vendor identities. Guarding these reads would refuse an ordinary
  cross-origin read for nothing. The OAuth pair,
  `GET /api/v1/auth/google` and its callback, creates a session by design and is
  protected by its own state cookie instead. It is **not** the only GET left
  that writes: a detail read records a `content_access_logs` row, `GET
  /api/v1/memory/:memoryId` bumps `access_count` and `last_accessed_at`, the
  information-digest reads rebuild their own rows, and a few others ensure a
  draft or an id on first read. Those are recorded rather than guarded — each
  needs a resource id the caller already knows, and the writes are the read's
  own bookkeeping — with one consequence worth stating: an attacker who knows a
  memory id can drive a forced read from another site, which both delays that
  memory's demotion and writes an access-log row naming the victim as reader. A cookie-authenticated **write** takes a
  `Sec-Fetch-Site` term beside its `Origin` check too, but a weaker one: it
  refuses an explicit cross-site value and otherwise allows, including a
  request carrying neither header, because a non-browser caller — a host
  daemon, the Run CLI — sends neither and `SameSite=Lax` covers the browser.
  The read check has no such fallback available, so it fails closed. Do not
  require `application/json` on writes. The property it buys is what
  `Sec-Fetch-Site` already decides, and the activity import route takes a real
  `multipart/form-data` upload, so the rule would need an exception for the one
  route most worth guarding. General CSRF-token hardening is not implemented.

Every `/api/` response carries `Cache-Control: no-store, no-cache,
must-revalidate, private` — from one `onSend` hook, and from
`sseResponseHeaders` for the four event streams that write their own header
block with `reply.raw.writeHead` — flushed to the socket before any hook could
set a header, whether or not the route also hijacks the reply (two of the four
do). `no-cache` alone forbids reuse without revalidation but permits a
shared cache to *store* the body; one of them carries live conversation
turns. Do not stop at `no-cache`. They add `no-transform`, which matters only on
a stream: an intermediary that re-buffers the response holds every event until
it ends — the surface is somebody's
private content answered against their session cookie, and a route that forgot
the header would be invisible. It is set in Fastify rather than with an nginx
`add_header` on the API location, because nginx *replaces* the inherited
`add_header` set in any location that uses one, so setting it there would
silently drop every security header from API responses.

The production frontend nginx sends `nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy`, `Cross-Origin-Opener-Policy: same-origin`, a
`Permissions-Policy` that denies the device APIs the app does not use — with
`microphone=(self)`, which voice capture on the Capture page needs. Denying it
breaks Capture, and only in production. The same-origin CSP is defined **once** in `apps/web/security-headers.conf` and
`include`d by every location that sets a header of its own. Do not keep a
second copy: the copies disagree.
One response differs, through one nginx `map` variable inside that single copy:
the offline Notes SQLite worker script (`/assets/sqlite.worker-<hash>.js`, from
the current build or the retained previous one) gets `'wasm-unsafe-eval'` in
`script-src`. A dedicated worker runs under its own response's CSP, and without
this the browser refused to compile SQLite's WebAssembly, so offline Notes never
started in production. Pages and all other responses keep `script-src 'self'`;
JavaScript `'unsafe-eval'` and inline scripts stay off everywhere. Widen neither
the pattern nor the token. Caches keep a hashed script with the headers it
arrived with, so the build derives that worker's address from both nginx files
(`apps/web/sqliteWorkerAddress.ts`): a policy change always ships as a new
address. A rolled-back server can still answer for a newer address first. Clients
skip and refetch such a copy ([Failure messages](../modules/sync-and-conflicts.md#failure-messages))
and never rewrite the headers of any response.
The service worker's Notes downloads use `credentials: 'same-origin'`, so a sign-in
proxy can keep `/assets/` protected. The paths come only from the build's inventory,
redirects are errors and each body must match its SHA-256. The hashed-asset cache
refuses redirected answers. Do not exempt static files from such a proxy, follow its
redirects, or loosen these checks. `notesSignInProxy.browser.ts` covers them.
`frontendProxy.test.ts` covers both rules, the Notes browser fixture
sends these headers, and `notesNginx.browser.ts` compares them with a real nginx.
`img-src` allows `https:`, and that is deliberate: the Library reader renders a
captured article with the article's own remote images
(`image_policy: "remote_reference"`), so this header cannot be the layer that
stops a model-named one. Do not tighten `img-src` here. It breaks every
captured article's images, and only in production, because dev serves no
headers. The **renderer** is the boundary:
chat markdown and every model-authored document render a cross-origin
image as a link and never fetch it, and the reading core's `remoteImages` is off
unless a caller opts in, which only the captured-article surface does. `http:`
stays out, as does every bare scheme on every other directive. Getting the
second layer back for images needs a trusted image-host allowlist, which O3
defers until there is a real need. `style-src` still allows inline styles — the
UI library writes them, and a nonce needs a request context a static file
server does not have. The theme script that runs before first paint is a file
rather than inline, because `script-src 'self'` blocked it: it silently did
nothing in production and worked in dev, where Vite serves no CSP. The desktop
(Tauri) shell has a policy set rather than `csp: null`; it is close to this one
and **unverified** — the shell is an unbuilt scaffold (ADR 0005), its webview
origin is not the instance, and nobody has run it against a control plane.

**No model-authored text loads an external image** (D5). One
`safeStreamdownProps` config is spread by every renderer, and it holds three
defences, because no one of them covers the whole surface:

- its `img` component renders a cross-origin source as an ordinary link —
  domain visible, full URL on hover, new tab — instead of an `<img>`.
  Click-to-load is not used. The click sends the same URL, so it only turns
  zero-click into one-click;
- `urlTransform` blanks a `src` that is neither same-origin nor `http(s)`. It
  is called only for the keys in `html-url-attributes`. It cannot
  be the whole answer;
- the **sanitize schema** drops `<source>`. `<picture>` resolves to its first
  matching `<source>`, so an external `srcset` there fetches with no click —
  and the same-origin `<img>` the component renders is what activates it, since
  a `<picture>` with no `<img>` fetches nothing. `srcSet` is not a key
  `urlTransform` sees and `components` governs only elements we name, so
  neither of the other two defences reaches it.

Streamdown's default pipeline *is* `rehype-raw` → `rehype-sanitize` →
`rehype-harden`, so model-written HTML is parsed into real elements and a raw
`<img>` arrives at the same component as a markdown one. `skipHtml` does **not**
help: it visits `raw` nodes after the unified run and `rehype-raw` has already
consumed them, so it finds none and silently does nothing. Do not trust
`skipHtml`. What stands between model-written HTML and the DOM
is the sanitize schema. That schema is the boundary, not a precaution. An image the instance serves itself still renders inline.

The same rule reaches the *other* renderer. A Library summary or digest is
written by a Run over ingested third-party items and is displayed through the
Tiptap reading core, not through Streamdown — so that core takes the decision
too, as an explicit `remoteImages` flag that is off unless the caller says
otherwise. Do not give both kinds of document one answer. A digest could be
induced to fetch from a host the model named.

The flag is passed down rather than decided at the workspace, because
`ReaderWorkspace` renders more than one kind of document too: a captured
article, whose images are part of what the person chose to read, and a research
report, which a synthesis Run wrote over the same ingested items. Only the
captured-article page opts in. Do not decide it one level up. That would
give both the same answer. Do not rest on the report projection emitting no
image nodes.

Two differences worth stating rather than discovering. An external *link* in
chat goes through Streamdown's confirmation modal; the link a blocked image
degrades to does not, because it is our own anchor — it is one click, against
two, and it carries more information than a text link does (the domain in the
text, the full URL in the tooltip). And a blocked image does not always reach
that link: a `data:` source, or one carrying embedded credentials, renders as
nothing at all, and a source `rehype-harden` rejects first gets its own
placeholder. D5's promise holds for the ordinary case.

The PWA service worker must not cache authenticated `GET /api/v1/*` bodies; the
app deletes that cache unconditionally at boot as well as on logout and on a
confirmed session expiry, because a cache written by an older build outlives the code that stopped
writing it. Logout clears local and session storage against a list of what to
**keep**, not what to delete — a delete-list retained every new content key
until somebody remembered to add its prefix — and announces itself to this
browser's other tabs, which would otherwise keep a rendered page full of the
previous person's content. A confirmed `/me` 401 announces the same way, since a session
revoked server-side otherwise reaches only the tab that happened to ask. The
keep-list holds appearance and layout only; one entry, `rainver:scene-collapsed`,
is a map keyed by scene id, which is safe while scene ids come from the static
module registry and would not be if one ever became a Space or Project id.
The Reader adds two layout entries, `rainver:reader-layout` (whether contents
and inspector were open) and `rainver:reading-density`; its kept Reading list
and return point live in sessionStorage, which keeps nothing, and the person's
Reader appearance is server user settings with an in-memory copy registered
like the drafts below.
Clearing is deliberately lossy in the harmless direction: a person's Context
Ops explain presets go with it. Authenticated state kept only in a tab's memory
registers its own clearing with `registerInMemoryResidue` (`lib/sessionResidue.ts`),
which the same logout/401/other-tab path runs. Unsent Reader comments use it:
they are never written to browser storage, and clearing also drops in-flight
send claims and advances a session epoch so a reply from the earlier session
cannot alter the next person's drafts. Drafts are keyed by Space and document,
not by user; isolation between accounts relies on this clearing path, which a
sign-in as someone else without logout, 401 or another tab's logout would not run. The browser treats server-authored in-app hrefs as
same-origin paths only, resolved through `URL` rather than judged as text:
`/..//evil.example` passes every textual rule and the browser then collapses it
to `//evil.example`. The same rule decides the OAuth `next` parameter
server-side. Avatar images accept `http(s)` and refuse `data:`.

### What a spawned process inherits, and what is written down about it

- **One environment builder per kind of spawn.** [Run launch](../../packages/host-daemon/src/execution.ts)
  separates the ambient base from launch overrides. `provider_lease` uses
  the B67 allowlist. Only the binding may select the backend. `host_login`
  and absent bindings strip runtime vendor prefixes, plus four XDG roots
  for relocating `host_login`. Strict Hosts always rebuild from the allowlist.
  Personal read-only and mixed namespaces reapply the selected base before
  derived settings. Both namespace paths force a per-Run `HOME`.
  Use [`helperProcessEnv`](../modules/hosts.md#helper-process-env) for vendor
  helpers, including installers, probes and history discovery. Keep provider
  API keys and managed OAuth tokens out of helper environments and never log
  secrets. Some non-vendor callers supply narrow inputs to this builder.
  [daemonLease.ts](../../packages/host-daemon/src/daemonLease.ts) supplies only
  `PATH` for `flock`. [sourceLibraries.ts](../../packages/host-daemon/src/sourceLibraries.ts)
  supplies a fixed `PATH` and `LANG=C` for `ldd`. [sourceCapability.ts](../../packages/host-daemon/src/sourceCapability.ts)
  supplies a fixed `PATH` plus `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`
  when set for `systemctl --user show-environment`.
- **Credential-bearing daemon requests do not follow redirects**: the
  control-plane calls each carry this host's bearer token (registration
  exchanges a pairing code for a long-lived one), and the Claude usage probe
  carries the owner's OAuth access token.
- **Runtime artifact downloads are credential-free:** they may follow publisher
  redirects, but every hop must remain HTTPS and pass the outbound URL guard.
  Direct downloads pin the checked public address. On the built-in Host only,
  the instance-admin-selected `system_tun` route may pin a synthetic RFC 2544
  address for a hostname if no real private answer is present; a literal fake
  IP is still refused. The `http_proxy` route uses an explicit HTTP(S) CONNECT
  proxy, which owns final target resolution, with NO_PROXY exceptions returning
  to direct pinning. Non-direct binary downloads require a pinned SHA-256.
  Every mode retains the body-size ceiling, bounded whole-download deadline,
  renewable inactivity timeout, temporary-file staging, and checked Range
  retries. A publisher that ignores Range causes a fresh download.
- **The daemon's `server_url` is re-checked on read**, not only at pairing time
  — plain HTTP only for an address that is this machine. "This machine" is judged as an
  address. Do not use `startsWith("127.")`. It matches `127.evil.com`. The built-in host is exempt, because it adopts a credential
  the instance published to it over the Compose network, where the control plane
  is `http://server:8010` and there is no pairing at all; the exemption is
  decided by an environment variable set only inside that container, not by the
  config's own `trust` field, which lives in the file the check distrusts.
- **Codex's strict-host sandbox rewrite** sets the *top-level* `sandbox_mode`
  and writes only inside the Run's own profile directory — the Agent × container
  profile, never the installation's login home, which every Agent on the host
  shares. TOML scopes a key to the table above it. Do not match `sandbox_mode`
  anywhere it appears: that rewrites the first named profile's key, leaves the
  default the Run reads untouched, and changes a profile configured for
  something else. A table header is a bracketed name **alone on its line** (a
  bare leading `[` also matches a multi-line array's continuation), **at
  bracket depth zero** (a final array element carries no trailing comma and so
  reads exactly like a header), counted over the line with **strings and
  comments removed** (one unbalanced `[` inside either pins the depth and
  disables the scan). The scan for an existing key carries the same
  string-awareness. Do not rewrite a `sandbox_mode` line inside a multi-line
  string: Codex starts, and the Run cannot write, with no error.
- **Evidence and audit redaction.** One module (`runs/evidenceRedaction.ts`)
  decides what a secret looks like in free text. The name allows leading word
  characters, because `\b` does not fire between `_` and a letter. Do not
  anchor it as `\b(token|secret)`: `access_token=`, `refresh_token=`,
  `id_token=` and `client_secret=` would pass through. It also covers quoted
  JSON keys, a bare `?key=`, `AIza…`, GitHub tokens, JWTs and `Basic`. A value
  that is one of the words a process uses to say a
  credential is *absent* is deliberately left alone: redacting `secret: absent`
  hides the answer and protects nothing. The pattern that keys on a *name* is
  anchored rather than led by an unbounded quantifier. A greedy `[\w.-]*` in
  front of the alternation is quadratic, and a member-authored Custom
  Source handler that logged 64 KiB on one line would hold the event loop.
  The anchoring is what protects the unbounded callers —
  `redactSecretPatterns` is handed a Custom Source handler's whole log, and a
  5xx provider body, with no ceiling of its own. `redactEvidenceText`, which
  persists, additionally truncates before it scans, reading a little past the
  cut so a credential straddling it is still matched whole rather than left as
  a head too short to recognise.
- **The policy audit sanitizer** (`policy/sanitizer.ts`) is a different
  mechanism on different input — decision metadata, not request logs — and it
  matches key names by case-insensitive *substring*, so `api-key` covers
  `x-goog-api-key`. Bare `authorization` is deliberately **not** on its list:
  substring-matched inside the policy module, which is about authorization, it
  would redact `authorization_request_id` and every other field that links an
  audit row to its decision. `proxy-authorization` is covered where it actually
  arrives — the request-log redact paths above.

### A Run's network reach on the built-in host

Three profiles, stated by the dispatch and applied by the daemon:

| Profile | What it means |
| --- | --- |
| `none` | No network. The namespace is unshared, so this is the only one that **confines**. A provider-bound Run pinning sensitive plugin tools (ADR 0030 §4a) keeps exactly one path: its model channel — a loopback forwarder inside the namespace, a read-only-bound Unix socket, and a daemon relay that forwards only `POST` under `/<route>/<lease_id>` of this Run's provider-proxy lease (no CONNECT, upgrade, absolute-form target, other path or destination). That lease is `model_only` at the proxy: inference requests on the leased model with an allowlisted structure, no hosted provider tool, URL/file-sourced content or file/batch/stored-resource endpoint, so the provider cannot egress for the Run either. Native sockets, the Host, other loopback ports and DNS stay unreachable. |
| `default` | The proxy permits general web, Git and subscription vendor traffic but refuses listed package registry and download hosts. |
| `install` | [Per-Run dispatch](../modules/hosts.md#dispatch-the-runtime-decides-not-the-machine) lifts the registry restriction. The same address checks apply. Agent Runtime Profiles cannot grant `install`. |

**`default` and `install` share the container's network.** Only cooperating
clients follow the [launch proxy settings](../modules/hosts.md#host-egress-transport).
Clients can open sockets outside the proxy's policy and log because the
[namespace](../../packages/host-daemon/src/strictNamespace.ts) keeps the
`host-egress` bridge. The optional [completion log](../../packages/protocol/src/hostWire.ts)
holds at most 200 entries. On overflow the [proxy](../../packages/host-daemon/src/egressProxy.ts)
reserves the last slot for an `allowed: false` truncation marker.
[Orchestration](../../server/src/modules/runs/orchestrationService.ts) attempts
one `egress_refused` warning for the first 20 `allowed: false` entries, if
any. These can include policy refusals, tunnel setup failures and the marker
itself. An allowed tunnel does not prove delivery.

**The proxy checks CONNECT targets locally, including under `install`.**
After the name policy it checks the literal IP or all local DNS answers
against the [shared block list](#outbound-http). A private or metadata
answer still blocks the target even alongside a synthetic answer. Direct
connections, including upstream bypasses, dial a checked address. Only
`system_tun` and `http_proxy` when actually using the upstream permit synthetic
DNS answers for hostnames. Local checks cannot pin the address an upstream
proxy resolves for the original hostname.

Current limits, not closed by the rules above: pairing-code display, Origin + `SameSite=Lax`
CSRF without a token, CSP `style-src 'unsafe-inline'`, invite tokens in URLs,
proxy leases not pinning model/path (ADR 0008), the on-disk master key,
revoke-after-lease host files, a new plugin type inserting `memory_entries`
directly, finance `validate` error text that may name a hidden account,
workflow node Runs using `trigger_origin = job` (fail-closed), and deployer
internal-token reuse for stage events (ADR 0020; deferred-register
acceptance).

`research_notebook` notes use the note ACL. Knowledge and Notes withhold
`summary` bodies. Retrieval `context_taint` is attributed to the owner.
Post-processing decision items have an ACL. Current limits:
memory-maintenance scans still exclude only `highly_restricted` (ordinary
`private` may appear in an owner-private report); Room rolling-summary
workers do not receive structured `external_untrusted` (attach-time fence
prose remains inside copied content); `recordDetailRead` is not on every
detail surface; there is no Space leave/remove API (orphan private rows
after a membership ends remain); Source `GET /evidence-links` is Space-scoped
metadata. Source Job lists and counts require full access to every named live
Item/Connection parent. Manual execution applies the same parent gate without
oversight and requires Connection management permission for scans.

Agent version GET uses the same content gate as `GET /agents/:id`. Restore
is owner-only for an owned Agent. Activity, Artifact, and Run-turn `/io`
withhold `summary` bodies. `code_patch` rollback uses the same
`proposal.apply` and `project_folder.write_patch` gates as accept. Stale
`cancelling` recovery settles as `cancelled`, not a retryable `orphaned`.
Reader Artifact bodies also enforce the Artifact's full level, Room Run gate,
and current Source origin access. Current limits: Dev Vite bind-all (token
still required); `code_patch` payload bytes that live remote
browse would refuse; Learning Space-global `project_id IS NULL` visibility;
Home summary counts as Space-wide oracles (the failed-Job error preview beside those
counts is the viewer's own, as `GET /jobs/:id` is).

One summary-withholding type,
one authorizer per kind of shared command, one credential-spend authorizer, one
persona-write rule, one outbound HTTP guard, one read predicate per data class,
one spawn-environment builder, and one place that decides what a browser may
fetch and keep.

The dev Vite `/internal` proxy forwards only `/internal/hosts/ws`, which is
what production nginx forwards. On writes the [gateway check](../../server/src/gateway/csrfOrigin.ts)
allows only `same-origin`, `same-site` or `none` for nonempty `Sec-Fetch-Site`,
then checks nonempty `Origin` against `PUBLIC_BASE_URL`. Both may be absent.
[Guarded GET routes](#guarded-get-routes) use the first nonempty signal in
order of `Origin`, `Sec-Fetch-Site` (only `same-origin` or `none`), then a
recognized client header. They refuse requests without a signal. Chat
markdown does not load an external image.

Accepted gaps: CSP `style-src 'unsafe-inline'` stays,
because the UI library writes inline styles and a nonce needs a request context
a static file server does not have. CSRF is still Origin plus `Sec-Fetch-Site`
plus `SameSite=Lax`, with no token. A ModelProvider `base_url` may still name a
private address (see [ModelProvider egress](../modules/provider-policy.md#local-deployments)). An external *link* in chat can still carry data in its URL
when a person clicks it — rendering cannot close that, because the root is
prompt injection into the model's output, and the link is shown with its
confirmation step rather than removed; external *images* do not load on their
own (D5). There is no trusted image-host allowlist (O3). `img-src` still
includes `https:`. Do not drop `https:` without that allowlist.

**Knowledge body search has a hit/miss oracle through the retrieval index.**
`bodyMatchSql` gates an `ILIKE` on `full` access, but the sibling
`retrieval_chunks` search matches `tsv`/`plain_text` with no viewer term.
Revalidation redacts the returned text, and the row still comes back as a hit.
A summary-level reader can probe candidate substrings and reconstruct a
withheld body a piece at a time. Do not treat that redaction as closing the
oracle.

Finance ledger transaction create posts inside `withLockedBook`. A refused
posting does not leave a draft. `completeTask` judges completion in the asking
person's view. Settlement uses `missingRequiredOutputsForSettlement` and sees
every output. An Agent can be refused a close that settlement then accepts.
Each caller follows its own rule.

---

## 11. Dogfooding Readiness

| Use case | Status |
|---|---|
| Personal dogfooding (single user per space) | **Ready** |
| Family / shared-space dogfooding | **Ready** |
| Internal team / workspace dogfooding | **Ready** |

All durable-data API routes are authenticated and space-scoped. Authentication itself is
Better Auth-backed: the Rainver facade rejects pending/disabled identities, keeps provider
tokens out of persistence, stores only session digests, and exposes safe session ids for
revocation. Registration links use URL fragments and are cleared before the first request.
Session conversation history is protected by auth + space + user scoping. Activity → proposal → memory boundary is
enforced. Project Folder path traversal is blocked. Artifact export is space- and
visibility-gated. Credential secrets are not exposed in API responses. Egress approval for
personal memory is enforced and tested.

Durable-behaviour tests run against real PostgreSQL. Do not treat a printed
test count as current.

---

## See Also

- `.agent/modules/auth.md` — Better Auth composition, registration, recovery and admin boundaries
- `docs/POLICY_AND_PRIVACY_BOUNDARIES.md` — canonical stable policy reference
- `docs/PERSONAL_MEMORY_GRANT.md` — personal memory grant lifecycle
- `docs/THREAT_MODEL.md` — threat model
- `.agent/architecture/POLICY_ENFORCEMENT_INVENTORY.md` — per-domain enforcement status
  and PersonalMemoryGrant implementation detail
- `docs/TARGET_VIEW_MODEL.md` — ExecutionContext and cross-space aggregation design

Monitor child creation (`source_connection_id`) inherits only an authorized
parent in the request Space. The named human creation port never searches a
parent id globally to change Space. An input Project cannot substitute for the
parent's actual Project; its current read/manage and Project writer gates,
including authoritative locked rechecks, apply before a child write. A deleted
parent is hidden even for the original receipt/Monitor creator. New-root private
Personal placement is unchanged; this grants no Agent or arbitrary durable
creation placement authority.
