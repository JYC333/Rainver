# Proposals

Proposals are the product review and application boundary for durable mutations.

## Product API

- `/api/v1/proposals` is the only product API for proposal review and application.
- In the current server stack, external proposal review routes are
  owned by the server. List/get are served by the server DB read model.
  Accept/reject/egress approval run in the server proposal apply service and share
  the server transaction boundary with the applier registry. Proposal creation
  entrypoints remain in their source product modules.
- Source decision review proposals that copy a Source Item's title and excerpt
  recheck current full access to the item and its connection. Proposal lists,
  details, and pending review summaries withhold copied content when access
  no longer permits it.
- `GET /api/v1/proposals` defaults to pending proposals.
- `status=all` is explicit and returns proposals across statuses.
- Product-recognized proposal types are the keys of the proposal risk table
  (`SUPPORTED_PROPOSAL_TYPES`, `server/src/modules/policy/gateway.ts`):
  `memory_create`, `memory_update`, `memory_archive`, `follow_up_task`,
  `plan_review`, `plan_checkpoint`, `code_patch`, `egress_review`,
  `agent_config_update`, `prompt_update`, `knowledge_create`,
  `knowledge_update`, `knowledge_archive`, `claim_create`, `claim_update`,
  `claim_archive`, `object_relation_create`, `object_relation_delete`,
  `object_profile_create`, `object_profile_update`,
  `object_profile_deprecate`, `object_profile_archive`,
  `claim_candidate_packet`, `imported_history_memory_packet`,
  `memory_maintenance_packet`, `retrieval_diagnostics_packet`,
  `retrieval_maintenance_packet`, `relation_discovery_packet`,
  `skill_import_approve`, `runtime_skill_binding_update`,
  `custom_source_policy_delta`, `custom_source_credentialed_source`,
  `custom_source_repair_activation`, `source_recipe_activation`,
  `evolution_bundle_rollback`, `project_information_monitoring_details`, and
  `project_information_monitoring_activation`. A registered type missing from
  that table is assessed at `high` risk.
- Registered server apply types include `memory_create`, `memory_update`,
  `memory_archive`, `code_patch`, Knowledge proposal types,
  Claim Candidate Packet, relation discovery, retrieval and imported-history
  review packet types, Memory maintenance packets, Skill review/binding types,
  task, plan, workflow, Project Folder, Project definition and monitoring,
  research, evolvable-asset promotion and Evolution bundle rollback types
  contributed through the server `ProposalApplierRegistry`
  (`createDefaultProposalApplierRegistry`), plus the Custom Source, Source
  recipe/channel/backfill and Project source proposal types registered by the
  Sources and Projects modules. Unregistered proposal types fail closed on
  accept. Do not apply a type that has no server applier. `egress_review` is
  registered by `egressReviewApplier.ts`.
- Accept returns the general `ProposalAcceptOut` response shape.
- Agent-created proposals remain pending by default. A grantable System Action
  may be applied immediately only when a matching human-created
  `ActionApprovalGrant` is atomically consumed; the proposal and an
  `action_grant` approval row are still durable. Never-grantable actions always
  require fresh explicit review.
- `POST /api/v1/proposals/:proposalId/rollback` restores Project Folder files to their
  pre-apply state from a `code_patch_snapshots` record captured at accept time.
  Rollback is only available while the snapshot is within its retention window,
  has not already been used, and every applied file still holds what the patch
  wrote (409 otherwise). It sets the proposal's status to `rolled_back` and writes a
  `proposal.code_patch.rolled_back` activity at the proposal's own visibility.
  If a file write or the commit fails, the restored files get the applied content
  back, so the proposal stays `accepted` and the rollback can be retried.
- Accept, reject, rollback and egress approval share one reach rule,
  `authorizeProposalDecision`: same Space, the state the decision acts on,
  content-readable, and — for a Run's proposal — inside a Room the caller can
  read. Each decision then adds its own authority.

Source-decision proposal selection uses the shared predicates in
`retrieval/sourceDecisionProposalSql.ts`. Readers that display the selected
content still apply the source and report release checks in
`retrieval/proposalReportRelease.ts`.

The shared Proposal row projection in `proposals/rowProjection.ts` formats
cards and provenance for the modules that create them. Viewer-facing reads use
`PgProposalRepository` to apply content and Room visibility before projecting a
row, then recheck current release of the projected fields.

The Proposal composition supplies Source rule, Source Goal and Project Monitoring
commands to the Project resource request applier. The applier runs the command for
the original requester inside the approval transaction after checking the
resource, the approval and its recorded revision.

## Application Rules

- The server apply service must run the `proposal.apply` policy gate before
  dispatching any registered applier.
- `proposal.apply` honors `proposals.required_approver_role` before the generic
  risk/role matrix. For example, an owner-required medium-risk proposal cannot
  be accepted by an admin or reviewer even though medium risk would otherwise
  permit reviewer approval.
- `memory_create`, `memory_update`, and `memory_archive` mutate durable memory
  only when accepted.
- Knowledge proposal records are reviewable through the proposal API, and
  Knowledge apply is registered in the server applier registry for
  `knowledge_create`, `knowledge_update`, `knowledge_archive`,
  `claim_create`, `claim_update`, `claim_archive`,
  `object_relation_create`, and `object_relation_delete`.
- Knowledge read and proposal creation endpoints are viewer-aware. Private
  Knowledge requires its owner and selected-user Knowledge requires an active grant; unauthorized same-space
  users receive 404 for item reads and cannot create update/archive/relation
  proposals involving hidden endpoints.
- Knowledge proposal apply must repeat domain-specific authorization after
  `proposal.apply` allows acceptance when that applier is registered. Malformed
  or internally seeded proposals must not mutate another user's private or
  selected-user Knowledge or relations that include inaccessible endpoints.
- Claim proposal apply enforces claim lifecycle rules: no `superseded` or
  `archived` claim creation, terminal archived claims, restricted
  `active/disputed/superseded/rejected` transitions, disputed-resolution
  compatibility, and successor evidence for superseded claims.
- Memory maintenance packet apply records creator-owned review of owner-private
  Memory maintenance work. A space admin cannot accept another user's private
  packet through the current applier. It acknowledges review and may create
  child pending `memory_archive` proposals for duplicate findings and child
  pending `memory_update` proposals for source-policy-drift and contradiction
  findings; stale and thin findings are hints and create nothing. It
  does not write canonical Memory directly; child proposals require their
  own review/apply step.
- Retrieval maintenance and diagnostics packet apply records creator-owned
  review of owner-private retrieval work. A space admin cannot accept another
  user's private packet through the current appliers. Retrieval maintenance
  packets may create child pending `object_relation_create` proposals for
  supported relation suggestions. Diagnostics packets only acknowledge review and do not
  write canonical Knowledge or Memory.
- Claim Candidate Packet apply records creator-owned review of owner-private
  candidate claim work, or shared `space_ops` review when Context Ops review mode
  allows it. Accepting a `claim_candidate_packet` creates child pending
  `claim_create` or `object_relation_create`
  proposals from valid candidates only; it does not directly write canonical
  Claims, Object Relations, Knowledge, or Memory. Invalid child
  candidate payloads are skipped and recorded on the accepted packet payload as
  `skipped_child_proposal_count` plus bounded skip records, instead of being
  silently dropped.
- Retrieval Brief gap analysis is not a separate proposal route. Brief
  `uncited_claims`, contradictions, missing topics, stale refs, and thin refs
  remain artifact metadata until a user/operator explicitly creates a
  `claim_candidate_packet`, retrieval maintenance packet, diagnostics packet, or
  Memory maintenance packet from selected artifacts/reports.
- `follow_up_task` has a registered applier (`tasks/proposalApplier.ts`).
  After a Run a person asked for finalizes successfully, the proposal is
  applied for them rather than queued (ADR 0017 §2,
  `tasks/followUpTaskReconciler.ts`); every other case waits for a person.
  Whichever route reaches it, the write takes the Project lock and
  re-checks Project writer authority — the space role that authorises an
  accept says nothing about whether that person may write into the Project.
  A card whose Project has since been archived
  can only be rejected, and a follow-up naming a Project other than the Run's
  own is never applied automatically — it waits for a person, being the same
  input `task.create` refuses outright.
- There is no generic `policy_change` proposal type. Nothing enforced the
  `policies` rows it wrote, so it has no applier and no producer offers it;
  a stored `policy_change` proposal fails closed on accept like any
  unregistered type. The policy that does govern runs is the Runtime Context
  Policy, versioned through its own `runtime_context_policy.change` path
  (`modules/policy.md`). `agent_config_update` and other unregistered
  non-memory target mutations fail closed. Do not apply a type that has no
  server applier.
- Custom Source proposal apply validates the handler version/proposal binding,
  rejects stale active-pointer or envelope changes, and then activates the
  named handler version while superseding the previous active version.
- `code_patch` proposals are accepted via the server applier; pre-apply file
  snapshots are captured automatically and pruned by retention policy (default
  7 days / 20 max per Project Folder, configurable per-Project-Folder and per-space).
- Evolution bundles are a review grouping with exclusive ownership of their
  pending members. Their member decisions run through `ProposalApplyService`
  in the same database transaction as the member state transition; ordinary
  proposal accept/reject routes cannot bypass an active bundle. Bundle rollback is
  represented by an `evolution_bundle_rollback` proposal, so it receives the
  normal `proposal.apply` policy/audit gate, and its successful reverse-order
  restoration writes an activity record. Bundle rejection emits the same
  `proposal_rejected` signal as ordinary rejection, but only from a post-commit
  callback. Transactional apply results retain external compensation handles
  (for example, code-patch file rollback) until the owning transaction has
  committed. Rollback preflight exposes blockers and refuses to create a
  rollback proposal for unsupported members; promotion and rollback serialize
  on a sorted asset-level transaction advisory lock. It is fail-closed when a
  member type has no supported snapshot adapter. Snapshot capture acquires the
  asset lock before reading the asset version/reference set, not only when the
  promotion applier starts. The PostgreSQL workflow suite includes barrier-
  controlled same-asset Bundle/Bundle and Bundle/ordinary-promotion cases; it
  must run against the shared Testcontainers database when that runtime is
  available.
- Post-create execution config changes for Agents are owner-only and go
  through `POST /api/v1/agents/{agent_id}/config`, which appends a new
  immutable `AgentVersion`. No route creates `agent_config_update` proposals,
  and there is no direct `POST /agents/{agent_id}/versions`.
- Rejected, accepted, expired, or superseded proposals cannot be applied again.
- An accept may name the revision the decider was shown (`expected_revision`, a digest of payload and summary,
  `server/src/modules/proposals/proposalRevision.ts`); it is compared under the row lock and refused (409
  `proposal_revision_changed`) once the Proposal changed. Appliers see `revisionConfirmed`; a card whose
  choice is made on it (Gmail application updates, ADR 0034 §3) refuses an accept without one; such a Proposal carries
  `chosen_on_card` (`proposals/cardChoice.ts`), and entries that cannot show the choice (the list, Today) link to its
  detail instead of offering Accept. What is chosen depends on the type (`apps/web/src/modules/memory/cardChoice.ts`):
  a Gmail monitor card's mailbox (`GmailMonitorMailboxChoice`), otherwise an application-update card's Agent and model. The detail offers the choice only to the DTO's `owner_user_id`, which is the row's
  canonical owner (`proposals.owner_user_id`; a payload `owner_user_id` is only the fallback for rows without one), so
  strict Gmail payloads, which carry no owner field, still name theirs.
- Expiry is derived (`pending` past `expires_at`), not a stored status, and the
  canonical apply service refuses to decide it on every entry. An operation-linked
  Proposal's first accept commits its request `expired` and returns the
  `operation_failure` receipt; an unlinked one has no request to commit, so HTTP
  accept and reject (`/api/v1/proposals/:id/accept|reject`, `proposal.accept|reject`)
  return 409 `operation_approval_expired` and write nothing. Code-patch and Bundle
  decisions, and action-grant auto-accept, refuse it too, and so does consent:
  `proposal.egress.approve` (`/api/v1/proposals/:id/approvals/egress-granting-user`)
  answers a reader 409 `operation_approval_expired` on first use and keyed replay
  and writes no approval. The Web hides its buttons and the Room's
  `proposal.decide` neither lists nor decides it.
- Cross-space or unauthorized access must not reveal proposal details.

## Audit Rules

- Proposal creation, acceptance, and rejection must be durable.
- User-created memory proposals use the `proposal.create` policy gate.
- Agent execution config is not a proposal. The owner routes append an
  immutable `AgentVersion` directly and do not call `agent.config_update`.
- Agent-generated Knowledge proposals use the same review boundary:
  Activity, Run, or Artifact source -> `knowledge_*` proposal -> human
  acceptance -> active Knowledge record. They must not auto-activate and must
  not auto-enter Memory or an accepted Runtime Context Delivery.
- Knowledge proposal apply is implemented through the server
  `ProposalApplierRegistry`. Source monitoring has an explicit code boundary
  for Knowledge. A full evaluator for external or untrusted
  Activity/Artifact-derived Knowledge is not implemented.
- Accepted proposals keep enough result detail for callers to identify the applied product effect.
- Automatic grant acceptance records `approval_source=action_grant:<id>` and
  increments the bounded grant use count in the same transaction as apply.
- Proposal application must be idempotence-safe at the API boundary: repeated accept attempts must not repeat the mutation.
- A person-initiated request may name its identity in `pending_operation_key`.
  It is unique among pending proposals of one type in a Space
  (`uq_proposals_pending_operation`), so asking again while that proposal is
  pending returns it, and a decided proposal frees the key for a new request.
  Skill package Review/Convert use it (`modules/skills.md`). Human Memory archive
  requests reuse a pending proposal for the same requester and target in the
  same Space. Legacy pending proposals from the same API path can be reused
  when their requester and target match and they lack a key.
- `operation_request_linked` is the durable origin marker of a Proposal created
  by an approval-mapped operation request (set when that request is recorded).
  It outlives the request's retention, so a replayed `proposal.accept` receipt
  stays fail-closed (410) after the request is pruned, and a new accept or
  reject of the Proposal is refused (404) by the decision hook, never reaching
  the applier; a result type such as
  `plugin_proposal` is not origin evidence (see `OFFICIAL_OPTIONAL_MODULES.md`
  Project binding).
