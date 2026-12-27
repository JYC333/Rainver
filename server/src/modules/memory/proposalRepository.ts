import { assertPersonaRunNotIsolated, assertPersonaMemoryNotIsolated } from "./personaIsolation.js";
import {revisePendingPayload} from '../proposals/payloadRevision.js';
import {lockProposalTransitions} from '../systemActions/operations/proposalTransitions.js';
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { loadActionRegistry } from "../policy/actionRegistry.js";
import { enforce } from "../policy/service.js";
import { PgProposalRepository } from "../proposals/repository.js";
import { proposalToOut, type ProposalRow } from "../proposals/rowProjection.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { canReadMemory, type MemoryAuthFields } from "./memoryReadAuth.js";
import { canAccessProject } from "./projectAccess.js";
import { canWriteProject } from "../projects/access.js";
import { withQueryableTransaction } from "../routeUtils/common.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";

import type {
  MemoryProposalArchiveCommand,
  MemoryProposalCreateCommand,
  MemoryProposalRevisionRequest,
  MemoryProposalUpdateCommand,
  ProposalOut,
} from "@rainver/protocol";
import type { PolicyCheckRequest } from "@rainver/protocol";
import { nonEmptyString } from "../routeUtils/values.js";

interface QueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

/**
 * An Agent's own write is a proposal
 * ([ADR 0003](../../../../.agent/decisions/0003-memory-proposal-flow.md) §1).
 *
 * Threaded through so the proposal records who actually wrote it and why. The
 * public-API path stamps a user confirmation, which for an Agent's write
 * would be a false record of a person's action. Do not stamp that confirmation
 * on an Agent's write. The direct path leaves `approved_by` null for the same
 * reason.
 */
interface AgentProposalOrigin {
  agentId: string;
  runId: string;
  rationale: string;
  /** Who asked, when that differs from who decides — see `requested_by_user_id`. */
  instructedByUserId?: string | null;
}

/**
 * Marks the payload of a write that would have applied directly had it not
 * changed reach. The accept path keys the person's confirmation on this and
 * not on "an Agent made it": other agent-authored memory proposals carry
 * their own provenance and must keep facing the source-monitoring gate they
 * were written for.
 */
export const AGENT_DIRECT_WRITE_FALLBACK = "agent_direct_write_fallback";

function originProvenance(
  userId: string,
  origin: AgentProposalOrigin | undefined,
  request: { method: string; path: string },
) {
  return mergeDistinctProvenanceEntries([
    origin
      ? {
        source_type: "run",
        source_id: origin.runId,
        source_trust: "agent_inferred",
        evidence_json: { rationale: origin.rationale, agent_id: origin.agentId },
      }
      : userConfirmationEntry(userId, request),
  ]);
}

export class MemoryProposalValidationError extends Error {
  readonly statusCode = 422;
}

export class MemoryProposalForbiddenError extends Error {
  readonly statusCode = 403;
}

export class MemoryArchiveConflictError extends Error {}

export class MemoryProposalNotFoundError extends Error {
  readonly statusCode = 404;
}

export class MemoryProposalPolicyError extends Error {
  readonly statusCode: number;
  readonly body: Record<string, unknown>;

  constructor(statusCode: number, body: Record<string, unknown>) {
    super(String(body.message ?? body.detail ?? "Policy gate blocked"));
    this.statusCode = statusCode;
    this.body = body;
  }
}

interface TargetMemoryRow extends MemoryAuthFields {
  id: string;
  scope_type: string;
  namespace: string | null;
  memory_type: string;
  title: string | null;
  content: string | null;
  project_id: string | null;
  agent_id: string | null;
  origin_room_id: string | null;
}

const TARGET_MEMORY_COLUMNS = `id, space_id, owner_user_id,
  scope_type, namespace, memory_type, title, content, visibility,
  access_level, sensitivity_level, deleted_at, project_id, agent_id, origin_room_id`;

const SENSITIVITY_LEVELS = new Set([
  "normal",
  "sensitive",
  "restricted",
  "highly_restricted",
]);

const VISIBILITY_VALUES = new Set([
  "private",
  "space_shared",
  "selected_users",
]);
const MEMORY_DEFINITION = contentResourceDefinition("memory")!;

/**
 * server-owned public memory proposal creation. This repository writes pending
 * `proposals` rows only. It reads target memories for
 * update/archive authorization, but never mutates `memory_entries`; active
 * memory writes remain proposal-apply authority.
 */
export class PgMemoryProposalRepository {
  constructor(
    private readonly db: Queryable,
    private readonly config: ServerConfig,
  ) {}

  static fromConfig(config: ServerConfig): PgMemoryProposalRepository {
    if (!config.databaseUrl) {
      throw new Error("Memory proposal repository requires SERVER_DATABASE_URL");
    }
    return new PgMemoryProposalRepository(getDbPool(config.databaseUrl), config);
  }

  async createMemoryProposal(
    identitySpaceId: string,
    userId: string,
    command: MemoryProposalCreateCommand,
    agentOrigin?: AgentProposalOrigin,
  ): Promise<ProposalOut> {
    const effectiveSpaceId = command.space_id ?? identitySpaceId;
    if (effectiveSpaceId !== identitySpaceId) {
      throw new MemoryProposalForbiddenError(
        "Cannot create memory proposal in another space",
      );
    }

    const scope = normalizeMemoryScope(command.scope ?? "user");
    const visibility = normalizeVisibility(
      command.visibility ?? "private",
    );
    const accessLevel = normalizeAccessLevel(command.access_level ?? "full");
    const sensitivity = normalizeSensitivity(command.sensitivity_level ?? "normal");
    validateCreateCommand(command, visibility, sensitivity);

    // An agent-scope entry is about the Agent, not about a person, so it has
    // no subject — and its owner is the Agent's owner, which the caller
    // supplies because only it knows whose Agent this is.
    const subjectUserId = command.subject_user_id ?? (scope === "user" ? userId : null);
    const ownerUserId = command.owner_user_id ?? null;
    if (scope === "agent" && command.type === "persona" && command.agent_id) {
      if (agentOrigin) await assertPersonaRunNotIsolated(this.db, identitySpaceId, command.agent_id, [agentOrigin.runId]);
      const active = await this.db.query<{ present: boolean }>(
        `SELECT true AS present
           FROM memory_entries
          WHERE space_id = $1 AND agent_id = $2 AND scope_type = 'agent'
            AND memory_type = 'persona' AND status = 'active' AND deleted_at IS NULL
          LIMIT 1`,
        [effectiveSpaceId, command.agent_id],
      );
      if (active.rows[0]) {
        throw new MemoryProposalValidationError(
          "This Agent already has an active persona; revise that persona instead of creating another one",
        );
      }
    }
    const payload: Record<string, unknown> = {
      operation: "create",
      proposed_content: command.content,
      memory_type: command.type,
      target_scope: scope,
      target_namespace: command.namespace ?? "user.default",
      target_visibility: visibility,
      target_access_level: accessLevel,
      sensitivity_level: sensitivity,
      provenance_entries: originProvenance(userId, agentOrigin, {
        method: "POST",
        path: "/memory",
      }),
      ...(agentOrigin ? { [AGENT_DIRECT_WRITE_FALLBACK]: true } : {}),
    };
    if (subjectUserId !== null) payload.subject_user_id = subjectUserId;
    if (ownerUserId !== null) payload.owner_user_id = ownerUserId;
    if (command.source_id !== null && command.source_id !== undefined) {
      payload.source_id = command.source_id;
    }
    if (command.project_id !== null && command.project_id !== undefined) {
      payload.project_id = command.project_id;
    }
    // Recorded for any scope, applied to the column only in the Agent's own
    // (the placement CHECK forbids it elsewhere): when an Agent promotes one
    // of its notes to Project Memory, where it learned it is what the person
    // deciding needs to see, and dropping it would leave the proposal saying
    // less than the Agent knew.
    if (command.origin_room_id) payload.origin_room_id = command.origin_room_id;
    if (command.origin_session_id) payload.origin_session_id = command.origin_session_id;
    if (scope === "agent") {
      if (!command.agent_id) {
        throw new MemoryProposalValidationError("agent memory requires the owning agent_id");
      }
      payload.agent_id = command.agent_id;
      // The proposal is attributed to the Agent's owner, because they are who
      // decides it — so who *asked* has to be recorded separately, or the
      // owner's review surface shows a request they appear to have made
      // themselves. Who asked is exactly the fact §5 wants them to weigh.
      if (agentOrigin?.instructedByUserId) {
        payload.requested_by_user_id = agentOrigin.instructedByUserId;
      }
    }

    await this.enforceProposalCreate({
      spaceId: effectiveSpaceId,
      userId,
      proposalType: "memory_create",
      projectFolderId: null,
      targetScope: scope,
      targetVisibility: visibility,
      targetMemoryId: null,
      sensitivityLevel: sensitivity,
    });

    return this.insertProposal({
      spaceId: effectiveSpaceId,
      userId,
      agentOrigin,
      proposalType: "memory_create",
      title: command.title,
      payload,
      rationale: "Memory creation requested via public API.",
      projectFolderId: null,
      projectId: command.project_id ?? null,
      targetMemoryId: null,
      targetScope: scope,
      targetVisibility: visibility,
      sensitivityLevel: sensitivity,
    });
  }

  async updateMemoryProposal(
    spaceId: string,
    userId: string,
    memoryId: string,
    command: MemoryProposalUpdateCommand,
    agentOrigin?: AgentProposalOrigin,
  ): Promise<ProposalOut> {
    if (
      command.visibility != null
      || command.access_level != null
      || command.owner_user_id != null
    ) {
      throw new MemoryProposalValidationError(
        "Use the content-access API to update Memory permissions",
      );
    }
    const target = await this.getVisibleTargetMemory(
      spaceId,
      userId,
      memoryId,
    );
    if (!target) throw new MemoryProposalNotFoundError("Memory not found");

    const changeData = compactCommand(command, [
      "operation",
      "actor_user_id",
      "target_memory_id",
      "provenance_entries",
      "memory_layer",
    ]);
    const payload: Record<string, unknown> = {
      operation: "update",
      target_memory_id: memoryId,
      target_scope: target.scope_type,
      target_namespace: target.namespace ?? "user.default",
      memory_type: target.memory_type,
      provenance_entries: originProvenance(userId, agentOrigin, {
        method: "PATCH",
        path: `/memory/${memoryId}`,
      }),
      ...(agentOrigin ? { [AGENT_DIRECT_WRITE_FALLBACK]: true } : {}),
    };

    if (changeData.content !== undefined) {
      payload.proposed_content = changeData.content;
      payload.content = changeData.content;
    }
    if (changeData.title !== undefined) {
      payload.proposed_title = changeData.title;
      payload.title = changeData.title;
    }
    if (changeData.sensitivity_level !== undefined) {
      payload.sensitivity_level = normalizeSensitivity(
        String(changeData.sensitivity_level),
      );
    }
    if (changeData.subject_user_id !== undefined) {
      payload.subject_user_id = changeData.subject_user_id;
    }
    if (changeData.scope !== undefined) {
      // Never across the `agent` boundary. Moving a user-scope entry into the
      // Agent's scope would let a person mint a persona for an Agent they do
      // not own — the row already carries that Agent's id as provenance — and
      // moving one out would take the Agent's own memory into a person's.
      // Which scope an entry is in is settled when it is written.
      if (changeData.scope === "agent" || target.scope_type === "agent") {
        throw new MemoryProposalValidationError(
          "an Agent's own memory cannot be moved into or out of the Agent scope",
        );
      }
      payload.target_scope = changeData.scope;
    }
    if (changeData.namespace !== undefined) {
      payload.target_namespace = changeData.namespace;
    }
    if (changeData.type !== undefined) {
      // `persona` is reserved to the Agent scope by a database CHECK, and an
      // agent-scope entry's type is what decides whether it is delivered
      // everywhere. Neither is a person's to retype.
      if (changeData.type === "persona" || target.scope_type === "agent") {
        throw new MemoryProposalValidationError(
          "an Agent's own memory keeps the kind it was written as",
        );
      }
      payload.memory_type = changeData.type;
    }
    if (target.scope_type === "agent") {
      if (target.memory_type === "persona" && target.agent_id) {
        if (agentOrigin) await assertPersonaRunNotIsolated(this.db, spaceId, target.agent_id, [agentOrigin.runId]);
        await assertPersonaMemoryNotIsolated(this.db, spaceId, target.agent_id, target.id);
      }
      // An Agent proposes changes to its own memory only. The applier already
      // refuses the direct write. Do not omit the same check on the proposal.
      // Its fallback would carry one Agent's revision of another's persona to
      // the owner they share, and an accept would hand the entry's authorship
      // across.
      if (agentOrigin && agentOrigin.agentId !== target.agent_id) {
        throw new MemoryProposalValidationError(
          "an Agent may propose changes only to its own memory, not another Agent's",
        );
      }
      payload.agent_id = target.agent_id;
      payload.origin_room_id = target.origin_room_id;
      // No origin conversation for a revision: what it adds may come from
      // another conversation of the Room, so delivery holds the revised note
      // to the Room-wide rule (`agentMemoryDelivery.ts`).
      payload.origin_session_id = null;
      // Who asked, when that differs from who decides. A persona that already
      // exists is revised rather than created, so this is the common path, not
      // the rare one — and without it the owner's review surface shows a
      // proposal they appear to have made themselves.
      if (agentOrigin?.instructedByUserId) {
        payload.requested_by_user_id = agentOrigin.instructedByUserId;
      }
    }
    validateUpdatePayload(payload, target.visibility);

    const title =
      typeof changeData.title === "string" && changeData.title.length > 0
        ? changeData.title
        : target.title || `Update: ${memoryId.slice(0, 8)}`;
    const targetScope = nonEmptyString(payload.target_scope);
    const targetVisibility =
      nonEmptyString(payload.target_visibility) ?? nonEmptyString(payload.visibility);
    const sensitivityLevel = nonEmptyString(payload.sensitivity_level);

    await this.enforceProposalCreate({
      spaceId,
      userId,
      proposalType: "memory_update",
      projectFolderId: null,
      targetScope,
      targetVisibility,
      targetMemoryId: memoryId,
      sensitivityLevel,
    });

    return this.insertProposal({
      spaceId,
      userId,
      agentOrigin,
      proposalType: "memory_update",
      title,
      payload,
      rationale: "Memory update requested via public API.",
      projectFolderId: null,
      projectId: target.project_id,
      targetMemoryId: memoryId,
      targetScope,
      targetVisibility,
      sensitivityLevel,
    });
  }

  async archiveMemoryProposal(
    spaceId: string,
    userId: string,
    memoryId: string,
    command: MemoryProposalArchiveCommand,
  ): Promise<ProposalOut> {
    const target = await this.getVisibleTargetMemory(
      spaceId,
      userId,
      memoryId,
    );
    if (!target) throw new MemoryProposalNotFoundError("Memory not found");

    const payload: Record<string, unknown> = {
      operation: "archive",
      target_memory_id: memoryId,
      target_scope: target.scope_type,
      target_namespace: target.namespace ?? "user.default",
      memory_type: target.memory_type,
      proposed_content: target.content ?? "",
      provenance_entries: mergeDistinctProvenanceEntries([
        userConfirmationEntry(userId, {
          method: "DELETE",
          path: `/memory/${memoryId}`,
        }),
      ]),
    };

    await this.enforceProposalCreate({
      spaceId,
      userId,
      proposalType: "memory_archive",
      projectFolderId: null,
      targetScope: target.scope_type,
      targetVisibility: target.visibility,
      targetMemoryId: memoryId,
      sensitivityLevel: null,
    });

    const rationale = "Memory archive requested via public API.";
    const pendingOperationKey = `memory-archive:${userId}:${memoryId}`;
    return withQueryableTransaction(this.db, async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        JSON.stringify([spaceId, pendingOperationKey]),
      ]);
      const current = (await tx.query<{ status: string }>(
        `SELECT status FROM memory_entries
         WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL
         FOR SHARE`,
        [memoryId, spaceId],
      )).rows[0];
      if (!current) throw new MemoryProposalNotFoundError("Memory not found");
      if (current.status !== "active") {
        throw new MemoryArchiveConflictError(`this memory is ${current.status}, so it cannot be archived`);
      }
      const existing = (await tx.query<ProposalRow>(
        `SELECT * FROM proposals
         WHERE space_id = $1 AND proposal_type = 'memory_archive' AND status = 'pending'
           AND created_by_user_id = $2
           AND (pending_operation_key = $3 OR
                (pending_operation_key IS NULL AND created_by_agent_id IS NULL
                 AND payload_json->>'target_memory_id' = $4 AND rationale = $5))
         ORDER BY created_at, id LIMIT 1`,
        [spaceId, userId, pendingOperationKey, memoryId, rationale],
      )).rows[0];
      if (existing) {
        // Match the response projection from insertProposalRow.
        return proposalToOut({
          ...existing,
          owner_user_id: null,
          egress_approval_id: null,
          egress_approval_status: null,
        }, new Date());
      }
      return this.insertProposal({
        pendingOperationKey,
        spaceId,
        userId,
        proposalType: "memory_archive",
        title: `Archive: ${target.title || memoryId.slice(0, 8)}`,
        payload,
        rationale,
        projectFolderId: null,
        projectId: target.project_id,
        targetMemoryId: memoryId,
        targetScope: target.scope_type,
        targetVisibility: target.visibility,
        sensitivityLevel: null,
      }, tx);
    });
  }

  /**
   * A person writing the revision a maintenance finding asked for into its
   * pending update. Only someone who decides what the entry says may write it
   * — its owner, or a Project writer for Project Memory — and the revision
   * records that they did, which is the confirmation the content then rests
   * on. Accepting the proposal is still a separate decision.
   */
  async reviseOperatorEditProposal(
    spaceId: string,
    userId: string,
    proposalId: string,
    revision: MemoryProposalRevisionRequest,
  ): Promise<ProposalOut> {
    return withQueryableTransaction(this.db as never, async (tx: Queryable) => {
      if (!(await new PgProposalRepository(tx as never).getVisible(spaceId, userId, proposalId))) {
        throw new MemoryProposalNotFoundError("Proposal not found");
      }
      const transitions=await lockProposalTransitions(tx,spaceId,[proposalId]);
      const locked = await tx.query<{ status: string; proposal_type: string; payload_json: Record<string, unknown> | null }>(
        `SELECT status, proposal_type, payload_json FROM proposals WHERE id = $1 AND space_id = $2 FOR UPDATE`,
        [proposalId, spaceId],
      );
      const proposal = locked.rows[0];
      const payload = proposal?.payload_json ?? {};
      if (!proposal || proposal.proposal_type !== "memory_update" || payload.requires_operator_edit !== true) {
        throw new MemoryProposalValidationError("Only a maintenance update that asks for a revision can be revised here");
      }
      if (proposal.status !== "pending") {
        throw new MemoryProposalValidationError("This proposal has already been decided");
      }
      const targetId = nonEmptyString(payload.target_memory_id);
      const target = targetId
        ? await new PgMemoryProposalRepository(tx, this.config).getVisibleTargetMemory(spaceId, userId, targetId)
        : null;
      if (!target) throw new MemoryProposalNotFoundError("Memory not found");
      const decides = target.scope_type === "project" && target.project_id
        ? await canWriteProject(tx as never, spaceId, target.project_id, userId)
        : target.owner_user_id === userId;
      if (!decides) {
        throw new MemoryProposalForbiddenError("Only the owner of this memory can revise what it says");
      }
      const editedAt = new Date().toISOString();
      const revised: Record<string, unknown> = {
        ...payload,
        proposed_content: revision.content,
        ...(revision.title ? { proposed_title: revision.title } : {}),
        operator_edit: { edited_by_user_id: userId, edited_at: editedAt },
        provenance_entries: mergeDistinctProvenanceEntries([
          ...(Array.isArray(payload.provenance_entries) ? payload.provenance_entries as Array<Record<string, unknown>> : []),
          userConfirmationEntry(userId, { method: "POST", path: `/memory/proposals/${proposalId}/revision` }),
        ]),
      };
      const revisedId=await revisePendingPayload(tx,transitions,spaceId,proposalId,revised);
      const out = await new PgProposalRepository(tx as never).getVisible(spaceId, userId, revisedId);
      if (!out) throw new MemoryProposalNotFoundError("Proposal not found");
      return out;
    });
  }

  private async getVisibleTargetMemory(
    spaceId: string,
    userId: string,
    memoryId: string,
  ): Promise<TargetMemoryRow | null> {
    const result = await this.db.query<TargetMemoryRow>(
      `SELECT ${TARGET_MEMORY_COLUMNS},
              ${contentAccessLevelSql({ definition: MEMORY_DEFINITION, alias: "me", userExpr: "$3", includeOversight: false })} AS effective_access_level
         FROM memory_entries me
        WHERE id = $1
          AND space_id = $2
          AND deleted_at IS NULL
          AND ${contentReadSql("memory", "me", "$3", { includeOversight: false })}`,
      [memoryId, spaceId, userId],
    );
    const row = result.rows[0];
    if (!row) return null;
    if (!canReadMemory(row, { userId, spaceId })) return null;
    if (row.project_id && !(await canAccessProject(this.db, spaceId, row.project_id, userId))) return null;
    return row;
  }

  private async enforceProposalCreate(input: {
    spaceId: string;
    userId: string;
    proposalType: "memory_create" | "memory_update" | "memory_archive";
    projectFolderId: string | null;
    targetScope: string | null;
    targetVisibility: string | null;
    targetMemoryId: string | null;
    sensitivityLevel: string | null;
  }): Promise<void> {
    const registry = await loadActionRegistry();
    const req: PolicyCheckRequest = {
      action: "proposal.create",
      actor_type: "user",
      actor_id: input.userId,
      space_id: input.spaceId,
      resource_type: "proposal",
      resource_id: null,
      resource_space_id: input.spaceId,
      run_id: null,
      proposal_id: null,
      actor_ref: null,
      payload: null,
      force_record: false,
      context: {
        target_visibility: input.targetVisibility,
        target_scope: input.targetScope,
      },
      metadata_json: {
        proposal_type: input.proposalType,
        project_folder_id: input.projectFolderId,
        target_memory_id: input.targetMemoryId,
        sensitivity_level: input.sensitivityLevel,
        urgency: "normal",
      },
    };
    const result = await enforce(this.config, registry, req);
    if (result.status === "allow") return;
    if (result.status === "error") {
      throw new MemoryProposalPolicyError(500, {
        error: result.error_code ?? "policy_audit_persist_failed",
        message:
          result.message ??
          "Policy decision audit could not be persisted; sensitive action was blocked.",
        audit_code: "policy_decision_record_persist_failed",
      });
    }
    const decision = result.decision;
    throw new MemoryProposalPolicyError(403, {
      error: result.error_code ?? "policy_denied",
      message: result.message ?? decision?.message ?? "Policy gate blocked",
      reason_code: decision?.reason_code,
      audit_code: decision?.audit_code,
      action: "proposal.create",
      risk_level: decision?.risk_level,
    });
  }

  private async insertProposal(input: {
    spaceId: string;
    pendingOperationKey?: string;
    userId: string;
    /** Set when an Agent's own write was turned into a proposal. */
    agentOrigin?: AgentProposalOrigin;
    proposalType: "memory_create" | "memory_update" | "memory_archive";
    title: string;
    payload: Record<string, unknown>;
    rationale: string;
    projectFolderId: string | null;
    projectId: string | null;
    targetMemoryId: string | null;
    targetScope: string | null;
    targetVisibility: string | null;
    sensitivityLevel: string | null;
  }, db = this.db): Promise<ProposalOut> {
    const now = new Date();
    const row = await insertProposalRow(db, {
      pendingOperationKey: input.pendingOperationKey,
      spaceId: input.spaceId,
      proposalType: input.proposalType,
      title: input.title,
      payload: input.payload,
      rationale: input.rationale,
      projectFolderId: input.projectFolderId,
      projectId: input.projectId,
      createdByUserId: input.userId,
      // The Agent is recorded as the author when it is one. Do not record the
      // person as `created_by` with no `agent_id`. An Agent-authored memory
      // would be attributed to someone who never wrote it.
      ...(input.agentOrigin
        ? { createdByAgentId: input.agentOrigin.agentId, createdByRunId: input.agentOrigin.runId }
        : {}),
      visibility: input.targetVisibility ?? "private",
      riskLevel: "low",
    });
    return proposalToOut(row, now);
  }
}

function normalizeSensitivity(value: string): string {
  const normalized = value.toLowerCase();
  if (!SENSITIVITY_LEVELS.has(normalized)) {
    throw new MemoryProposalValidationError(`invalid sensitivity_level: ${JSON.stringify(value)}`);
  }
  return normalized;
}

function normalizeVisibility(value: string): string {
  const normalized = value.toLowerCase();
  if (!VISIBILITY_VALUES.has(normalized)) {
    throw new MemoryProposalValidationError(`invalid visibility: ${JSON.stringify(value)}`);
  }
  return normalized;
}

function normalizeAccessLevel(value: string): string {
  const normalized = value.toLowerCase();
  if (normalized !== "full" && normalized !== "summary") {
    throw new MemoryProposalValidationError(`invalid access_level: ${JSON.stringify(value)}`);
  }
  return normalized;
}

function validateCreateCommand(
  command: MemoryProposalCreateCommand,
  visibility: string,
  sensitivity: string,
): void {
  const layer = command.memory_layer?.toLowerCase();
  if (layer !== undefined && layer !== null && layer !== "episodic" && layer !== "semantic") {
    throw new MemoryProposalValidationError(
      `invalid memory_layer: ${JSON.stringify(command.memory_layer)}`,
    );
  }
  if (sensitivity === "highly_restricted" && visibility !== "private") {
    throw new MemoryProposalValidationError(
      "highly_restricted memories must use private visibility",
    );
  }
  if (sensitivity === "highly_restricted" && !command.owner_user_id) {
    throw new MemoryProposalValidationError(
      "owner_user_id is required when sensitivity_level is highly_restricted",
    );
  }
}

function normalizeMemoryScope(value: string): "user" | "project" | "agent" {
  const scope = value.toLowerCase();
  if (scope !== "user" && scope !== "project" && scope !== "agent") {
    throw new MemoryProposalValidationError("memory scope must be user, project or agent");
  }
  return scope;
}

/**
 * `targetVisibility` is the visibility the entry has: an update command may
 * not carry one (permissions go through the content-access API), so without
 * it no update could ever raise a private memory to `highly_restricted`.
 */
function validateUpdatePayload(payload: Record<string, unknown>, targetVisibility: string | null): void {
  const sensitivity = nonEmptyString(payload.sensitivity_level);
  const visibility =
    nonEmptyString(payload.target_visibility) ?? nonEmptyString(payload.visibility) ?? targetVisibility;
  if (sensitivity === "highly_restricted" && visibility !== "private") {
    throw new MemoryProposalValidationError(
      "highly_restricted memories must use private visibility",
    );
  }
}

function userConfirmationEntry(
  userId: string,
  evidence: Record<string, unknown>,
): Record<string, unknown> {
  return {
    source_type: "user_confirmation",
    source_id: userId,
    source_trust: "user_confirmed",
    evidence_json: { ...evidence, channel: "explicit_user_action" },
  };
}

function mergeDistinctProvenanceEntries(
  rawEntries: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const merged: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const entry of rawEntries) {
    const sourceType = nonEmptyString(entry.source_type);
    const sourceId = nonEmptyString(entry.source_id);
    if (!sourceType || !sourceId) continue;
    const sourceTrust = nonEmptyString(entry.source_trust);
    const key = `${sourceType}:${sourceId}:${sourceTrust ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

function compactCommand(
  command: Record<string, unknown>,
  skip: readonly string[],
): Record<string, unknown> {
  const skipSet = new Set(skip);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(command)) {
    if (skipSet.has(key)) continue;
    if (value === null || value === undefined) continue;
    out[key] = value;
  }
  return out;
}
