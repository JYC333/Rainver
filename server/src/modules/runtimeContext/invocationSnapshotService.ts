import { WORK_DOCS_CONTEXT_TYPE, workDocsDelivery } from "../projectWorkDocs/handoffContext.js";
import { roomReplyBriefProjection } from "../projects/briefConversationProjection.js";
import { createHash, randomUUID } from "node:crypto";
import * as protocol from "@rainver/protocol";
import type {
  ContextItem,
  ContextTraceActual,
  ContextTracePlanned,
  DeliveryAcknowledgement,
  ExecutionControlSnapshot,
  InvocationDelivery,
  InvocationSnapshotSafe,
  RuntimeContextEnvelope,
} from "@rainver/protocol";
import { fallbackActualContextTrace } from "./contextTrace.js";
import type { Queryable } from "../routeUtils/common.js";
import { HttpError, withQueryableTransaction } from "../routeUtils/common.js";
import { renderManagedDelivery } from "./managedRenderer.js";
import { ContextWindowReconciliationRepository } from "./reconciliationRepository.js";
import { SealedPayloadCipher } from "./sealedPayloadCrypto.js";
import type { RuntimeContextContinuityService } from "./continuity/service.js";
import { persistRunContextTaint, TURN_FRAMING_SOURCE_TYPES } from "../runs/contextTaint.js";
import type { ContentVisibility } from "../access/contentAccessTypes.js";

export interface InvocationAttemptInput {
  spaceId: string;
  invocationId: string;
  envelope: RuntimeContextEnvelope;
  control: ExecutionControlSnapshot;
  runtimeKey: string;
  providerId: string | null;
  model: string | null;
  usageSourceId: string;
  runtimeSessionBindingRef?: { type: string; id: string; version?: string | null } | null;
  rawReplayPayload?: unknown;
  viewerUserId?: string;
  requireLiveAuthorization?: boolean;
  deliveryId?: string;
  snapshotId?: string;
  plannedContextTrace?: ContextTracePlanned | null;
}

export interface InvocationAttemptDraft {
  delivery: InvocationDelivery;
  snapshot: InvocationSnapshotSafe;
}

/**
 * What a live Delivery gate decided beyond refusing: the egress destination its content was authorized for
 * (`internal_process`, `local_provider` or `external_provider`). Recorded on the Delivery row so a launch's
 * lease can be held to it (`preparedDeliveryDestination`).
 */
export interface InvocationDeliveryAuthorization {
  egress_destination: "internal_process" | "local_provider" | "external_provider";
}

export interface InvocationDeliveryAuthorizer {
  /** Revalidate and lock mutable delivery authorities through the attempt transaction. */
  authorize(db: Queryable, input: InvocationAttemptInput, control: ExecutionControlSnapshot): Promise<InvocationDeliveryAuthorization | void>;
}

export class InvocationSnapshotService {
  constructor(
    private readonly db: Queryable,
    private readonly sealedCipher?: SealedPayloadCipher,
    private readonly deliveryAuthorizer?: InvocationDeliveryAuthorizer,
    private readonly continuity?: Pick<RuntimeContextContinuityService, "finalizeInvocationInTransaction">,
  ) {}

  async createAttempt(input: InvocationAttemptInput): Promise<InvocationAttemptDraft> {
    return withQueryableTransaction(this.db, async (db) => {
      const controlResult = await db.query<{ snapshot_json: unknown }>(
        `SELECT snapshot_json FROM execution_control_snapshots
          WHERE id=$1 AND space_id=$2 FOR SHARE`,
        [input.control.id, input.spaceId],
      );
      if (!controlResult.rows[0]) throw new HttpError(404, "Execution Control Snapshot not found");
      const control = protocol.ExecutionControlSnapshotSchema.parse(controlResult.rows[0].snapshot_json);
      if (stableJson(control) !== stableJson(input.control)) {
        throw new HttpError(409, "Execution Control Snapshot does not match persisted authority");
      }
      if (input.requireLiveAuthorization && !this.deliveryAuthorizer) {
        throw new Error("Live Invocation Delivery authorization is unavailable");
      }
      const authorization = await this.deliveryAuthorizer?.authorize(db, input, control);
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `invocation-delivery:${input.spaceId}:${input.invocationId}`,
      ]);
      const attemptResult = await db.query<{ next_attempt: number }>(
        `SELECT COALESCE(max(attempt), 0) + 1 AS next_attempt
           FROM invocation_snapshots
          WHERE space_id=$1 AND invocation_id=$2`,
        [input.spaceId, input.invocationId],
      );
      const attempt = Number(attemptResult.rows[0]?.next_attempt ?? 1);
      const deliveryId = input.deliveryId ?? randomUUID();
      const snapshotId = input.snapshotId ?? randomUUID();
      const delivery = await renderManagedDelivery({
        envelope: input.envelope,
        control,
        invocationId: input.invocationId,
        attempt,
        runtimeKey: input.runtimeKey,
        providerId: input.providerId,
        model: input.model,
        usageSourceId: input.usageSourceId,
        deliveryId,
        snapshotId,
      });
      const parsedDelivery = protocol.InvocationDeliverySchema.parse(delivery);
      await new ContextWindowReconciliationRepository(db).recordPlan({
        spaceId: input.spaceId,
        invocationId: input.invocationId,
        deliveryId,
        plan: input.envelope.window_plan,
      });
      // Which Project documents this Delivery gives, for what a resumed session holds and whether it still may.
      const workDocsItem = acceptedItems(input.envelope).find((item) => item.source_ref.type === WORK_DOCS_CONTEXT_TYPE);
      const workDocs = workDocsItem ? workDocsDelivery(workDocsItem.payload) : null;
      const now = new Date().toISOString();
      const snapshot = protocol.InvocationSnapshotSafeSchema.parse({
        id: snapshotId,
        invocation_id: input.invocationId,
        delivery_id: deliveryId,
        attempt,
        space_id: input.spaceId,
        actor: control.actor,
        project_id: control.project_id,
        project_folder_id: control.project_folder_id,
        agent_id: control.agent_id,
        work_context_scope_id: control.work_context_scope_id,
        runtime_session_binding_ref: input.runtimeSessionBindingRef ?? null,
        control_ref: parsedDelivery.control_ref,
        setup_ref: input.envelope.setup_ref,
        governing_policy_version_refs: control.governing_policy_version_refs,
        audit_refs: parsedDelivery.audit_refs,
        source_refs: acceptedSourceRefs(input.envelope),
        included_item_hashes: acceptedItems(input.envelope).map(hashValue),
        dropped_items: input.envelope.window_plan.decisions.filter((decision) => decision.decision !== "included"),
        budget: input.envelope.window_plan,
        renderer_version: parsedDelivery.renderer_version,
        planned_tokens: input.envelope.window_plan.planned_prompt_tokens,
        actual_tokens: null,
        delivered_at: null,
        acknowledgement: null,
        checkpoint_cursor: null,
        capture_status: "partial",
        error_code: null,
        created_at: now,
      });
      await db.query(
        `INSERT INTO invocation_deliveries (
           id,space_id,invocation_id,attempt,execution_control_snapshot_id,
           runtime_key,provider_id,renderer_version,delivery_metadata_json,created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
        [deliveryId, input.spaceId, input.invocationId, attempt, control.id,
          input.runtimeKey, input.providerId, parsedDelivery.renderer_version,
          JSON.stringify({
            ...safeDeliveryMetadata(parsedDelivery),
            // The destination the gate authorized this content for; a launch's lease must not be wider.
            ...(authorization ? { egress_destination: authorization.egress_destination } : {}),
            ...(workDocs ? { project_work_docs: workDocs } : {}),
            ...(input.plannedContextTrace ? { context_trace: { planned: input.plannedContextTrace } } : {}),
          }), now],
      );
      await db.query(
        `INSERT INTO invocation_snapshots (
           id,space_id,invocation_id,delivery_id,attempt,safe_snapshot_json,status,created_at,updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,'draft',$7,$7)`,
        [snapshotId, input.spaceId, input.invocationId, deliveryId, attempt, JSON.stringify(snapshot), now],
      );
      const runAuthority = await db.query<RoomReplyAuthority & {
        instructed_by_user_id: string | null;
        visibility: ContentVisibility;
      }>(
        `SELECT r.instructed_by_user_id,r.visibility,m.id AS room_message_id,m.content AS room_message_content,
                CASE WHEN m.id IS NOT NULL AND project.id IS NOT NULL
                  AND r.model_override_json ? 'room_recipient_instruction_baseline_brief_id'
                  AND r.model_override_json->>'room_recipient_instruction_baseline_brief_id'
                      IS NOT DISTINCT FROM project.active_brief_version_id
                  AND (project.active_brief_version_id IS NULL OR brief.id IS NOT NULL)
                  THEN r.model_override_json->>'room_recipient_instruction_baseline_sha256' END AS prompt_hash,
                g.goal AS group_goal, version.id AS agent_version_id, version.system_prompt,
                brief.id AS brief_id, brief.version AS brief_version,
                to_jsonb(brief) || jsonb_build_object(
                  'confirmed_decisions', brief.confirmed_decisions_json, 'workspace_identity', brief.workspace_identity_json,
                  'workspace_boundary', brief.workspace_boundary_json, 'source_refs', brief.source_refs_json
                ) AS brief
           FROM runs r
           LEFT JOIN agent_run_groups g ON g.id=r.run_group_id AND g.space_id=r.space_id
             AND g.session_id=r.session_id AND g.project_id=r.project_id AND g.root_run_id=r.id
           LEFT JOIN rooms room ON room.id=g.room_id AND room.space_id=r.space_id AND room.project_id=$3
           LEFT JOIN sessions session ON session.id=r.session_id AND session.space_id=r.space_id
             AND session.room_id=room.id AND session.project_id=room.project_id
           LEFT JOIN messages m ON m.id=g.trigger_message_id AND m.id=r.model_override_json#>>'{chat_turn,user_message_id}'
             AND m.space_id=r.space_id AND m.session_id=session.id
             AND m.role='user' AND m.user_id=r.instructed_by_user_id
             AND r.visibility='selected_users' AND r.agent_id=$4
             AND r.model_override_json->>'execution_mode'='room_conversation.v1'
             AND (NOT r.model_override_json ? 'host_thread'
               OR r.model_override_json#>'{host_thread,fresh}'='true'::jsonb)
             AND r.model_override_json#>>'{host_thread,runtime_session_id}' IS NULL
             AND r.model_override_json#>>'{host_thread,handoff_candidate}' IS NULL
             AND r.model_override_json#>>'{host_thread,automatic_handoff}' IS NULL
           LEFT JOIN agents agent ON agent.id=r.agent_id AND agent.space_id=r.space_id
             AND agent.status='active' AND agent.access_level='full'
             AND (agent.visibility='space_shared' OR agent.owner_user_id=r.instructed_by_user_id)
             AND (agent.project_id IS NULL OR agent.project_id=room.project_id)
             AND (agent.access_project_id IS NULL OR agent.access_project_id=room.project_id)
           LEFT JOIN agent_versions version ON version.id=r.agent_version_id
             AND version.space_id=agent.space_id AND version.agent_id=agent.id
           LEFT JOIN projects project ON project.id=room.project_id AND project.space_id=r.space_id
             AND project.deleted_at IS NULL
           LEFT JOIN project_brief_versions brief ON brief.id=project.active_brief_version_id
             AND brief.id=$5 AND brief.version=$6 AND brief.project_id=project.id AND brief.space_id=r.space_id
             AND brief.status='published' AND brief.published_at IS NOT NULL
          WHERE r.id=$1 AND r.space_id=$2 FOR UPDATE OF r`,
        [input.invocationId, input.spaceId, control.project_id, control.agent_id,
          control.project_brief_ref?.id ?? null, control.project_brief_ref?.version ?? null],
      );
      const run = runAuthority.rows[0];
      if (!run) throw new HttpError(404, "Invocation Run not found while persisting context taint");
      const deliveredItems = acceptedItems(input.envelope);
      const hasRoomTurnProof = deliveredItems.some((item) => item.source_ref.type === "room_recipient_instruction"
        && isRoomTurnBaselineItem(item, input.invocationId, run))
        && deliveredItems.some((item) => item.source_ref.type === "message"
          && isRoomTurnBaselineItem(item, input.invocationId, run));
      await persistRunContextTaint(db, {
        runId: input.invocationId,
        spaceId: input.spaceId,
        instructingUserId: run.instructed_by_user_id,
        runVisibility: run.visibility,
        items: deliveredItems.map((item) => ({
          ownerUserId: item.owner_user_id,
          visibility: item.visibility,
          ...(isTurnFramingItem(item) ? { turnFraming: true as const } : {}),
          roomTurnBaseline: input.requireLiveAuthorization === true
            && item.owner_user_id === run.instructed_by_user_id
            && hasRoomTurnProof
            && isRoomTurnBaselineItem(item, input.invocationId, run),
          // The gate above proved everyone who reads the answer reads these documents in full.
          ...(item === workDocsItem ? { projectDocuments: input.requireLiveAuthorization === true && hasRoomTurnProof } : {}),
        })),
        personalMemoryGrantIds: deliveredItems.flatMap((item) =>
          item.source_ref.type === "personal_memory_grant" ? [item.source_ref.id] : []),
      });
      if (input.rawReplayPayload !== undefined) {
        await this.persistSealedPayload(db, input, control, snapshotId, now);
      }
      return { delivery: parsedDelivery, snapshot };
    });
  }

  async acknowledge(input: {
    spaceId: string;
    deliveryId: string;
    status: DeliveryAcknowledgement["status"];
    actualTokens?: number | null;
    adapterReceiptRef?: { type: string; id: string; version?: string | null } | null;
    errorCode?: string | null;
    actualContextTrace?: ContextTraceActual | null;
  }): Promise<InvocationSnapshotSafe> {
    return withQueryableTransaction(this.db, async (db) => {
      const result = await db.query<{
        id: string;
        safe_snapshot_json: unknown;
        status: string;
        acknowledgement_fingerprint: string | null;
        delivery_metadata_json: unknown;
        runtime_key: string;
      }>(
        `SELECT snapshot.id,snapshot.safe_snapshot_json,snapshot.status,
                snapshot.acknowledgement_fingerprint,delivery.delivery_metadata_json,
                delivery.runtime_key
           FROM invocation_snapshots snapshot
           JOIN invocation_deliveries delivery
             ON delivery.id=snapshot.delivery_id AND delivery.space_id=snapshot.space_id
          WHERE snapshot.space_id=$1 AND snapshot.delivery_id=$2
          FOR UPDATE OF snapshot,delivery`,
        [input.spaceId, input.deliveryId],
      );
      const row = result.rows[0];
      if (!row) throw new HttpError(404, "Invocation Snapshot not found");
      const current = protocol.InvocationSnapshotSafeSchema.parse(row.safe_snapshot_json);
      const acknowledgementFingerprint = hashValue({
        status: input.status,
        actualTokens: input.actualTokens ?? null,
        adapterReceiptRef: input.adapterReceiptRef ?? null,
        errorCode: input.errorCode ?? null,
      });
      if (row.status !== "draft") {
        if (row.acknowledgement_fingerprint === acknowledgementFingerprint) return current;
        throw new HttpError(409, "Invocation delivery already has a different acknowledgement");
      }
      const acknowledgedAt = new Date().toISOString();
      const acknowledgement: DeliveryAcknowledgement = {
        status: input.status,
        acknowledged_at: acknowledgedAt,
        adapter_receipt_ref: input.adapterReceiptRef ?? null,
      };
      const next = protocol.InvocationSnapshotSafeSchema.parse({
        ...current,
        actual_tokens: input.actualTokens ?? null,
        delivered_at: input.status === "accepted" ? acknowledgedAt : null,
        acknowledgement,
        // Adapter acceptance proves delivery, not continuity capture. Only a
        // committed terminal Context Event + Micro Checkpoint may mark this
        // snapshot complete.
        capture_status: "partial",
        error_code: input.errorCode ?? null,
      });
      await db.query(
        `UPDATE invocation_snapshots
            SET safe_snapshot_json=$3::jsonb,status=$4,acknowledgement_fingerprint=$5,updated_at=$6
          WHERE space_id=$1 AND delivery_id=$2`,
        [input.spaceId, input.deliveryId, JSON.stringify(next), input.status,
          acknowledgementFingerprint, acknowledgedAt],
      );
      const deliveryMeta = row.delivery_metadata_json && typeof row.delivery_metadata_json === "object"
        && !Array.isArray(row.delivery_metadata_json)
        ? row.delivery_metadata_json as Record<string, unknown>
        : {};
      const existingTrace = deliveryMeta.context_trace && typeof deliveryMeta.context_trace === "object"
        && !Array.isArray(deliveryMeta.context_trace)
        ? deliveryMeta.context_trace as Record<string, unknown>
        : null;
      const plannedStandingMode = (existingTrace?.planned as { project_context?: { standing_mode?: unknown } } | undefined)
        ?.project_context?.standing_mode;
      const derivedStandingSent = plannedStandingMode === "sent"
        ? true
        : plannedStandingMode === "held_in_resumed_session"
          ? false
          : null;
      const rawActualTrace = input.actualContextTrace
        ?? (existingTrace
          ? fallbackActualContextTrace({
              runtimeKey: row.runtime_key,
              deliveryStatus: input.status,
              errorCode: input.errorCode ?? null,
            })
          : null);
      const actualTrace = rawActualTrace && rawActualTrace.standing_items_sent === null && derivedStandingSent !== null
        ? { ...rawActualTrace, standing_items_sent: derivedStandingSent }
        : rawActualTrace;
      if (actualTrace) {
        await db.query(
          `UPDATE invocation_deliveries
              SET delivery_metadata_json = jsonb_set(
                delivery_metadata_json,
                '{context_trace}',
                COALESCE(delivery_metadata_json->'context_trace', '{}'::jsonb) || jsonb_build_object('actual', $3::jsonb),
                true
              )
            WHERE space_id=$1 AND id=$2`,
          [input.spaceId, input.deliveryId, JSON.stringify(actualTrace)],
        );
      }
      return next;
    });
  }

  async getSafe(spaceId: string, snapshotId: string): Promise<InvocationSnapshotSafe | null> {
    const result = await this.db.query<{ safe_snapshot_json: unknown }>(
      `SELECT safe_snapshot_json FROM invocation_snapshots WHERE space_id=$1 AND id=$2`,
      [spaceId, snapshotId],
    );
    if (!result.rows[0]) return null;
    return protocol.InvocationSnapshotSafeSchema.parse(result.rows[0].safe_snapshot_json);
  }

  /**
   * The safe snapshots of several invocations, read in one query. The answer is a reader: an invocation's snapshots
   * are validated when they are asked for, so one that cannot be read fails for its own invocation only.
   */
  async safeSnapshotsFor(
    spaceId: string,
    invocationIds: readonly string[],
  ): Promise<(invocationId: string) => InvocationSnapshotSafe[]> {
    const { rows } = invocationIds.length === 0 ? { rows: [] } : await this.db.query<{ invocation_id: string; safe_snapshot_json: unknown }>(
      `SELECT invocation_id, safe_snapshot_json
         FROM invocation_snapshots
        WHERE space_id=$1 AND invocation_id = ANY($2::varchar[])
        ORDER BY attempt ASC, created_at ASC, id ASC`,
      [spaceId, invocationIds],
    );
    return (invocationId) => rows.filter((row) => row.invocation_id === invocationId)
      .map((row) => protocol.InvocationSnapshotSafeSchema.parse(row.safe_snapshot_json));
  }

  async finalize(input: {
    spaceId: string;
    invocationId: string;
    deliveryId: string;
    errorCode?: string | null;
  }): Promise<InvocationSnapshotSafe> {
    return withQueryableTransaction(this.db, async (db) => {
      const result = await db.query<{
        safe_snapshot_json: unknown;
        status: string;
        finalization_fingerprint: string | null;
      }>(
        `SELECT safe_snapshot_json,status,finalization_fingerprint FROM invocation_snapshots
          WHERE space_id=$1 AND invocation_id=$2 AND delivery_id=$3 FOR UPDATE`,
        [input.spaceId, input.invocationId, input.deliveryId],
      );
      const row = result.rows[0];
      if (!row) throw new HttpError(404, "Invocation Snapshot not found");
      const current = protocol.InvocationSnapshotSafeSchema.parse(row.safe_snapshot_json);
      const requestedError = input.errorCode ?? current.error_code;
      const finalizationFingerprint = hashValue({ errorCode: requestedError });
      if (row.status === "draft") {
        throw new HttpError(409, "Invocation delivery must be acknowledged before finalization");
      }
      if (row.status === "finalized") {
        if (row.finalization_fingerprint === finalizationFingerprint) return current;
        throw new HttpError(409, "Invocation delivery already has a different finalization");
      }
      if (current.error_code !== null && input.errorCode !== undefined
        && input.errorCode !== null && current.error_code !== input.errorCode) {
        throw new HttpError(409, "Finalization cannot replace the acknowledged error");
      }
      const checkpoint = this.continuity
        ? await this.continuity.finalizeInvocationInTransaction(db, {
            spaceId: input.spaceId,
            invocationId: input.invocationId,
            snapshotId: current.id,
          })
        : null;
      const next = protocol.InvocationSnapshotSafeSchema.parse({
        ...current,
        checkpoint_cursor: checkpoint?.checkpoint_cursor ?? current.checkpoint_cursor,
        capture_status: checkpoint?.capture_status ?? current.capture_status,
        error_code: requestedError,
      });
      await db.query(
        `UPDATE invocation_snapshots
            SET safe_snapshot_json=$4::jsonb,status='finalized',finalization_fingerprint=$5,updated_at=$6
          WHERE space_id=$1 AND invocation_id=$2 AND delivery_id=$3`,
        [input.spaceId, input.invocationId, input.deliveryId, JSON.stringify(next),
          finalizationFingerprint, new Date().toISOString()],
      );
      return next;
    });
  }

  private async persistSealedPayload(
    db: Queryable,
    input: InvocationAttemptInput,
    control: ExecutionControlSnapshot,
    snapshotId: string,
    now: string,
  ): Promise<void> {
    const retention = control.persistence.sealed_payload_retention_seconds;
    if (retention <= 0) throw new Error("Execution controls prohibit Sealed Payload persistence");
    if (!this.sealedCipher) throw new Error("Sealed Payload encryption is unavailable");
    const plaintext = input.rawReplayPayload;
    const deadline = new Date(Date.parse(now) + retention * 1000).toISOString();
    const payloadId = randomUUID();
    const encrypted = this.sealedCipher.encrypt(plaintext, {
      spaceId: input.spaceId,
      snapshotId,
      payloadId,
      retentionDeadline: deadline,
    });
    await db.query(
      `INSERT INTO sealed_invocation_payloads (
         id,space_id,invocation_snapshot_id,encrypted_payload,payload_hash,retention_deadline,created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [payloadId, input.spaceId, snapshotId, encrypted, hashValue(plaintext), deadline, now],
    );
  }
}

export interface SealedPayloadReadAuthorizer {
  /** Revalidate and lock the authoritative permission rows through this transaction. */
  authorize(
    db: Queryable,
    input: { spaceId: string; snapshotId: string; viewerUserId: string },
  ): Promise<boolean>;
}

export class SealedPayloadService {
  constructor(
    private readonly db: Queryable,
    private readonly cipher: SealedPayloadCipher,
    private readonly authorizer: SealedPayloadReadAuthorizer,
  ) {}

  async read(input: {
    spaceId: string;
    snapshotId: string;
    viewerUserId: string;
    reason: string;
  }): Promise<unknown> {
    const reason = input.reason.trim();
    if (!reason || reason.length > 512) throw new HttpError(422, "Sealed Payload read reason must be 1-512 characters");
    const readResult = await withQueryableTransaction(this.db, async (db): Promise<
      { status: "expired" } | { status: "available"; payload: unknown }
    > => {
      const result = await db.query<{
        id: string;
        encrypted_payload: string | null;
        payload_hash: string;
        retention_deadline: string;
        deleted_at: string | null;
      }>(
        `SELECT id,encrypted_payload,payload_hash,retention_deadline,deleted_at
           FROM sealed_invocation_payloads
          WHERE space_id=$1 AND invocation_snapshot_id=$2 FOR UPDATE`,
        [input.spaceId, input.snapshotId],
      );
      const row = result.rows[0];
      if (!row) throw new HttpError(404, "Sealed Payload not found");
      const allowed = await this.authorizer.authorize(db, input);
      if (!allowed) throw new HttpError(403, "Dedicated Sealed Payload read permission required");
      if (row.deleted_at || !row.encrypted_payload) throw new HttpError(410, "Sealed Payload was deleted");
      const retentionDeadline = timestampIso(row.retention_deadline);
      if (Date.parse(retentionDeadline) <= Date.now()) {
        await deleteSealedRow(db, row.id);
        return { status: "expired" };
      }
      const payload = this.cipher.decrypt(row.encrypted_payload, {
        spaceId: input.spaceId,
        snapshotId: input.snapshotId,
        payloadId: row.id,
        retentionDeadline,
      });
      if (hashValue(payload) !== row.payload_hash) throw new Error("Sealed Payload integrity check failed");
      await db.query(
        `INSERT INTO sealed_invocation_payload_access_audits (
           id,space_id,sealed_payload_id,viewer_user_id,reason,accessed_at
         ) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), input.spaceId, row.id, input.viewerUserId, reason, new Date().toISOString()],
      );
      return { status: "available", payload };
    });
    if (readResult.status === "expired") throw new HttpError(410, "Sealed Payload retention expired");
    return readResult.payload;
  }

  async deleteExpired(now = new Date()): Promise<number> {
    const result = await this.db.query(
      `UPDATE sealed_invocation_payloads
          SET encrypted_payload=NULL,deleted_at=$1
        WHERE deleted_at IS NULL AND retention_deadline <= $1
        RETURNING id`,
      [now.toISOString()],
    );
    return result.rows.length;
  }
}

function timestampIso(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid Sealed Payload retention deadline");
  return date.toISOString();
}

interface RoomReplyAuthority {
  room_message_id: string | null;
  room_message_content: string | null;
  prompt_hash: string | null;
  group_goal: string | null;
  agent_version_id: string | null;
  system_prompt: string | null;
  brief_id: string | null;
  brief_version: string | null;
  brief: Record<string, unknown> | null;
}

/** Additional proof for Room reply egress, after live runtime-delivery authorization. */
/**
 * What the current message carried beside its text, as the acquisition recorded it from what dispatch delivers
 * (`loadConversationMessageContext`): input resources, and claimed images and file snapshots.
 */
const MESSAGE_ATTACHMENT_FIELDS = ["input_resource_ids", "attachment_part_ids"] as const;

/**
 * The turn's own framing (`TURN_FRAMING_SOURCE_TYPES`), acquired directly or as the conversation's continuity, never a
 * reference the person pinned or a retrieved item. A message that carries any delivered attachment is its sender's
 * content, not framing, and so is a message whose item cannot say (a field missing or malformed).
 */
function isTurnFramingItem(item: ContextItem): boolean {
  if (item.acquisition !== "direct" && item.acquisition !== "continuity") return false;
  if (!TURN_FRAMING_SOURCE_TYPES.has(item.source_ref.type)) return false;
  const revalidation = item.revalidation as Record<string, unknown>;
  if (MESSAGE_ATTACHMENT_FIELDS.some((field) => Array.isArray(revalidation[field]) && revalidation[field].length > 0)) return false;
  return item.source_ref.type !== "message" || messageCarriesNoAttachment(item);
}

function messageCarriesNoAttachment(item: ContextItem): boolean {
  const revalidation = item.revalidation as Record<string, unknown>;
  return MESSAGE_ATTACHMENT_FIELDS.every((field) => Array.isArray(revalidation[field]) && revalidation[field].length === 0);
}

function isRoomTurnBaselineItem(item: ContextItem, runId: string, room: RoomReplyAuthority): boolean {
  if (!room.prompt_hash || !room.room_message_id || item.acquisition !== "direct") return false;
  const { type, id, version } = item.source_ref;
  const text = item.payload.text;
  if (typeof text !== "string") return false;
  switch (type) {
    case "run_group_agent_identity":
      return id === runId;
    case "room_recipient_instruction":
      return id === runId && room.prompt_hash === createHash("sha256").update(text).digest("hex");
    case "message":
      return id === room.room_message_id && text === room.room_message_content?.trim() && messageCarriesNoAttachment(item);
    case "run_instruction":
      return id === runId && text === room.group_goal?.trim();
    case "agent_version":
      return id === room.agent_version_id && version == null && text === room.system_prompt?.trim();
    case "project_brief_version": {
      if (id !== room.brief_id || version !== room.brief_version || !room.brief) return false;
      const projection = roomReplyBriefProjection(room.brief);
      return projection !== null && text === JSON.stringify(projection);
    }
    default:
      return false;
  }
}

function acceptedItems(envelope: RuntimeContextEnvelope) {
  const decisions = new Map(envelope.window_plan.decisions.map((decision) => [decision.item_id, decision.decision]));
  return envelope.items.filter((item) => decisions.get(item.id) !== "blocked");
}

function acceptedSourceRefs(envelope: RuntimeContextEnvelope) {
  return acceptedItems(envelope).map((item) => item.source_ref);
}

function safeDeliveryMetadata(delivery: InvocationDelivery): Record<string, unknown> {
  return {
    id: delivery.id,
    invocation_id: delivery.invocation_id,
    delivery_kind: delivery.delivery_kind,
    runtime_key: delivery.runtime_key,
    provider_id: delivery.provider_id,
    model: delivery.model,
    renderer_version: delivery.renderer_version,
    planned_items: delivery.planned_items,
    message_blocks: delivery.message_blocks.map((block) => ({
      semantic_role: block.semantic_role,
      source_item_ids: block.source_item_ids,
      content_hash: hashValue(block.content),
    })),
    control_ref: delivery.control_ref,
    sandbox_ref: delivery.sandbox_ref,
    tool_grant_refs: delivery.tool_grant_refs,
    output_contract_ref: delivery.output_contract_ref,
    expected_prompt_tokens: delivery.expected_prompt_tokens,
    context_estimate: delivery.context_estimate,
    max_output_tokens: delivery.max_output_tokens,
    snapshot_draft_ref: delivery.snapshot_draft_ref,
    audit_refs: delivery.audit_refs,
  };
}

function hashValue(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

/** Key-order independent JSON text, so a value read back from jsonb compares equal. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}




async function deleteSealedRow(db: Queryable, id: string): Promise<void> {
  await db.query(
    `UPDATE sealed_invocation_payloads SET encrypted_payload=NULL,deleted_at=$2 WHERE id=$1 AND deleted_at IS NULL`,
    [id, new Date().toISOString()],
  );
}
