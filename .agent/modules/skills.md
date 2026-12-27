# Skill Library

## Purpose and ownership

`server/src/modules/skills/` owns safe external Skill import, immutable
package bytes, builtin source seeding, provenance, risk scanning, local overlays, review and scoped
bindings. There are no capability definitions, packs, conversion APIs or product
`/capabilities` page. `/skills` is the library. Diagnostic YAML under
`catalog/capabilities/` remains read-only and is not executable.

## Paths and invariants

- `skillImporter.ts`, `skillSourceFetch.ts`, `skillArchive.ts`,
  `skillPackagePaths.ts`, `skillHostImport.ts`: bounded GitHub, upload/ZIP and
  owned-Host CLI imports. Preview/import hashes must match;
  scripts, dependencies, tools, hooks and MCP declarations grant no execution.
- `NormalizedSkill`: parser and risk-scan result, never a replacement content authority.
- `builtinSkillCatalog.ts` defines the code-owned immutable releases.
  `builtinPackages.ts` syncs them per Space at
  startup and new-Space bootstrap. Uses the existing `source_type = 'builtin'`
  kind, pure package builder and snapshot writer. No import/review path and no
  bindings are seeded. The shipped catalog holds `phd-opportunity-discovery`
  (`builtin/`), a Role system Skill admitted for `phd_application.assistant`
  through `agent_roles`; the test sample is a fixture. Release upgrades retain
  old bytes and binding pins. `roleSystemSkillPackage` and
  `builtinSkillPackageId` serve `runtimeContext/roleSystemResources.ts`, which
  delivers it without a binding (see the Skill system guide, "Role system Skills").
  `roleInternalSkillKeys` / `isRoleInternalSkillPackage` mark every retained
  release of such a key Role-internal: never enabled by a binding, selected or
  delivered as a selection.
- `skillPackageContent.ts`: integrity-checked original files, deliverable only
  after review. New bytes require a new immutable package.
- `skillBindings.ts`: Space, user, Project and Agent bindings to immutable package
  versions; narrower disabled bindings suppress broader enabled bindings. A
  Role-internal package refuses enabling (proposal and apply) and its existing
  bindings are never effective.
- `selectedSkills.ts`: the single library resolver, including canonical explicit
  message selections. `runtimeSkillProvider.ts` is a thin Run-scope adapter.
- `proposalApplier.ts`: review (`skill_import_approve`) and library bindings
  (`runtime_skill_binding_update`, operation `skill_package_binding_update`).
  Review can include its first enabled non-Project binding in one approval.
  Apply re-checks scope authority and takes the shared package lock.
- `routes.ts`: `/skill-sources/*`, `/skill-packages/*` and existing
  `/skills/*` selection/index/overlay namespace. Local overlays
  cannot approve content, mutate original bytes or grant credentials.
- Runtime Context acquisition and both Gateway authorization passes resolve the
  same reviewed original packages. Accepted Delivery carries source/planned-item
  references, exact package hash and original bytes; Hosts materialize files.

`workSkill.ts` is separately the required code contract delivered by the work
surface. It is not an optional imported or builtin library package. Research
stage tags belong to `projectResearch/researchStages.ts`; pipeline routing does
not use Skill registrations or research capability requirements.

See [Skills, Tools, And Workflows](../architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md),
[Runtime Context](runtime-context.md), [BOUNDARIES](../BOUNDARIES.md) and
[ADR 0009](../decisions/0009-capability-workflow-open-skill-system.md).

## System resource libraries

**Agents → Skills** and **Agents → Data Packs** are peer navigation entries.
`GET /api/v1/system-resources` reads system resource choices and details for
the active Space. The authority is Space membership plus the resource scope.
Role-specific resources require a readable active Agent of the matching Role;
plugin companions also require current enablement, Project binding and an
eligible Room. The Skill library list, index, package details, files, bindings, overlays
and proposal entry points use the same visibility rule for Role-internal releases.
The Skills page lists packages from `GET /api/v1/skill-packages` and filters
loaded rows by package name.
Agent references follow the linked Agent detail's read boundary.
`GET /api/v1/system-resources/options` returns only names and keys for the blank
form or an admitted public catalog Role. Plugin Role creation retains its Project setup path.

In an active Space, the Data Packs page shows release details for a selected,
available pack. It defaults to the current release when no version is specified
and renders Markdown only when the selected release is available. The Skills
package panel shows its release section only for a builtin package with a
matching system resource. Both sections show the current release, a release
history selector, Rainver as maintainer, and visible Agents whose current
version actually references that resource.

System resource publication stays in source. Skills reuse the builtin package
seeder and immutable package IDs. Data Packs use stable pack IDs and immutable
publication rows keyed by the globally unique catalog pair of pack ID and
release version (B31). The current pointer is maintained by code. For a release,
add the new bytes with a new version and SHA-256, retain the previous release,
and update the current pointer. The shared Space library is read-only for
system publication. Existing explicit Skill selections remain pinned.

## Verification

Real PostgreSQL fixtures cover approval/binding, original-byte integrity,
Delivery and authorization races (`skillsApprovalDb.test.ts`,
`runtimeContextDeliveryDb.test.ts`). The declaration test proves imported tools,
hooks and MCP actions are unknown to the System Action gateway. The migration
fixture upgrades an old converted package without changing its bytes. Research
pipeline tests protect unchanged stage tags and routing without registrations.
Builtin fixtures in `skillsApprovalDb.test.ts` cover concurrent/idempotent sync,
new versions, immutable prior rows, Space isolation and no automatic bindings;
`runtimeContextDeliveryDb.test.ts` proves acceptance through the existing
binding proposal service reaches a Run's authorized Delivery without import
review, including after a shipped version upgrade. Web library tests cover
English/Chinese source labels, absent import/review controls and binding requests,
and a Role-internal package's panel without scope controls. A Role-internal
fixture there covers refused enabling (filed and earlier-filed), ignored existing
bindings, selector, admission and stored-selection delivery for the current
and a retained release, beside an ordinary builtin and an imported package.

## Reuse / Dependency Check

- Existing mechanism: pure package builder, risk scanner, atomic snapshot writer,
  content integrity reader, proposal bindings and Runtime Context Delivery.
- Installed dependencies: existing `pg`, parser and Node crypto; no additions.
- External option: not applicable; seeding/trust/Space authority is domain logic.
- Approach: extend the existing Skill library and startup/Space seed hooks.
- Reason: preserve immutable original bytes and the existing Space foreign keys
  without a second delivery path or schema change.

## P5-4 review closure

Canonical apply pre-admits the whole pending package review set and every linked
request before taking the package lock. It supersedes all obsolete siblings in
the same transaction, including requests; SKIP LOCKED is no longer used. Shared
creation admission preserves the existing per-person pending-operation unique
constraint and rechecks package reviewability. Exclusive decision admission
conflicts without waiting when another writer holds that set; callers may reread,
but the server never retries a write automatically. A linked sibling also makes
the root's mandatory audit transactional, with the existing failure recovery.
Import bytes, scope authority and human review gates are unchanged. This writer
evidence alone enables no production approval mapping.

## Core commands and source requests

The six existing write URLs are formal operation adapters. Protocol contracts
live in `skillOperations.ts`; `operations.ts` owns binding/review proposal and
overlay commands, and `sourceRequests.ts` owns scan/preview/import admission and
result release. Every write needs an explicit idempotency key. The browser API
unwraps receipts, rereads Proposals through their ordinary reader, and polls
source requests without resubmitting commands. New review creation returns 201;
an identical already-pending review returns 200, including on keyed replay.
Proposal creation does not require approval of creating a Proposal.

`PgSkillsRepository` accepts the transaction query port and joins it through
`withQueryableTransaction`. Same-person review creation serializes before its
pending lookup; the existing whole-package review transition gate still precedes
domain locks. `scopeAuthority.ts` uses the canonical release closure (now also
accepting Agent references) for Project/person/Space/Folder/content/grants and
rediscovery before the existing scope owner check. Binding apply checks the
original proposer's authority for every scope, never the approver's identity.
Review-with-binding takes that scope closure before the package lock.

Scan, preview and import return 202 and one `skill_source_request` Job. Host and
GitHub IO run outside transactions, under the existing one-attempt start/effect
fence. Upload parsing uses the same Job path. Import reacquires the bytes and
checks the preview hash. Final source/package/files and Job receipt commit in
one transaction after current person/Host authorization and claim checks.
A started Job with an unknown outcome is never repeated. The authorized
`GET /skill-sources/requests/:jobId` reader releases results; generic Job
payload/result/error and event detail are withheld for this Job type. The source
reader preserves the fixed `skill_package_changed` refusal without exposing
arbitrary Host/provider errors. No import bytes grant execution or credentials.

Evidence: `skillsRoutes`, `skillsOverlay`, `skillsApprovalDb`, the protocol
`skillsFramework` and web `skill-operation-api` tests. The Project-writer race
fails when the new scope lock is temporarily removed; the restored path passes.
No production approval mapping is enabled by these adapters.

### Builtin catalog and scope authority

`builtinSkillCatalog.ts` owns the builtin descriptors and Role-only
predicates. `builtinPackages.ts` seeds the catalog through the existing package
snapshot writer. Binding and overlay writes share `scopeAuthority.ts`; the
binding lock and the repository's overlay checks use the same scope decision.
