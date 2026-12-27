/**
 * The entity registry and its interface declarations.
 *
 * ADR 0012 decision 6. One entity registry. Do not record participation in
 * separate lists at different granularity: a content-resource table, a
 * retrieval enum, and a hardcoded graph assumption cannot cross-validate,
 * and a new domain has to be added to each by hand.
 *
 * The subject here is an **Entity**, not only an ontology object. `run`,
 * `proposal`, `artifact`, `task`, and `memory_entry` are entities too. A
 * domain does not have to be a `space_objects` row.
 *
 * **Declaration granularity is chosen by the interface, not fixed globally.**
 * `ContentAccessible` is declared once on `space_object` and inherited by every
 * subtype, because the read gate reads root-table columns. Do not split it
 * per object type.
 * `Retrievable` is declared per object type, because retrieval policy and
 * adapters genuinely differ per subtype. Inheritance walks `rootEntity`.
 */

import { BROWSER_PAGE_READ } from "@rainver/protocol";

/**
 * Owner-only rows (see `ownerOnlyPredicate`). Literal identifiers only: the
 * registry composes them into SQL. A Gmail monitor draft, its match reminder
 * and the Run that drafted it name what one person waits for in their own
 * mailbox, so no Space-shared visibility, grant or oversight role may read them.
 */
export const OWNER_ONLY_PROPOSAL_TYPES: readonly string[] = Object.freeze(["gmail_monitor_create", "gmail_digest_create", "gmail_setup", "gmail_read_delegation", "project_member_mailbox_approval", "project_resource_grant_revoke", "schedule_request", "information_follow", "file_share", "project_resource_grant", "project_resource_request"]);
export const OWNER_ONLY_ALERT_KINDS: readonly string[] = Object.freeze(["gmail_monitor_matches", "gmail_monitoring_health", "phd_opportunity_update", "phd_application_reminder", "project_daily_digest"]);
/** Agent tools whose pin makes a Run owner-only: they hand the owner's mail to the model (ADR 0032). */
/**
 * Pinned tools that make a **private** Run owner-only (no oversight reads it): a Run of the mailbox owner's
 * private conversation that may read their mail. A Room or mainline Run that may read keeps its
 * conversation's audience (ADR 0033 §6): its reply is for that audience.
 */
export const OWNER_ONLY_RUN_TOOLS: readonly string[] = Object.freeze(["source.gmail.mail.read", "source.gmail.digest.read",
  // A member's private Run reading mail delegated to them (ADR 0035 §4) is theirs alone, like the owner's own.
  "source.gmail.delegated.read"]);

/**
 * Kinds of Run that no ordinary read shows, not even to their owner (see `withheldPredicate`): what they were sent and
 * answered is given only by the reads of the domain that started them.
 */
export const WITHHELD_RUN_KINDS: readonly string[] = Object.freeze(["reader_question"]);

/**
 * Where a resource's *additional* Project scopes live.
 *
 * `projectColumn` is governance ownership and single-valued; this names a table
 * that widens the scope half of the read predicate with further Projects. It is
 * a declaration rather than a notes-only clause. Do not let each domain write
 * its own access predicate (B12G). The read gate works at `space_objects`
 * granularity, so one declaration serves every ontology subtype.
 *
 * Only identifiers are named here. The registry composes the SQL, so no caller
 * ever passes a fragment.
 */
export interface ContentProjectShareDeclaration {
  tableName: string;
  /** Column holding the shared resource's id. */
  resourceColumn: string;
  /** Column holding the Project the resource is additionally readable in. */
  projectColumn: string;
  /** Column set when a share is withdrawn; a set value excludes the row. */
  revokedColumn: string;
}

export interface ContentAccessibleDeclaration {
  /**
   * The identifier used by the content-access layer, when it differs from the
   * entity type. `content_access_grants.resource_type` stores this string, so
   * it is a separate identifier with data behind it, not a synonym.
   */
  resourceType?: string;
  tableName: string;
  ownerColumn: string;
  projectColumn?: string;
  /** Independent Project ACL; intersects with ownership scope when both exist. */
  accessProjectColumn?: string;
  projectFolderColumn?: string;
  /** JSON column whose `context_taint` member constrains publication. */
  contextTaintColumn?: string;
  /**
   * Additional Project scopes. Absent for every resource that has no sharing
   * story — and absent means the term is *not emitted*, not emitted as false.
   * Do not emit `false`. The predicate for an undeclared resource would gain
   * a term it does not have.
   */
  projectShare?: ContentProjectShareDeclaration;
  /** Predicate that excludes rows the gate should treat as gone. */
  activePredicate?: (alias: string) => string;
  /**
   * Rows matching this predicate are readable by their owner alone: no
   * Space-shared visibility, grant or Space oversight widens them. For rows
   * that say what one person is waiting for in their own private mail
   * (Gmail monitor drafts and match reminders), where an oversight read is
   * itself the leak.
   */
  ownerOnlyPredicate?: (alias: string) => string;
  /**
   * Rows matching this predicate are readable through no content gate, by nobody: neither their owner nor
   * oversight finds them in a list, a detail, a trace, a search or a policy. The domain that writes such a row has
   * reads of its own for its owner.
   */
  withheldPredicate?: (alias: string) => string;
  /** Whether this entity may be published into another Space. */
  publishable: boolean;
  /** Reading and changing the policy also asks the owner's `ContentPolicyGuard` (`access/contentPolicyGuards.ts`). */
  guarded?: true;
}

interface EntityDefinition {
  entityType: string;
  /** Inherit interface declarations from this entity when absent here. */
  rootEntity?: string;
  contentAccessible?: ContentAccessibleDeclaration;
  /** Declared per object type: retrieval policy differs by subtype. */
  retrievable?: boolean;
  graphable?: boolean;
  /** May be referenced by `claim_sources` as evidence. */
  evidenceable?: boolean;
  /**
   * May enter Runtime Context. Carries the token stored in
   * runtime-context source-reference types, which are separate identifiers with
   * rows behind it — `activity` is stored as `activity_record`, `memory_entry`
   * as `memory`.
   */
  contextIncludable?: { itemType: string };
  /** May generate a spaced-repetition card; carries the stored `cards.source_type`. */
  cardSourceable?: { sourceType: string };
  /**
   * May be named as where a durable statement came from, in
   * `provenance_links.source_type`. Carries the stored token, which differs
   * from the entity type for `memory_entry` (stored `memory`) the same way the
   * context and card tokens do.
   */
  provenanceSourceable?: { sourceType: string };
  /**
   * Where this object type keeps its domain status, for polymorphic readers.
   * Declared rather than hardcoded. Do not forget a new domain in the
   * shared status helper. Inquiry Threads would vanish from the generic
   * graph projection.
   */
  domainStatus?: { table: string; column: string };
  /** Canonical writes go through the proposal flow. */
  governed?: boolean;
  /**
   * The object belongs to a Project and must carry `primary_project_id`.
   * B12H: the content-access scope predicate treats a null Project as "no
   * Project restriction", so omitting it widens access rather than narrowing.
   */
  requiresProjectScope?: boolean;
  owner: string;
}

const registry = new Map<string, EntityDefinition>();

function registerEntity(definition: EntityDefinition): void {
  const existing = registry.get(definition.entityType);
  if (existing && existing.owner !== definition.owner) {
    throw new Error(`Entity ${definition.entityType} already registered by ${existing.owner}`);
  }
  registry.set(definition.entityType, definition);
}

export function entityDefinition(entityType: string): EntityDefinition | null {
  return registry.get(entityType) ?? null;
}

export function registeredEntities(): readonly EntityDefinition[] {
  return [...registry.values()];
}

/**
 * The `content_access_grants.resource_type` key an entity is gated under.
 *
 * Not the entity type: a `space_objects` subtype inherits the root's
 * declaration, so an Experiment is gated as `space_object`. Do not guess
 * the entity type. That is "Unknown content resource type".
 */
export function resolveContentResourceType(entityType: string): string | null {
  let current = registry.get(entityType);
  const seen = new Set<string>();
  while (current) {
    if (current.contentAccessible) {
      return current.contentAccessible.resourceType ?? current.entityType;
    }
    if (!current.rootEntity || seen.has(current.rootEntity)) return null;
    seen.add(current.rootEntity);
    current = registry.get(current.rootEntity);
  }
  return null;
}

/** Resolves a declaration through `rootEntity`, so subtypes inherit. */
export function resolveContentAccessible(entityType: string): ContentAccessibleDeclaration | null {
  let current = registry.get(entityType);
  const seen = new Set<string>();
  while (current) {
    if (current.contentAccessible) return current.contentAccessible;
    if (!current.rootEntity || seen.has(current.rootEntity)) return null;
    seen.add(current.rootEntity);
    current = registry.get(current.rootEntity);
  }
  return null;
}

function entitiesImplementing(
  predicate: (definition: EntityDefinition) => boolean,
): readonly string[] {
  return registeredEntities().filter(predicate).map((definition) => definition.entityType);
}

/** Domain status locations for polymorphic readers, in registration order. */
export function domainStatusSources(): readonly { table: string; column: string }[] {
  return registeredEntities()
    .map((definition) => definition.domainStatus)
    .filter((value): value is { table: string; column: string } => Boolean(value));
}

/** Entity types the graph projection may render as nodes. */
export function graphableEntityTypes(): readonly string[] {
  return entitiesImplementing((definition) => definition.graphable === true);
}

export function retrievableEntityTypes(): readonly string[] {
  return entitiesImplementing((definition) => definition.retrievable === true);
}

/**
 * Entity types that are `space_objects` subtypes.
 *
 * This is what `note_links` can actually reach: both its endpoints are
 * resolved against `space_objects`, so an entity without a root row — a
 * `source_item`, an `extracted_evidence`, a `memory_entry` — cannot be linked
 * however wide the storage column's type is. The note editor's target list is
 * derived from this. Do not keep a second list: it drifts from the backend.
 */
export function spaceObjectSubtypes(): readonly string[] {
  return entitiesImplementing((definition) => definition.rootEntity === "space_object");
}

/**
 * Stored runtime-context source-reference type tokens.
 *
 * Inline text is unsupported: every stored context item must resolve to an
 * authorized product object.
 */
export function contextIncludableItemTypes(): readonly string[] {
  return registeredEntities()
    .map((definition) => definition.contextIncludable?.itemType)
    .filter((value): value is string => typeof value === "string");
}

/** Stored `cards.source_type` tokens. */
export function cardSourceTypes(): readonly string[] {
  return registeredEntities()
    .map((definition) => definition.cardSourceable?.sourceType)
    .filter((value): value is string => typeof value === "string");
}

/**
 * `provenance_links.source_type` sentinels: values that reference no row and
 * therefore cannot be an entity declaration.
 *
 * Exactly one, named here rather than left implicit so the list stays auditable.
 */
const PROVENANCE_SOURCE_SENTINELS: readonly string[] = ["external_source"];

/** Stored `provenance_links.source_type` tokens: declarations plus sentinels. */
export function provenanceSourceTypes(): readonly string[] {
  return [
    ...registeredEntities()
      .map((definition) => definition.provenanceSourceable?.sourceType)
      .filter((value): value is string => typeof value === "string"),
    ...PROVENANCE_SOURCE_SENTINELS,
  ];
}

let provenanceSourceTypeSet: Set<string> | null = null;

/**
 * Registry-backed check for `provenance_links.source_type`.
 *
 * The database keeps only a format constraint (B12F), so this is what makes a
 * bad value an error rather than a row. Do not re-implement the list. A
 * second copy that drops an unrecognized entry loses provenance without an
 * error.
 */
export function isProvenanceSourceType(value: unknown): value is string {
  provenanceSourceTypeSet ??= new Set(provenanceSourceTypes());
  return typeof value === "string" && provenanceSourceTypeSet.has(value);
}

const notDeleted = (alias: string): string => `${alias}.deleted_at IS NULL`;

/** Stored runtime-context source-reference token per entity. */
const CONTEXT_ITEM_TYPES: Record<string, string | undefined> = {
  memory_entry: "memory",
  knowledge_item: "knowledge_item",
  // `note` is a first-class runtime-context source-reference type.
  // Do not omit it from this list. Persisting a snapshot that names a note
  // would fail the constraint.
  note: "note",
  source: "source",
  extracted_evidence: "extracted_evidence",
  activity: "activity_record",
  project_public_summary: "project_public_summary",
  task: "task",
  project: "project",
  project_folder: "project_folder",
  run: "run",
  proposal: "proposal",
  artifact: "artifact",
};

/** Stored `cards.source_type` token per entity. */
const CARD_SOURCE_TYPES: Record<string, string | undefined> = {
  note: "note",
  knowledge_item: "knowledge_item",
  source: "source",
  activity: "activity",
  run: "run",
  proposal: "proposal",
};

/**
 * Stored `provenance_links.source_type` token per entity.
 *
 * The token is not always the entity name:
 *
 * - `run` is a run id. Do not record `run_step`.
 * - `user_confirmation` stores a user id, so the entity behind it is `user`.
 *   The token keeps its name — it is a stored identifier with rows behind it,
 *   the same reason `memory_entry` is stored as `memory` — but it is declared
 *   rather than free-floating, so the registry can say what `source_id`
 *   resolves to.
 * - `run_event` is not a type. A run's internal structure is not an entity
 *   (B12C). Do not add it, and do not add `idea` as a context item type.
 *
 * Two members have no writer. Do not drop them.
 * `source_snapshot` has a live reader: `retrieval/sourcePolicy.ts` joins
 * `source_snapshots` on it to recover a connection id. `external_source` is a
 * genuine sentinel — material from outside the system with no row to point at
 * and the memory trust gate has a covered path for an untrusted external
 * reference. It is not a context item.
 */
const PROVENANCE_SOURCE_TYPES: Record<string, string | undefined> = {
  activity: "activity",
  proposal: "proposal",
  memory_entry: "memory",
  artifact: "artifact",
  run: "run",
  user: "user_confirmation",
  source_item: "source_item",
  source_snapshot: "source_snapshot",
  extracted_evidence: "extracted_evidence",
  note: "note",
};

function registerCoreEntities(): void {
  // The ontology root. Every `space_objects` subtype inherits its access
  // declaration from here — see the granularity note at the top.
  registerEntity({
    entityType: "space_object",
    owner: "ontology",
    graphable: true,
    contentAccessible: {
      tableName: "space_objects",
      ownerColumn: "owner_user_id",
      projectColumn: "primary_project_id",
      projectFolderColumn: "project_folder_id",
      projectShare: {
        tableName: "space_object_project_shares",
        resourceColumn: "object_id",
        projectColumn: "project_id",
        revokedColumn: "revoked_at",
      },
      activePredicate: notDeleted,
      publishable: true,
    },
  });

  const objectSubtypes: readonly [string, string, { evidenceable?: boolean; governed?: boolean }][] = [
    ["knowledge_item", "knowledge", { evidenceable: true, governed: true }],
    ["note", "knowledge", { evidenceable: true }],
    ["source", "knowledge", { evidenceable: true }],
    ["claim", "knowledge", { evidenceable: true, governed: true }],
    ["person", "relations", {}],
    ["organization", "relations", {}],
  ];
  const STATUS_TABLES: Record<string, { table: string; column: string }> = {
    knowledge_item: { table: "knowledge_items", column: "status" },
    note: { table: "notes", column: "status" },
    source: { table: "sources", column: "status" },
    claim: { table: "claims", column: "status" },
    person: { table: "relation_people", column: "status" },
    organization: { table: "relation_organizations", column: "status" },
  };
  for (const [entityType, owner, extra] of objectSubtypes) {
    registerEntity({
      entityType,
      rootEntity: "space_object",
      owner,
      ...(STATUS_TABLES[entityType] ? { domainStatus: STATUS_TABLES[entityType]! } : {}),
      retrievable: entityType !== "person" && entityType !== "organization",
      graphable: true,
      ...(CONTEXT_ITEM_TYPES[entityType] ? { contextIncludable: { itemType: CONTEXT_ITEM_TYPES[entityType]! } } : {}),
      ...(CARD_SOURCE_TYPES[entityType] ? { cardSourceable: { sourceType: CARD_SOURCE_TYPES[entityType]! } } : {}),
      ...(PROVENANCE_SOURCE_TYPES[entityType] ? { provenanceSourceable: { sourceType: PROVENANCE_SOURCE_TYPES[entityType]! } } : {}),
      ...extra,
    });
  }

  // Entities that are not `space_objects` rows belong in this registry.
  // Do not require every entity to be a `space_objects` row.
  const independentRoots: readonly (Omit<EntityDefinition, "owner"> & { owner: string })[] = [
    {
      entityType: "memory_entry",
      owner: "memory",
      retrievable: true,
      governed: true,
      contentAccessible: {
        resourceType: "memory",
        tableName: "memory_entries",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        activePredicate: notDeleted,
        publishable: true,
      },
    },
    {
      entityType: "task",
      owner: "tasks",
      contentAccessible: {
        tableName: "tasks",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        projectFolderColumn: "project_folder_id",
        activePredicate: notDeleted,
        publishable: true,
      },
    },
    {
      entityType: "artifact",
      owner: "artifacts",
      contentAccessible: {
        tableName: "artifacts",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        projectFolderColumn: "project_folder_id",
        contextTaintColumn: "metadata_json",
        publishable: true,
      },
    },
    {
      entityType: "run",
      owner: "runs",
      contentAccessible: {
        tableName: "runs",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        projectFolderColumn: "project_folder_id",
        // A Run that drafted an owner-only proposal is owner-only too: its trace, turn, I/O and tool
        // results name the draft (and what the person waits for), so oversight reads none of them. So is a
        // later Run that showed such a card again (`proposal_card_placements`): its tool result names it too.
        // So is a private Run that may read the owner's mail (its snapshot pins a Gmail tool) and every
        // later Run of a conversation that already holds sensitive plugin data (`sensitive_conversation`):
        // their prompts, traces and replies carry that content. A Room or mainline Run that may read Gmail
        // keeps its conversation's audience (ADR 0033 §6).
        // The rule is `ownerOnlyRunRuleSql`, which `access_owner_only_run` holds.
        ownerOnlyPredicate: (alias) => `EXISTS (SELECT 1 FROM access_owner_only_run(${alias}.id, ${alias}.space_id, ${alias}.visibility, ${alias}.session_id, ${alias}.permission_snapshot_json, ${alias}.context_taint_json))`,
        // Such a Run never has a conversation or a Project, so for most others the contract is not read.
        withheldPredicate: (alias) => `(${alias}.session_id IS NULL AND ${alias}.project_id IS NULL
          AND ${alias}.contract_snapshot_json #>> '{policy_context_json,managed_execution}' IN (${WITHHELD_RUN_KINDS.map((kind) => `'${kind}'`).join(",")}))`,
        publishable: false,
      },
    },
    {
      entityType: "proposal",
      owner: "proposals",
      contentAccessible: {
        tableName: "proposals",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        projectFolderColumn: "project_folder_id",
        // A Run-derived proposal carries its Run's taint in the payload.
        contextTaintColumn: "payload_json",
        ownerOnlyPredicate: (alias) => `${alias}.proposal_type IN (${OWNER_ONLY_PROPOSAL_TYPES.map((type) => `'${type}'`).join(",")})`,
        publishable: false,
      },
    },
    {
      entityType: "activity",
      owner: "activity",
      contentAccessible: {
        tableName: "activity_records",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        projectFolderColumn: "project_folder_id",
        ownerOnlyPredicate: (alias) => `(${alias}.activity_type = 'operational_alert' AND ${alias}.payload_json->>'alert_kind' IN (${OWNER_ONLY_ALERT_KINDS.map((kind) => `'${kind}'`).join(",")}))`,
        publishable: false,
      },
    },
    {
      // A user is a provenance source: `provenance_links` records "a human
      // confirmed this" with the user's id. It carries no other interface —
      // users are not gated content, not retrievable, not graph nodes — and an
      // entity with one declaration is the registry working as intended
      // rather than a gap.
      entityType: "user",
      owner: "auth",
    },
    {
      entityType: "agent",
      owner: "agents",
      contentAccessible: {
        tableName: "agents",
        accessProjectColumn: "access_project_id",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        activePredicate: (alias) => `${alias}.status <> 'archived'`,
        publishable: false,
      },
    },
    {
      entityType: "source_connection",
      owner: "sources",
      contentAccessible: {
        tableName: "source_connections",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        activePredicate: notDeleted,
        publishable: false,
      },
    },
    {
      entityType: "source_item",
      owner: "sources",
      retrievable: true,
      evidenceable: true,
      contentAccessible: {
        tableName: "source_items",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        activePredicate: notDeleted,
        publishable: false,
      },
    },
    {
      entityType: "source_snapshot",
      owner: "sources",
      contentAccessible: {
        tableName: "source_snapshots",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        publishable: false,
      },
    },
    {
      entityType: "extracted_evidence",
      owner: "sources",
      retrievable: true,
      evidenceable: true,
      contentAccessible: {
        tableName: "extracted_evidence",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        activePredicate: notDeleted,
        publishable: false,
      },
    },
    {
      // A session a person had with their own CLI, imported from a host they
      // own. An independent root, not a `space_objects` subtype: it takes part
      // in no cross-domain semantic relation and is only ever cited as
      // provenance for what was extracted from it.
      entityType: "imported_session",
      owner: "importedSessions",
      contentAccessible: {
        tableName: "imported_sessions",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        projectFolderColumn: "project_folder_id",
        publishable: false,
      },
      // A memory extracted from imported history says where it came from.
      // Do not omit that declaration. The provenance is silently dropped and the
      // memory is then rejected for having none.
      provenanceSourceable: { sourceType: "imported_session" },
    },
    {
      entityType: "token_usage_event",
      owner: "usage",
      contentAccessible: {
        tableName: "token_usage_events",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        projectFolderColumn: "project_folder_id",
        publishable: false,
      },
    },
    {
      entityType: "reader_annotation",
      owner: "reader",
      contentAccessible: {
        tableName: "reader_annotations",
        ownerColumn: "owner_user_id",
        projectColumn: "project_id",
        activePredicate: (alias) => `${alias}.status = 'active'`,
        publishable: false,
        guarded: true,
      },
    },
    // Retrieval-only entities: projected and searchable, with no content-access
    // row of their own because the gate runs on their owning Project.
    { entityType: "project_public_summary", owner: "projects", retrievable: true },
    // Project-owned ontology object (ADR 0011 decision 1). `requiresProjectScope`
    // is what makes the Project gate enforced rather than remembered.
    {
      entityType: "inquiry_thread",
      owner: "inquiry",
      rootEntity: "space_object",
      retrievable: true,
      graphable: true,
      requiresProjectScope: true,
      domainStatus: { table: "inquiry_threads", column: "lifecycle_status" },
    },
    // Project-owned aggregate roots recovered alongside Inquiry (ADR 0011
    // decision 1). Not retrievable: neither has a retrieval adapter, and
    // declaring the interface without one would be a lie the test would catch.
    {
      entityType: "decision_case",
      owner: "decisions",
      rootEntity: "space_object",
      graphable: true,
      requiresProjectScope: true,
      domainStatus: { table: "decision_cases", column: "status" },
    },
    {
      entityType: "experiment",
      owner: "experiments",
      rootEntity: "space_object",
      graphable: true,
      requiresProjectScope: true,
      domainStatus: { table: "experiment_definitions", column: "status" },
    },
    {
      entityType: "research_workflow",
      owner: "projectResearch",
      rootEntity: "space_object",
      graphable: true,
      requiresProjectScope: true,
      domainStatus: { table: "project_research_workflows", column: "status" },
    },
  ];
  // Retrieval-only / structural entities with no content-access row of their
  // own: the gate runs on their owning Project.
  const structural: readonly EntityDefinition[] = [
    { entityType: "project", owner: "projects" },
    { entityType: "project_folder", owner: "projectFolders" },
  ];

  for (const definition of [...independentRoots, ...structural]) {
    const itemType = CONTEXT_ITEM_TYPES[definition.entityType];
    const sourceType = CARD_SOURCE_TYPES[definition.entityType];
    const provenanceType = PROVENANCE_SOURCE_TYPES[definition.entityType];
    registerEntity({
      ...definition,
      ...(itemType ? { contextIncludable: { itemType } } : {}),
      ...(sourceType ? { cardSourceable: { sourceType } } : {}),
      ...(provenanceType ? { provenanceSourceable: { sourceType: provenanceType } } : {}),
    });
  }
}

registerCoreEntities();

/** The condition of `access_owner_only_run` on a Run (`alias`): see the Run's `ownerOnlyPredicate` above. */
export const ownerOnlyRunRuleSql = (alias: string): string => `(EXISTS (SELECT 1 FROM proposals owner_only_draft
  WHERE owner_only_draft.space_id = ${alias}.space_id AND owner_only_draft.created_by_run_id = ${alias}.id
    AND owner_only_draft.proposal_type IN (${OWNER_ONLY_PROPOSAL_TYPES.map((type) => `'${type}'`).join(",")}))
  OR EXISTS (SELECT 1 FROM proposal_card_placements owner_only_placement JOIN proposals placed_draft
      ON placed_draft.id = owner_only_placement.proposal_id AND placed_draft.space_id = owner_only_placement.space_id
    WHERE owner_only_placement.space_id = ${alias}.space_id AND owner_only_placement.run_id = ${alias}.id
      AND placed_draft.proposal_type IN (${OWNER_ONLY_PROPOSAL_TYPES.map((type) => `'${type}'`).join(",")}))
  OR (${alias}.visibility = 'private' AND COALESCE(${alias}.permission_snapshot_json->'plugin_tool_pins' ?| ARRAY[${OWNER_ONLY_RUN_TOOLS.map((tool) => `'${tool}'`).join(",")}]::text[], false))
  OR (COALESCE(${alias}.context_taint_json->'plugin_reads' @> '[{"plugin_id":"${BROWSER_PAGE_READ}"}]'::jsonb, false)
    AND NOT EXISTS (SELECT 1 FROM sessions browser_session WHERE browser_session.id=${alias}.session_id
      AND browser_session.space_id=${alias}.space_id AND browser_session.room_id IS NOT NULL))
  OR COALESCE(jsonb_typeof(${alias}.permission_snapshot_json) = 'object' AND ${alias}.permission_snapshot_json ? 'sensitive_conversation', false))`;
