import { randomUUID } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { HttpError, withQueryableTransaction } from "../routeUtils/common.js";
import { PgSchedulerTaskStore, type SchedulerTaskRow } from "../scheduler/taskStore.js";
import { assertProjectWriter, canWriteProject, lockActiveProjectForMutation } from "../projects/access.js";
import { canReadAgent } from "../agents/agentAccess.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";
import { computeNextRunAt, computeNextRunAtOrNull, describeScheduleConfig } from "./schedule.js";
import { assertMayLeaveProject, automationManageSql, canManageAutomation, normalizeManagerUserIds } from "./sharedAuthority.js";
import type { AutomationTargetType } from "@rainver/protocol";

export interface AutomationRow {
  id: string;
  space_id: string;
  /** The responsible person an unattended fire runs under (ADR 0003 §5). */
  owner_user_id: string;
  /** Provenance only; null on rows recorded before it was kept. */
  created_by_user_id?: string | null;
  /** Explicit restriction of a Project-bound Automation's managers; null = every Project writer. */
  manager_user_ids?: string[] | null;
  /** Whether the reader may manage it (`automationManageSql`); only on reads for a person. */
  can_manage?: boolean;
  agent_id: string;
  project_folder_id: string | null;
  project_id: string | null;
  /**
   * `full`: the caller may read the Automation. `ops`: a Space owner/admin
   * who may only pause or archive it; the content fields are withheld
   * (`automationOpsView`).
   */
  access?: "full" | "ops";
  name: string | null;
  description: string | null;
  trigger_type: string;
  status: string;
  preflight_snapshot_json: Record<string, unknown> | null;
  config_json: Record<string, unknown> | null;
  next_run_at: string | null;
  last_fired_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationRepositoryPort {
  get(spaceId: string, automationId: string, options?: AutomationReadOptions): Promise<AutomationRow | null>;
  list(spaceId: string, filters?: { projectId?: string | null } & AutomationReadOptions): Promise<AutomationRow[]>;
  getMembershipRole(spaceId: string, userId: string): Promise<string | null>;
  getAgentPreflight(spaceId: string, agentId: string): Promise<{
    status: string;
    current_version_id: string | null;
    version_id: string | null;
  } | null>;
  assertProjectWriter(spaceId: string, projectId: string, userId: string): Promise<void>;
  canReadAgent(spaceId: string, userId: string, agentId: string): Promise<boolean>;
  canWriteProject(spaceId: string, projectId: string, userId: string): Promise<boolean>;
  /** `canManageAutomation`, read live on this repository's connection. */
  canManage(row: AutomationRow, userId: string): Promise<boolean>;
  /** `normalizeManagerUserIds` on this repository's connection. */
  normalizeManagers(input: { spaceId: string; projectId: string | null; actorUserId: string; managerUserIds: unknown; existing?: string[] | null }): Promise<string[] | null>;
  /** `assertMayLeaveProject` on this repository's connection. */
  assertMayLeaveProject(row: AutomationRow, actorUserId: string): Promise<void>;
  projectInSpace(spaceId: string, projectId: string): Promise<boolean>;
  create(input: {
    spaceId: string;
    ownerUserId: string;
    managerUserIds?: string[] | null;
    name: string;
    description?: string | null;
    agentId: string;
    projectFolderId?: string | null;
    projectId?: string | null;
    triggerType: string;
    configJson: Record<string, unknown>;
    preflightSnapshot: Record<string, unknown>;
  }): Promise<AutomationRow>;
  update(
    spaceId: string,
    automationId: string,
    patch: {
      name?: string;
      description?: string | null;
      status?: string;
      config_json?: Record<string, unknown>;
      project_id?: string | null;
      trigger_type?: string;
      owner_user_id?: string;
      manager_user_ids?: string[] | null;
      actor_user_id?: string;
    },
  ): Promise<AutomationRow>;
  upsertAutonomyAutomation(input: {
    spaceId: string;
    ownerUserId: string;
    agentId: string;
    name: string;
    configJson: Record<string, unknown>;
    preflightSnapshot: Record<string, unknown>;
  }): Promise<AutomationRow>;
  listDue(nowIso: string): Promise<AutomationRow[]>;
  advanceSchedule(automation: AutomationRow): Promise<boolean>;
  recordFire(spaceId: string, automationId: string): Promise<void>;
  hasActiveGrant(spaceId: string, automationId: string): Promise<boolean>;
  createAutomationRun(input: {
    automationId: string;
    targetType: AutomationTargetType;
    runId: string | null;
    workflowExecutionId?: string | null;
    triggeredByUserId: string;
    triggerType: string;
    preflightSnapshot: Record<string, unknown>;
    triggerContext?: Record<string, unknown> | null;
  }): Promise<string>;
  completeNativeAutomationRun(input: {
    automationRunId: string;
    status: "succeeded" | "degraded" | "failed" | "skipped";
    result?: Record<string, unknown> | null;
    error?: Record<string, unknown> | null;
  }): Promise<void>;
}

const AUTOMATION_COLUMNS = `
  id, space_id, owner_user_id, created_by_user_id, manager_user_ids, agent_id, project_folder_id, project_id, name, description,
  trigger_type, status, preflight_snapshot_json, config_json, created_at, updated_at
`;
const AUTOMATION_SCHEDULER_TASK_TYPE = "automation";

export interface AutomationReadOptions {
  /** Only Automations this person may read; absent for internal callers. */
  readableBy?: string;
  /**
   * Also return, as an operations view, the Automations this Space
   * owner/admin may stop but not read: status and schedule only, no prompt,
   * configuration or results (`access: "ops"`). Nothing for anyone else.
   */
  includeOpsView?: boolean;
}

/**
 * Who may read an Automation through the public routes.
 *
 * A personal (non-Project) Automation is its owner's content: its prompt,
 * configuration and results are read by the owner alone. A Project-bound one
 * is read by a reader of its Project — `project_id` is not a read grant. An
 * `autonomous_tick` is likewise its owner's. A Space owner/admin reads none
 * of another member's personal Automations; what they get is the separate
 * operations view (`automationOpsSql`), enough to pause or archive one.
 */
function automationReadableSql(alias: string, userParam: string): string {
  return `(
    CASE WHEN ${alias}.project_id IS NULL
         THEN ${alias}.owner_user_id = ${userParam}
         ELSE ${projectReadAccessSql(`${alias}.space_id`, `${alias}.project_id`, userParam)}
    END
  )`;
}

/** A Space owner's or admin's stop-loss reach: every Automation of the Space. */
function automationOpsSql(alias: string, userParam: string): string {
  return `EXISTS (
    SELECT 1 FROM space_memberships automation_admin
     WHERE automation_admin.space_id = ${alias}.space_id
       AND automation_admin.user_id = ${userParam}
       AND automation_admin.status = 'active'
       AND automation_admin.role IN ('owner', 'admin')
  )`;
}

/**
 * The operations view of an Automation someone may stop but not read: its
 * identity, owner, target, status and schedule, and none of its content —
 * no name, description, prompt, configuration, preflight or results.
 */
export function automationOpsView(row: AutomationRow): AutomationRow {
  return {
    ...row,
    access: "ops",
    can_manage: false,
    manager_user_ids: null,
    name: null,
    description: null,
    preflight_snapshot_json: null,
    config_json: { target_type: row.config_json?.target_type ?? null },
  };
}

export class PgAutomationRepository implements AutomationRepositoryPort {
  private readonly schedulerTaskStore: PgSchedulerTaskStore;

  constructor(private readonly db: Queryable) {
    this.schedulerTaskStore = new PgSchedulerTaskStore(db);
  }

  async list(
    spaceId: string,
    filters: { projectId?: string | null } & AutomationReadOptions = {},
  ): Promise<AutomationRow[]> {
    const params: unknown[] = [spaceId];
    const where = ["space_id = $1"];
    if (filters.projectId !== undefined) {
      params.push(filters.projectId);
      where.push(`project_id IS NOT DISTINCT FROM $${params.length}`);
    }
    let readableParam: string | null = null;
    if (filters.readableBy !== undefined) {
      params.push(filters.readableBy);
      readableParam = `$${params.length}`;
      where.push(filters.includeOpsView
        ? `(${automationReadableSql("automations", readableParam)} OR ${automationOpsSql("automations", readableParam)})`
        : automationReadableSql("automations", readableParam));
    }
    const result = await this.db.query<AutomationRow & { readable?: boolean }>(
      `SELECT ${AUTOMATION_COLUMNS}${readableParam ? `, ${automationReadableSql("automations", readableParam)} AS readable, ${automationManageSql("automations", readableParam)} AS can_manage` : ""}
         FROM automations
        WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC`,
      params,
    );
    const tasks = await this.schedulerTaskStore.getByKeys(
      AUTOMATION_SCHEDULER_TASK_TYPE,
      result.rows.map(row => automationSchedulerTaskKey(row.id)),
    );
    return result.rows.map(({ readable, ...row }) => {
      const withState = automationWithTask(row, tasks.get(automationSchedulerTaskKey(row.id)) ?? null);
      if (readableParam === null) return withState;
      return readable === false ? automationOpsView(withState) : { ...withState, access: "full" as const };
    });
  }

  async get(spaceId: string, automationId: string, options: AutomationReadOptions = {}): Promise<AutomationRow | null> {
    const readable = options.readableBy === undefined
      ? ""
      : options.includeOpsView
        ? `AND (${automationReadableSql("automations", "$3")} OR ${automationOpsSql("automations", "$3")})`
        : `AND ${automationReadableSql("automations", "$3")}`;
    const result = await this.db.query<AutomationRow & { readable?: boolean }>(
      `SELECT ${AUTOMATION_COLUMNS}${options.readableBy === undefined ? "" : `, ${automationReadableSql("automations", "$3")} AS readable, ${automationManageSql("automations", "$3")} AS can_manage`}
         FROM automations
        WHERE space_id = $1 AND id = $2 ${readable}`,
      options.readableBy === undefined ? [spaceId, automationId] : [spaceId, automationId, options.readableBy],
    );
    const { readable: isReadable, ...row } = result.rows[0] ?? {};
    if (!row.id) return null;
    const withState = await this.withScheduleState(row as AutomationRow);
    if (options.readableBy === undefined) return withState;
    return isReadable === false ? automationOpsView(withState) : { ...withState, access: "full" as const };
  }

  async getMembershipRole(spaceId: string, userId: string): Promise<string | null> {
    const result = await this.db.query<{ role: string }>(
      `SELECT role
         FROM space_memberships
        WHERE space_id = $1
          AND user_id = $2
          AND status = 'active'
        LIMIT 1`,
      [spaceId, userId],
    );
    return result.rows[0]?.role ?? null;
  }

  async getAgentPreflight(
    spaceId: string,
    agentId: string,
  ): Promise<{ status: string; current_version_id: string | null; version_id: string | null } | null> {
    const result = await this.db.query<{
      status: string;
      current_version_id: string | null;
      version_id: string | null;
    }>(
      `SELECT a.status,
              a.current_version_id,
              av.id AS version_id
         FROM agents a
         LEFT JOIN agent_versions av ON av.id = a.current_version_id AND av.space_id = a.space_id
        WHERE a.space_id = $1 AND a.id = $2
        LIMIT 1`,
      [spaceId, agentId],
    );
    return result.rows[0] ?? null;
  }

  async assertProjectWriter(spaceId: string, projectId: string, userId: string): Promise<void> {
    await assertProjectWriter(this.db, spaceId, projectId, userId);
  }

  async canReadAgent(spaceId: string, userId: string, agentId: string): Promise<boolean> {
    return canReadAgent(this.db, { spaceId, userId }, agentId);
  }

  async canWriteProject(spaceId: string, projectId: string, userId: string): Promise<boolean> {
    return canWriteProject(this.db, spaceId, projectId, userId);
  }

  async canManage(row: AutomationRow, userId: string): Promise<boolean> {
    return canManageAutomation(this.db, row, userId);
  }

  async normalizeManagers(input: { spaceId: string; projectId: string | null; actorUserId: string; managerUserIds: unknown; existing?: string[] | null }): Promise<string[] | null> {
    return normalizeManagerUserIds(this.db, input);
  }

  async assertMayLeaveProject(row: AutomationRow, actorUserId: string): Promise<void> {
    return assertMayLeaveProject(this.db, row, actorUserId);
  }

  async projectInSpace(spaceId: string, projectId: string): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `SELECT id
         FROM projects
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL
        LIMIT 1`,
      [spaceId, projectId],
    );
    return Boolean(result.rows[0]);
  }

  async create(input: {
    spaceId: string;
    ownerUserId: string;
    name: string;
    description?: string | null;
    agentId: string;
    projectFolderId?: string | null;
    projectId?: string | null;
    triggerType: string;
    configJson: Record<string, unknown>;
    preflightSnapshot: Record<string, unknown>;
  }): Promise<AutomationRow> {
    return withQueryableTransaction(this.db, (db) =>
      new PgAutomationRepository(db).createInCurrentUnit(input));
  }

  private async createInCurrentUnit(input: {
    spaceId: string;
    ownerUserId: string;
    managerUserIds?: string[] | null;
    name: string;
    description?: string | null;
    agentId: string;
    projectFolderId?: string | null;
    projectId?: string | null;
    triggerType: string;
    configJson: Record<string, unknown>;
    preflightSnapshot: Record<string, unknown>;
  }): Promise<AutomationRow> {
    if (input.projectId) await lockActiveProjectForMutation(this.db, input.spaceId, input.projectId);
    const id = randomUUID();
    const now = new Date().toISOString();
    const nextRunAt =
      input.triggerType === "schedule"
        ? computeNextRunAt(input.configJson).toISOString()
        : null;
    const result = await this.db.query<AutomationRow>(
      `INSERT INTO automations (
         id, space_id, owner_user_id, created_by_user_id, manager_user_ids, agent_id, project_folder_id, project_id, name, description,
         trigger_type, status, preflight_snapshot_json, config_json,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $3, $13::varchar[], $4, $5, $6, $7, $8,
         $9, 'active', $10::jsonb, $11::jsonb,
         $12, $12
       )
       RETURNING ${AUTOMATION_COLUMNS}`,
      [
        id,
        input.spaceId,
        input.ownerUserId,
        input.agentId,
        input.projectFolderId ?? null,
        input.projectId ?? null,
        input.name,
        input.description ?? null,
        input.triggerType,
        JSON.stringify(input.preflightSnapshot),
        JSON.stringify(input.configJson),
        now,
        input.projectId && input.managerUserIds?.length ? input.managerUserIds : null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Automation insert returned no row");
    const task = await this.upsertSchedulerTask({
      automation: row,
      nextRunAt,
      status: "active",
      updatedAt: now,
    });
    if (input.triggerType === "schedule") {
      await this.db.query(
        `INSERT INTO automation_credential_grants (
           id, space_id, automation_id, granted_by_user_id, status, created_at
         ) VALUES ($1, $2, $3, $4, 'active', $5)`,
        [randomUUID(), input.spaceId, id, input.ownerUserId, now],
      );
    }
    return automationWithTask(row, task);
  }

  async update(
    spaceId: string,
    automationId: string,
    patch: {
      name?: string;
      description?: string | null;
      status?: string;
      config_json?: Record<string, unknown>;
      project_id?: string | null;
      trigger_type?: string;
      owner_user_id?: string;
      manager_user_ids?: string[] | null;
      actor_user_id?: string;
    },
  ): Promise<AutomationRow> {
    return withQueryableTransaction(this.db, (db) =>
      new PgAutomationRepository(db).updateInCurrentUnit(spaceId, automationId, patch));
  }

  private async updateInCurrentUnit(
    spaceId: string,
    automationId: string,
    patch: {
      name?: string;
      description?: string | null;
      status?: string;
      config_json?: Record<string, unknown>;
      project_id?: string | null;
      trigger_type?: string;
      /** The new responsible person: a Project manager who changed what or when it runs takes it over. */
      owner_user_id?: string;
      manager_user_ids?: string[] | null;
      /** Who made the change, recorded on any grant it revokes. */
      actor_user_id?: string;
    },
  ): Promise<AutomationRow> {
    const existing = await this.get(spaceId, automationId);
    if (!existing) throw new HttpError(404, `Automation '${automationId}' not found`);
    const projectIds = [...new Set([existing.project_id, patch.project_id].filter((id): id is string => Boolean(id)))].sort();
    for (const projectId of projectIds) await lockActiveProjectForMutation(this.db, spaceId, projectId);
    const now = new Date().toISOString();
    const configJson = patch.config_json ?? existing.config_json;
    const triggerType = patch.trigger_type ?? existing.trigger_type;
    const actor = patch.actor_user_id ?? existing.owner_user_id;
    const responsible = patch.owner_user_id ?? existing.owner_user_id;
    const handover = responsible !== existing.owner_user_id;
    let nextRunAt = existing.next_run_at;
    let taskStatus = schedulerStatusFromAutomationStatus(patch.status ?? existing.status);
    // A reschedule in place: the next slot of the new rule from now. A slot already queued keeps its fire intent
    // (it compares the slot it consumed under this row's lock), so a change neither repeats nor drops a run.
    if (triggerType === "schedule" && (patch.config_json || patch.trigger_type)) {
      nextRunAt = computeNextRunAtOrNull(configJson)?.toISOString() ?? null;
    }
    if (patch.trigger_type === "manual" && existing.trigger_type !== "manual") {
      nextRunAt = null;
      await this.revokeGrants(spaceId, automationId, actor);
    }
    // A handover ends the previous responsible person's unattended-credential consent: nobody's schedule runs on
    // another person's grant. The new responsible person's own change is their consent when it stays scheduled.
    if (handover) await this.revokeGrants(spaceId, automationId, actor);
    if (triggerType === "schedule" && (handover || (patch.trigger_type === "schedule" && existing.trigger_type !== "schedule"))
      && (patch.status ?? existing.status) !== "archived") {
      // Making an Automation scheduled is, like creating a scheduled one, its responsible person's unattended-credential consent.
      await this.db.query(
        `INSERT INTO automation_credential_grants (id, space_id, automation_id, granted_by_user_id, status, created_at)
         SELECT $1::varchar, $2::varchar, $3::varchar, $4::varchar, 'active', $5::timestamptz
          WHERE NOT EXISTS (SELECT 1 FROM automation_credential_grants
                             WHERE space_id=$2 AND automation_id=$3 AND granted_by_user_id=$4 AND status='active')`,
        [randomUUID(), spaceId, automationId, responsible, new Date().toISOString()],
      );
    }
    if (patch.status === "archived") {
      nextRunAt = null;
      taskStatus = "archived";
      await this.revokeGrants(spaceId, automationId, actor);
    }
    if (patch.status === "paused") {
      nextRunAt = null;
      taskStatus = "paused";
    }
    if (patch.status === "active" && triggerType === "schedule") {
      nextRunAt = computeNextRunAtOrNull(configJson)?.toISOString() ?? null;
      taskStatus = "active";
    }
    const setProject = patch.project_id !== undefined;
    // A restriction names writers of one Project: moving or unbinding the Automation clears it.
    const projectMoved = setProject && patch.project_id !== existing.project_id;
    const setManagers = patch.manager_user_ids !== undefined || projectMoved;
    const managers = patch.manager_user_ids !== undefined ? patch.manager_user_ids : null;
    const result = await this.db.query<AutomationRow>(
      `UPDATE automations
          SET name = COALESCE($3, name),
              description = COALESCE($4, description),
              status = COALESCE($5, status),
              config_json = COALESCE($6::jsonb, config_json),
              project_id = CASE WHEN $8::boolean THEN $9 ELSE project_id END,
              trigger_type = COALESCE($10, trigger_type),
              owner_user_id = $11,
              manager_user_ids = CASE WHEN $12::boolean THEN $13::varchar[] ELSE manager_user_ids END,
              updated_at = $7
        WHERE space_id = $1 AND id = $2
        RETURNING ${AUTOMATION_COLUMNS}`,
      [
        spaceId,
        automationId,
        patch.name ?? null,
        patch.description ?? null,
        patch.status ?? null,
        patch.config_json ? JSON.stringify(patch.config_json) : null,
        now,
        setProject,
        setProject ? patch.project_id : null,
        patch.trigger_type ?? null,
        responsible,
        setManagers,
        managers && managers.length ? managers : null,
      ],
    );
    const row = result.rows[0]!;
    const task = await this.upsertSchedulerTask({
      automation: row,
      nextRunAt,
      status: taskStatus,
      updatedAt: now,
    });
    return automationWithTask(row, task);
  }

  /**
   * Self-service enable/reconfigure for the caller's own `autonomous_tick`
   * Automation: at most one per (space, owner). Find-then-act would race two
   * concurrent enable calls into two rows for the same owner, since there is
   * no unique index on (space_id, owner_user_id, target_type) — a
   * transaction-scoped advisory lock keyed on the same triple serializes
   * concurrent callers instead.
   */
  async upsertAutonomyAutomation(input: {
    spaceId: string;
    ownerUserId: string;
    agentId: string;
    name: string;
    configJson: Record<string, unknown>;
    preflightSnapshot: Record<string, unknown>;
  }): Promise<AutomationRow> {
    return withQueryableTransaction(this.db, (db) =>
      new PgAutomationRepository(db).upsertAutonomyAutomationInCurrentUnit(input));
  }

  private async upsertAutonomyAutomationInCurrentUnit(input: {
    spaceId: string;
    ownerUserId: string;
    agentId: string;
    name: string;
    configJson: Record<string, unknown>;
    preflightSnapshot: Record<string, unknown>;
  }): Promise<AutomationRow> {
    await this.db.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`autonomy-automation:${input.spaceId}:${input.ownerUserId}`],
    );
    const existing = await this.db.query<{ id: string }>(
      `SELECT id FROM automations
        WHERE space_id = $1 AND owner_user_id = $2
          AND config_json->>'target_type' = 'autonomous_tick'
          AND status != 'archived'
        LIMIT 1`,
      [input.spaceId, input.ownerUserId],
    );
    const nextRunAt = computeNextRunAt(input.configJson).toISOString();
    const now = new Date().toISOString();
    if (existing.rows[0]) {
      const result = await this.db.query<AutomationRow>(
        `UPDATE automations
            SET agent_id = $3, name = $4, status = 'active',
                config_json = $5::jsonb, preflight_snapshot_json = $6::jsonb,
                updated_at = $7
          WHERE space_id = $1 AND id = $2
          RETURNING ${AUTOMATION_COLUMNS}`,
        [
          input.spaceId,
          existing.rows[0].id,
          input.agentId,
          input.name,
          JSON.stringify(input.configJson),
          JSON.stringify(input.preflightSnapshot),
          now,
        ],
      );
      const row = result.rows[0]!;
      const task = await this.upsertSchedulerTask({
        automation: row,
        nextRunAt,
        status: "active",
        updatedAt: now,
      });
      return automationWithTask(row, task);
    }
    const id = randomUUID();
    const result = await this.db.query<AutomationRow>(
      `INSERT INTO automations (
         id, space_id, owner_user_id, created_by_user_id, agent_id, project_folder_id, project_id, name, description,
         trigger_type, status, preflight_snapshot_json, config_json,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $3, $4, NULL, NULL, $5, NULL,
         'schedule', 'active', $6::jsonb, $7::jsonb,
         $8, $8
       )
       RETURNING ${AUTOMATION_COLUMNS}`,
      [
        id,
        input.spaceId,
        input.ownerUserId,
        input.agentId,
        input.name,
        JSON.stringify(input.preflightSnapshot),
        JSON.stringify(input.configJson),
        now,
      ],
    );
    const row = result.rows[0]!;
    const task = await this.upsertSchedulerTask({
      automation: row,
      nextRunAt,
      status: "active",
      updatedAt: now,
    });
    // Matches createInCurrentUnit's rule: creating one's own schedule
    // Automation is itself the unattended-credential consent, so a brand-new
    // row grants immediately. A found existing row already has its original
    // grant (the lookup above excludes archived rows, whose grant would have
    // been revoked), so only the insert branch grants.
    await this.db.query(
      `INSERT INTO automation_credential_grants (
         id, space_id, automation_id, granted_by_user_id, status, created_at
       ) VALUES ($1, $2, $3, $4, 'active', $5)`,
      [randomUUID(), input.spaceId, id, input.ownerUserId, now],
    );
    return automationWithTask(row, task);
  }

  async listDue(nowIso: string): Promise<AutomationRow[]> {
    const tasks = await this.schedulerTaskStore.listDue(AUTOMATION_SCHEDULER_TASK_TYPE, nowIso);
    const due: AutomationRow[] = [];
    for (const task of tasks) {
      const row = await this.getBase(task.space_id ?? "", task.task_key);
      if (!row || row.trigger_type !== "schedule" || row.status !== "active") continue;
      // An archived or deleted Project's Automation is not due: its slot stays where it is (nothing is fired, refused or
      // alerted on every sweep), and an unarchived Project's next sweep decides it again (`assertWorkExecutes`).
      if (row.project_id && !(await this.db.query(
        `SELECT 1 FROM projects WHERE space_id=$1 AND id=$2 AND deleted_at IS NULL AND status='active'`, [row.space_id, row.project_id])).rows.length) continue;
      due.push(automationWithTask(row, task));
    }
    return due;
  }

  /**
   * Moves a fired schedule to its next slot. The caller's row was read before
   * the fire; a pause, archive or reschedule committed since then owns the
   * schedule state, so the row is read again under its lock and a schedule
   * that is no longer active is left exactly as that change wrote it.
   */
  async advanceSchedule(automation: AutomationRow): Promise<boolean> {
    return withQueryableTransaction(this.db, async (db) => {
      const locked = await db.query<{ status: string; config_json: Record<string, unknown> | null }>(
        `SELECT status, config_json FROM automations
          WHERE space_id = $1 AND id = $2 AND trigger_type = 'schedule'
            AND config_json IS NOT DISTINCT FROM $3::jsonb
            AND date_trunc('milliseconds', updated_at) = $4 FOR UPDATE`,
        [automation.space_id, automation.id, automation.config_json, automation.updated_at],
      );
      const current = locked.rows[0];
      if (!current || current.status !== "active") return false;
      // Only the slot the caller fired (or failed to fire) moves. A sweep that
      // already consumed it, or a reschedule, wrote a different slot under
      // this same lock; advancing again would skip or overwrite that slot.
      const repository = new PgAutomationRepository(db);
      const task = await repository.schedulerTaskStore.get(
        AUTOMATION_SCHEDULER_TASK_TYPE,
        automationSchedulerTaskKey(automation.id),
      );
      if (!automation.next_run_at || dateString(task?.next_run_at) !== automation.next_run_at) return false;
      const now = new Date().toISOString();
      let nextRunAt: string | null = null;
      try {
        // A single run has no next slot: its schedule stays active with nothing due, its history kept.
        nextRunAt = computeNextRunAtOrNull(current.config_json ?? {})?.toISOString() ?? null;
      } catch {
        nextRunAt = null;
      }
      await repository.upsertSchedulerTask({
        automation,
        nextRunAt,
        lastRunAt: now,
        status: "active",
        updatedAt: now,
      });
      return true;
    });
  }

  async recordFire(spaceId: string, automationId: string): Promise<void> {
    const now = new Date().toISOString();
    const automation = await this.get(spaceId, automationId);
    if (!automation) return;
    await this.upsertSchedulerTask({
      automation,
      nextRunAt: automation.next_run_at,
      lastRunAt: now,
      status: schedulerStatusFromAutomationStatus(automation.status),
      updatedAt: now,
    });
  }

  async hasActiveGrant(spaceId: string, automationId: string): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `SELECT id FROM automation_credential_grants
        WHERE space_id = $1 AND automation_id = $2 AND status = 'active'
        LIMIT 1`,
      [spaceId, automationId],
    );
    return Boolean(result.rows[0]);
  }

  async createAutomationRun(input: {
    automationId: string;
    targetType: AutomationTargetType;
    runId: string | null;
    workflowExecutionId?: string | null;
    triggeredByUserId: string;
    triggerType: string;
    preflightSnapshot: Record<string, unknown>;
    triggerContext?: Record<string, unknown> | null;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO automation_runs (
         id, automation_id, target_type, run_id, workflow_execution_id,
         native_status, native_started_at,
         triggered_by_user_id, trigger_type, preflight_snapshot_json,
         trigger_context_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)`,
      [
        id,
        input.automationId,
        input.targetType,
        input.runId,
        input.workflowExecutionId ?? null,
        input.runId === null ? "running" : null,
        input.runId === null ? now : null,
        input.triggeredByUserId,
        input.triggerType,
        JSON.stringify(input.preflightSnapshot),
        input.triggerContext ? JSON.stringify(input.triggerContext) : null,
        now,
      ],
    );
    const { automationRunStarted } = await import("./workRunRecords.js");
    await automationRunStarted(this.db, id);
    return id;
  }

  async completeNativeAutomationRun(input: {
    automationRunId: string;
    status: "succeeded" | "degraded" | "failed" | "skipped";
    result?: Record<string, unknown> | null;
    error?: Record<string, unknown> | null;
  }): Promise<void> {
    if ((input.status === "failed") !== Boolean(input.error)) {
      throw new Error("Native Automation failure status and error details must agree");
    }
    if (input.status !== "failed" && !input.result) {
      throw new Error("A successful native Automation outcome requires result details");
    }
    const updated = await this.db.query(
      `UPDATE automation_runs
          SET native_status=$2, native_result_json=$3::jsonb,
              native_error_json=$4::jsonb, native_ended_at=$5
        WHERE id=$1 AND run_id IS NULL AND native_status='running'`,
      [
        input.automationRunId,
        input.status,
        input.result ? JSON.stringify(input.result) : null,
        input.error ? JSON.stringify(input.error) : null,
        new Date().toISOString(),
      ],
    );
    if (updated.rowCount !== 1) {
      throw new Error(`Native Automation run '${input.automationRunId}' was not active`);
    }
    const { automationNativeRunFinished } = await import("./workRunRecords.js");
    await automationNativeRunFinished(this.db, input.automationRunId, input.status, input.result, input.error);
  }

  async listWorkflowExecutions(
    spaceId: string,
    automationId: string,
    options: AutomationReadOptions = {},
  ): Promise<Record<string, unknown>[]> {
    if (options.readableBy !== undefined && !(await this.get(spaceId, automationId, options))) {
      throw new HttpError(404, "Automation not found");
    }
    const result = await this.db.query<{
      id: string; automation_id: string; workflow_version_id: string; root_run_id: string | null;
      status: string; trigger_type: string; input_json: unknown; resolution_trace_json: unknown;
      created_at: string; started_at: string | null; ended_at: string | null;
      node_count: string; pending_node_count: string;
    }>(
      `SELECT e.id, e.automation_id, e.workflow_version_id, e.root_run_id, e.status,
              e.trigger_type, e.input_json, e.resolution_trace_json, e.created_at,
              e.started_at, e.ended_at, count(n.id)::text AS node_count,
              count(n.id) FILTER (WHERE n.status NOT IN ('done', 'failed', 'cancelled'))::text AS pending_node_count
         FROM workflow_executions e
         LEFT JOIN workflow_execution_nodes n ON n.execution_id = e.id AND n.space_id = e.space_id
        WHERE e.space_id = $1 AND e.automation_id = $2
        GROUP BY e.id ORDER BY e.created_at DESC`,
      [spaceId, automationId],
    );
    return result.rows.map((row) => ({
      workflow_execution_id: row.id,
      automation_id: row.automation_id,
      workflow_version_id: row.workflow_version_id,
      root_run_id: row.root_run_id,
      status: row.status,
      trigger_type: row.trigger_type,
      input_json: row.input_json,
      resolution_trace_json: row.resolution_trace_json,
      node_count: Number(row.node_count),
      pending_node_count: Number(row.pending_node_count),
      created_at: row.created_at,
      started_at: row.started_at,
      ended_at: row.ended_at,
    }));
  }

  private async revokeGrants(spaceId: string, automationId: string, actorUserId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.query(
      `UPDATE automation_credential_grants
          SET status = 'revoked',
              revoked_at = $3,
              revoked_by_user_id = $4
        WHERE space_id = $1
          AND automation_id = $2
          AND status = 'active'`,
      [spaceId, automationId, now, actorUserId],
    );
  }

  private async getBase(spaceId: string, automationId: string): Promise<AutomationRow | null> {
    if (!spaceId) return null;
    const result = await this.db.query<AutomationRow>(
      `SELECT ${AUTOMATION_COLUMNS}
         FROM automations
        WHERE space_id = $1 AND id = $2`,
      [spaceId, automationId],
    );
    return result.rows[0] ?? null;
  }

  private async withScheduleState(row: AutomationRow): Promise<AutomationRow> {
    const task = await this.schedulerTaskStore.get(
      AUTOMATION_SCHEDULER_TASK_TYPE,
      automationSchedulerTaskKey(row.id),
    );
    return automationWithTask(row, task);
  }

  private async upsertSchedulerTask(input: {
    automation: AutomationRow;
    nextRunAt: string | null;
    lastRunAt?: string | null;
    status: "active" | "paused" | "archived";
    updatedAt: string;
  }): Promise<SchedulerTaskRow> {
    const existing = await this.schedulerTaskStore.get(
      AUTOMATION_SCHEDULER_TASK_TYPE,
      automationSchedulerTaskKey(input.automation.id),
    );
    return this.schedulerTaskStore.upsert({
      taskType: AUTOMATION_SCHEDULER_TASK_TYPE,
      taskKey: automationSchedulerTaskKey(input.automation.id),
      scopeType: "space",
      scopeId: input.automation.space_id,
      spaceId: input.automation.space_id,
      userId: input.automation.owner_user_id,
      status: input.status,
      nextRunAt: input.status === "active" ? input.nextRunAt : null,
      lastRunAt: input.lastRunAt ?? null,
      stateJson: existing?.state_json ?? {},
      updatedAt: input.updatedAt,
    });
  }
}

function automationSchedulerTaskKey(automationId: string): string {
  return automationId;
}

function schedulerStatusFromAutomationStatus(status: string): "active" | "paused" | "archived" {
  if (status === "archived") return "archived";
  if (status === "paused") return "paused";
  return "active";
}

function automationWithTask(row: AutomationRow, task: SchedulerTaskRow | null): AutomationRow {
  return {
    ...row,
    next_run_at: dateString(task?.next_run_at),
    last_fired_at: dateString(task?.last_run_at),
  };
}

function dateString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function automationToOut(row: AutomationRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    access: row.access ?? "full",
    owner_user_id: row.owner_user_id,
    created_by_user_id: row.access === "ops" ? null : row.created_by_user_id ?? null,
    manager_user_ids: row.access === "ops" ? null : row.manager_user_ids ?? null,
    current_user_can_manage: row.access === "ops" ? false : row.can_manage ?? null,
    agent_id: row.agent_id,
    project_folder_id: row.project_folder_id,
    project_id: row.project_id,
    name: row.name,
    description: row.description,
    trigger_type: row.trigger_type,
    status: row.status,
    preflight_snapshot_json: row.preflight_snapshot_json,
    config_json: row.config_json,
    next_run_at: row.next_run_at,
    last_fired_at: row.last_fired_at,
    schedule_description: row.trigger_type === "schedule" ? describeScheduleConfig(row.config_json) : null,
    created_at: dateString(row.created_at),
    updated_at: dateString(row.updated_at),
  };
}
