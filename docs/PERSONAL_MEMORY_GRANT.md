# PersonalMemoryGrant

## Purpose

PersonalMemoryGrant is an explicit, narrow, auditable mechanism that allows a user to
authorize a single shared-space run to use a summary of selected personal-space private
memories as reasoning-only context.

The default is: a shared-space run cannot read personal-space private
memory without an explicit grant. The grant authorizes no shared persistence
of personal Memory content. See [Current Limitations](#current-limitations)
for the destinations that can receive a summary.

```
No grant → no cross-space personal memory read.
```

---

## Data Model

### `personal_memory_grants`

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key |
| `granting_user_id` | UUID FK users | Server-assigned from authenticated user; not client-writable |
| `personal_space_id` | UUID FK spaces | Server-assigned from granting user's personal space |
| `target_space_id` | UUID FK spaces | The shared space where the target run executes |
| `target_run_id` | UUID FK runs | Required; run-scoped grants only |
| `target_agent_id` | UUID FK agents | Always NULL; there are no agent-level grants |
| `grant_scope` | TEXT | `run` only |
| `access_mode` | TEXT | `summary_only` only |
| `memory_filter_json` | JSON | Stored request filter or `{}`. The public filter accepts only `max_items` (integer 1–50). |
| `status` | TEXT | `active \| consuming \| used \| revoked \| expired \| failed` |
| `read_expires_at` | TIMESTAMP | Required; deadline for planning and Delivery reads |
| `egress_review_expires_at` | TIMESTAMP | Created as NULL. Checked if set when recording grant-specific consent. |
| `consume_started_at` | TIMESTAMP | Set when Delivery authorization claims the grant |
| `used_at` | TIMESTAMP | Set when grant transitions to `used` |
| `revoked_at` | TIMESTAMP | Set on explicit user revoke |
| `failed_at` | TIMESTAMP | No code path writes it |
| `failure_stage` | TEXT | No code path writes it |
| `created_at` | TIMESTAMP | Creation time |
| `updated_at` | TIMESTAMP | Last status change |

**Uniqueness:** at most one `active` or `consuming` grant per `(target_run_id, granting_user_id)`.

### `personal_memory_grant_events`

Audit events for creation, consumption and revocation contain `grant_id`,
`event_type`, `actor_user_id`, `run_id`, `proposal_id`, `source_space_id`,
`target_space_id`, `metadata_json` (no Memory content) and `created_at`.
Marking a lapsed grant `expired` does not add an event.

### `proposal_approvals`

First-class approval rows required before any egress-review proposal may be applied.
Stores `proposal_id`, `approval_type` (`egress_granting_user` or `action_grant`),
`approver_user_id`, `grant_id`, `action_grant_id`, `target_space_id`, `status`
(`approved \| revoked`), `revoked_at`, approval metadata. No raw memory content,
summaries, or memory IDs.

---

## Grant Lifecycle

```
active → consuming → used   (one Delivery authorization transaction)
active or consuming → revoked   (owner revocation)
active → expired   (read window closed and status refreshed)
```

The [grant repository](../server/src/modules/personalMemoryGrants/repository.ts)
marks lapsed active grants expired when the owner lists grants or creates
another for the same Run. [Planning and Delivery](#runtime-behavior) check
the read deadline independently of that cleanup. A `used` grant can serve
later attempts of its original Run within that window without another claim.
The schema allows `failed`, but no path sets it, `failed_at` or `failure_stage`.

---

## API Endpoints

All endpoints are under `/api/v1/personal-memory-grants`.

| Method | Path | Description |
|---|---|---|
| `POST` | `/preview` | Structural eligibility preview without creating a grant |
| `POST` | `/` | Create a grant for a specific run |
| `GET` | `/` | List grants for the authenticated user |
| `POST` | `/{grant_id}/revoke` | Revoke an active or consuming grant |
| `GET` | `/{grant_id}/audit` | Retrieve safe audit events for a grant |

**Server-assigned fields:** `granting_user_id` and `personal_space_id` are derived
server-side from the authenticated session. They are not client-writable
(the request schema rejects unknown fields).

The [public preview and create schemas](../packages/protocol/src/personalMemoryGrantOperations.ts)
accept only an optional integer `max_items` (1–50) inside `memory_filter`.
The [grant repository](../server/src/modules/personalMemoryGrants/repository.ts)
returns the requested limit or `null` in preview and stores the supplied
filter unchanged on creation. The acquisition query also understands
`memory_layers`, `memory_types` and `namespaces` in stored JSON, but the
public schemas reject these keys.

**Authorization checks at create:**
- Authenticated user must own the personal space.
- Authenticated user must be a member of `target_space_id`.
- `target_run_id` must be in `target_space_id`.
- `granting_user_id` must equal `run.instructed_by_user_id`.
- At most one `active` or `consuming` grant per `(target_run_id, granting_user_id)`
  (partial unique index); `read_expires_in_seconds` is clamped to 60–86400.

---

## Runtime Behavior

1. **Acquire during execution planning.** [Production acquisition](../server/src/modules/runtimeContext/productionAcquisition.ts)
   skips grants in preview. The [repository](../server/src/modules/runtimeContext/acquisitionRepository.ts)
   looks for a `summary_only` grant scoped to the Run, its Space and its
   instructing user, with no target Agent and `read_expires_at > now()`.
   It prefers `active` over `used`, newest first within each status. Without
   a match, planning continues without a grant item. No claim occurs here.
2. **Build the required item.** The query selects only Memory type and
   timestamps, ordered by update time then creation time, both descending.
   Acquisition defaults to 10 rows and caps the limit at 20, even when
   preview and storage show 50. The count, distinct types and latest date
   describe only the returned rows. An empty result yields a no-entries
   message. Both forms produce a required, private `reference_data` item
   classified as `highly_restricted`. Unless the destination is `local_runtime`
   and its sensitivity ceiling permits that level, the [window planner](../server/src/modules/runtimeContext/windowPlanner.ts)
   fails with `invalid_context_item`.
3. **Authorize Delivery.** The [live authorizer](../server/src/modules/runtimeContext/gateway.ts)
   locks the planned grant with `FOR UPDATE`, rechecks the Run, target Space,
   viewer, scope, mode, status and read window, then reloads the Run and
   recomputes the summary. It refuses Delivery (409) if the row is unusable,
   the grant ID differs or the text has changed. An active grant advances through
   `consuming` to `used` with both events in the same transaction before
   dispatch. A matching `used` grant passes without new consumption events.

[InvocationSnapshotService](../server/src/modules/runtimeContext/invocationSnapshotService.ts)
renders the summary into Delivery. The safe snapshot records a grant source
reference and item hash. Delivery metadata records block hashes. Neither
stores the summary text, individual Memory IDs or Memory bodies. The service
merges the grant ID, private visibility and granting user into Run taint
(`has_context_taint`, `context_taint_json`), without the summary text.
This path does not append it to `Run.prompt` or `AgentVersion.system_prompt`
or create a Memory row.

These limits describe those records only. Sealed replay storage takes a
separately supplied `rawReplayPayload` and requires positive retention and
encryption. It does not automatically capture the rendered Delivery.
The [policy guard](POLICY_AND_PRIVACY_BOUNDARIES.md#personal-memory-grant-egress-guard)
provides no guarantee that output omits echoed summary text.

---

## Egress Review Status

**Artifacts and Proposals saved by [RunMaterializationService](../server/src/modules/runs/materializationService.ts).**
This service stores taint in Artifact metadata and Proposal payloads.
[`outputVisibilityForTaint`](../server/src/modules/runs/contextTaint.ts)
takes the narrowest of requested, Run and input visibility when there are
no non-instructing owners. A grant alone therefore yields
`private` Artifacts and Proposals.
If other users contributed private or selected inputs, the rule returns
`selected_users`. These outputs inherit Run access grants and add the
non-instructing owners who are active Space members. A grant ID alone
does not require publication review.

For Run learning proposals, a restricted `memory_create` targets user scope
owned by the instructing user. Materialization rejects `memory_update` when
the derived visibility falls below `space_shared`.

**Other output paths.** The [Host repository](../server/src/modules/hosts/repository.ts)
directly inserts `remote_output` and `remote_diff` Artifacts as `space_shared`
with Run and Project references, without copying `context_taint` or applying
the visibility calculation above. [Run finalization](../server/src/modules/runs/orchestrationService.ts)
also handles reply text separately. The [group message projector](../server/src/modules/agentGroups/lifecycleProjector.ts)
can use the Run summary or output text in a Room reply.
[Content, Project and Room audience checks](../server/src/modules/access/contentAccessSql.ts)
still govern reads, including the conversation audience for Room messages.
These write paths alone establish neither delivery of a grant summary nor
disclosure to a reader.

**Applying a Run Proposal.** When the requested output is `space_shared`
and `non_instructing_owner_user_ids` is nonempty, materialization marks the
Proposal `egress_content_owner` and lists those users. [Proposal acceptance](../server/src/modules/proposals/applyService.ts)
checks for each owner's approval in addition to the apply policy.
The [Memory applier](../server/src/modules/memory/memoryApplyRepository.ts)
separately rejects truthy top-level `GRANT_DERIVED_MARKERS`, including
`grant_id` and `personal_memory_grant_ids`. This check does not search nested
`context_taint`.

**Widening access.** With non-instructing owners, [Content Access](../server/src/modules/contentAccess/service.ts)
blocks direct audience expansion, including adding readers or raising
summary access to full. Of the two [resource types](../server/src/modules/ontology/entities.ts),
only Artifacts support publication review. An explicit review request
for `space_shared` creates or reuses a matching pending `egress_review` Proposal.
The [applier](../server/src/modules/proposals/egressReviewApplier.ts)
locks the Artifact, checks that the required owners still match its taint
and verifies every owner's approval. It publishes the existing Artifact in
the same Project and replaces its access grants.

---

## Proposal Approval Rows

[Consent recording](../server/src/modules/proposals/applyService.ts) uses
`egress_granting_user` rows with `status = approved`. Admin or owner roles
cannot substitute for the required people. Payload flags cannot prove consent.

- **Content-owner approval** requires a listed non-instructing owner and
  `grant_id IS NULL`. Apply requires an unrevoked approval from each listed
  owner. The instructing user's grant does not put them on this list.
- **Grant-specific approval** carries a grant ID. Only the granting user can
  approve for the matching source Run and target Space. `validateGrantApproval`
  rejects `payload.raw_private_memory_included === true`, revoked, expired
  or failed status, and a passed `egress_review_expires_at` when set.
  Creation sets this deadline to NULL. Validation does not compare
  `read_expires_at` directly. The content-owner branch skips grant validation.

The [Proposal read model](../server/src/modules/proposals/repository.ts) can
show active grant-specific consent. The [Evolution read model](../server/src/modules/evolution/repository.ts)
also reads active approval status. The [approval operation](../server/src/modules/proposals/operations.ts)
rechecks consent authority on replay. Proposal acceptance has no general
requirement for a grant-specific row. The apply checks in
`assertRequiredContextOwnerApprovals` and the [publication applier](../server/src/modules/proposals/egressReviewApplier.ts)
count only rows with `grant_id IS NULL`. A grant-specific row cannot satisfy
either owner check or override the Memory applier's rejection of grant markers.

Neither approval authorizes raw private Memory egress or publishes content
by itself.

---

## UI Flow

**Run Detail.** The [Personal context panel](../apps/web/src/modules/runs/PersonalContextPanel.tsx)
says “Personal context can be used for reasoning only.” For an existing
shared-space Run with no grant in the user's results, the instructing user
can preview eligibility. An eligible preview enables “Allow personal context
for this run” (`summary_only`). Editing either input clears the preview.
If the results include a grant for the Run, the panel shows the latest one's
status, metadata and “View audit” instead of the form. Only its granting user
can revoke it while it is `active` or `consuming`. Grant controls show no raw
personal Memory text, generated summaries, Memory IDs or `personal_context_block`.
Output text has no such redaction guarantee.

**Proposal list and detail.** These conditions apply only to Proposals
already visible on the [list](../apps/web/src/modules/memory/ProposalsPage.tsx)
or [detail page](../apps/web/src/modules/memory/ProposalDetailPage.tsx).
[EgressReviewNotice](../apps/web/src/modules/memory/EgressReviewNotice.tsx)
shows “Personal context egress review” if `proposal_type === 'egress_review'`,
`requires_approval_type === 'egress_granting_user'` or `grant_id` is truthy.

Within that notice, “Approve egress review” appears only when the Proposal
is `pending`, `egress_approval_status !== 'approved'`, the page supplies
`onApprove`, and `currentUserId` either matches `required_approver_user_id`
or appears in `required_approver_user_ids`. The [read model](../server/src/modules/proposals/repository.ts)
falls back to `granting_user_id` for the single ID and maps the list from
`required_egress_approver_user_ids`. The button is disabled while `approving`.
Both pages supply the callback, pass `grant_id` when present and use the
success toast “Egress review approval recorded”. The
detail notice explains that approval alone creates no shared content.
The compact list notice shows that reminder only after approval.

- [Artifact publication review](../server/src/modules/contentAccess/service.ts)
  uses `egress_review` with `egress_content_owner` and an owner list. The type
  triggers the notice. Despite the “granting-user” wording, the read model
  reports approval only once every listed owner has an active approval with
  `grant_id IS NULL`. Until then, even an owner who already consented can
  still see the button if the conditions above hold. Applying the Proposal
  publishes the existing Artifact.
- For ordinary [Run Proposals](../server/src/modules/runs/materializationService.ts)
  requesting `space_shared` with non-instructing owners, the
  `egress_content_owner` flag and owner list alone trigger neither the notice
  nor its button. [Proposal acceptance](../server/src/modules/proposals/applyService.ts)
  still requires consent from every listed owner.

---

## Security Invariants

The [dedicated PostgreSQL tests](../server/test/personalMemoryGrantsDb.test.ts)
cover expiry on listing and regrant, same-Run lookup of a `used` grant
before and after read expiry, duplicate active creation (409), and revocation
racing a simulated transition to `used`. These cases exercise the API and
repository without demonstrating end-to-end CLI Delivery.
[Policy tests](../server/test/policyDecisionCore.test.ts) cover the cross-Space
read guard and [Memory apply tests](../server/test/memoryApplyIntegration.test.ts)
cover rejection of grant-derived proposals.

- [Grant operations](../server/test/personalMemoryGrantOperationsDb.test.ts)
  cover preview authority on replay, idempotent creation and revocation,
  and rollback of the grant and event on audit failure.
- [Consent operations](../server/test/proposalConsentOperationsDb.test.ts)
  cover consent without acceptance, refusal of expired pending Proposals,
  grant revalidation on replay and rollback on audit or receipt failure.
- [Consent transactions](../server/test/proposalConsentTransactionDb.test.ts)
  cover approver authority, locking the grant until consent commits,
  refusing replay after revocation and rejecting autocommit clients.

1. **No grant, no cross-space private memory.** A shared-space run without a valid grant cannot read personal-space private memory.
2. **User grants only their own memory.** `granting_user_id` is server-assigned from the authenticated user; a user cannot grant another user's memory.
3. **Publication does not replace grants.** A published copy does not authorize a shared-space run to read the source personal memory.
4. **Highly restricted memories excluded.** `sensitivity_level = highly_restricted` memories are never readable through a grant.
5. **Grant is run-scoped.** A grant for Run A cannot be reused by Run B.
6. **Single claim.** `expired`, `revoked`, and `used` grants cannot be reused by another Run; a `used` grant reaches only its own Run's attempts inside the read window.
7. **No raw personal Memory egress.** The grant authorizes aggregate reasoning context only. It grants no publication rights.
8. **Space admin cannot substitute for granting user.** Only `granting_user_id` may record a grant-derived `egress_granting_user` approval, and only a required taint owner may record a context-taint one.
9. **Payload flags are not proof of approval.** Approval metadata in proposal payloads is never treated as a valid approval gate.
10. **Target Space validation.** [Hard invariant 7](POLICY_AND_PRIVACY_BOUNDARIES.md#hard-invariants) rejects non-string or blank target IDs when supplied and non-null. It does not establish Space existence or access.

---

## Current Limitations

- **No matching destination in current Agent dispatch.** This follows from
  static inspection of the [adapter specs](../server/src/modules/runtimeAdapters/specs.ts)
  and [Run dispatcher](../server/src/modules/runs/orchestrationService.ts).
  The implemented built-ins (`claude_code`, `codex_cli`, `opencode`) and
  [dynamically registered ACP Agents](../server/src/modules/acpAgents/service.ts)
  use Host CLI dispatch. Native and custom executors return
  `runtime_adapter_not_implemented`. The [execution control snapshot](../server/src/modules/policy/executionControlSnapshots.ts)
  assigns `model_provider` to a provider-bound CLI and `local_cli` to an
  unbound CLI, including login-only dynamic ACP Agents. Neither destination
  meets the grant's `local_runtime` requirement, even on the built-in Host.
  If execution planning loads a matching grant, the required item fails
  window planning with `invalid_context_item` before Delivery, even for
  zero matching memories. Preview and plans without a matching grant omit
  this item.
- **Run-scoped only.** There are no agent-level or space-level grants.
- **Single claim.** There are no long-lived grants.
- **`summary_only` only.** There is no `retrieval_context` access mode.
- **Server-derived granting fields.** `granting_user_id` and `personal_space_id` are not client-writable.
- **Agent-scope memory excluded.** Grant summaries read only the user's own `private` memory with `sensitivity_level` `normal` or `sensitive`, never `scope_type = agent`.
- **Egress review creates no new content.** Approved egress review publishes the existing resource; it does not create a shared artifact or memory.
- **No semantic leakage detection.** Materialization does not detect paraphrased or inferred personal-memory meaning.
- **No public publishing or federation.** `visibility=public` and cross-instance federation are not supported.
- **No multi-user grants.** Only one granting user per grant.
- **No admin grant-stats endpoint.**

---

## See Also

- `docs/SPACE_MODEL.md` — space types and private memory definition
- `docs/CONTENT_PUBLICATIONS.md` — independent targeted snapshot transfer
- `docs/POLICY_AND_PRIVACY_BOUNDARIES.md` — policy enforcement inventory
- `server/src/modules/personalMemoryGrants/` — API implementation
- `server/src/modules/proposals/` — approval/apply gate
- `server/src/modules/runtimeContext/` — grant-aware context assembly and Delivery claim
