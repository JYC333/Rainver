import { setMonitoringPausedLocked } from "./monitoring/lifecycle.js";
import { PgRoomRosterRepository } from "../rooms/rosterRepository.js";
import {ProjectManagementMutationError} from './managementErrors.js';
import {withRunTerminalOwner} from '../systemActions/operations/proposalTransitions.js';
import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import {
  HttpError,
  countFromRow,
  dateIso,
  objectValue,
  optionalObject,
  optionalString,
  page,
  requiredString,
  withQueryableTransaction,
  type Queryable,
  type SpaceUserIdentity,
} from "../routeUtils/common.js";
import { getDbPool } from "../../db/pool.js";
import { RetrievalProjectionService } from "../retrieval/index.js";
import { endProjectDataConsents } from "../plugins/dataGrantRepository.js";
import { assertProjectOwnerLevelForMutation, assertProjectWriter, canWriteProject, isProjectOwnerLevel, lockProjectAudienceForChange } from "./access.js";
import { accessibleProjectIds, canReadProject, assertProjectReadable } from "./access.js";
import { projectRetrievalRegistry } from "./retrievalAdapter.js";
import { isUniqueViolation } from "./projectOperationRepository.js";
import { contentReadSql, projectReadAccessSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { assertCanGrantRole } from "../access/roles.js";
import { projectFolderReadAccessSql } from "../projectFolders/access.js";
import { memorySensitivityReadSql } from "../memory/memorySensitivitySql.js";
import { PgRunRepository } from "../runs/repository.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { PgRoomRepository } from "../rooms/repository.js";
import { canonicalRunOutput } from "../runs/orchestrationResults.js";

interface ProjectRow {
  id: string;
  space_id: string;
  owner_user_id: string | null;
  name: string;
  description: string | null;
  status: string;
  current_focus: string | null;
  focus_area_id: string | null;
  settings_json: unknown;
  active_brief_version_id: string | null;
  created_at: unknown;
  updated_at: unknown;
  archived_at: unknown;
}

interface ProjectMemberRow {
  id: string;
  space_id: string;
  project_id: string;
  user_id: string;
  role: string;
  status: string;
  created_at: unknown;
  updated_at: unknown;
}

interface ProjectPublicSummaryContentRow {
  id: string;
  space_id: string;
  project_id: string;
  project_name: string;
  summary_text: string;
  topics_json: unknown;
  highlights_json: unknown;
  source_refs_json: unknown;
  redaction_version: string;
}

interface ProjectPublicSummaryDraftRow extends ProjectPublicSummaryContentRow {
  draft_version: number | string;
  updated_by_user_id: string | null;
  generated_by_run_id: string | null;
  created_at: unknown;
  updated_at: unknown;
}

interface ProjectPublicSummaryPublicationRow extends ProjectPublicSummaryContentRow {
  source_draft_version: number | string;
  published_by_user_id: string | null;
  published_at: unknown;
}

const PROJECT_COLUMNS = `
  id, space_id, owner_user_id, name, description, status, current_focus,
  focus_area_id, settings_json, active_brief_version_id,
  created_at, updated_at, archived_at
`;

const PUBLIC_SUMMARY_DRAFT_COLUMNS = `
  ps.id, ps.space_id, ps.project_id, p.name AS project_name, ps.summary_text,
  ps.topics_json, ps.highlights_json, ps.source_refs_json, ps.redaction_version,
  ps.draft_version, ps.updated_by_user_id, ps.generated_by_run_id,
  ps.created_at, ps.updated_at
`;
const PUBLIC_SUMMARY_PUBLICATION_COLUMNS = `
  pub.id, pub.space_id, pub.project_id, p.name AS project_name, pub.summary_text,
  pub.topics_json, pub.highlights_json, pub.source_refs_json, pub.redaction_version,
  pub.source_draft_version, pub.published_by_user_id, pub.published_at
`;
const PUBLIC_SUMMARY_REDACTION_VERSION = "project_public_summary.v1";
const PUBLIC_SUMMARY_MAX_CHARS = 4000;

const MEMBER_COLUMNS = `id, space_id, project_id, user_id, role, status, created_at, updated_at`;
/** Project member roles, lowest first. */
const PROJECT_ROLE_LADDER: readonly string[] = ["viewer", "member", "owner"];

export class PgProjectRepository {
  constructor(private readonly db: Queryable) {}

  static fromConfig(config: ServerConfig): PgProjectRepository {
    if (!config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    return new PgProjectRepository(getDbPool(config.databaseUrl));
  }

  async list(
    identity: SpaceUserIdentity,
    filters: { status?: string | null; limit: number; offset: number },
  ): Promise<Record<string, unknown>> {
    const writable = await this.loadWritableContext(identity.spaceId, identity.userId);
    const params: unknown[] = [identity.spaceId];
    const clauses = ["space_id = $1", "deleted_at IS NULL"];
    // Filter before counting and paginating: a Space membership alone does
    // not put another person's Project in this user's list. Space admins
    // retain the metadata entry from which they manage Project membership.
    if (!writable.spaceAdmin) {
      params.push(identity.userId);
      clauses.push(projectReadAccessSql("projects.space_id", "projects.id", "$2"));
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }
    const total = await this.db.query<{ total: string | number }>(
      `SELECT count(id)::text AS total FROM projects WHERE ${clauses.join(" AND ")}`,
      params,
    );
    const rows = await this.db.query<ProjectRow>(
      `SELECT ${PROJECT_COLUMNS}
         FROM projects
        WHERE ${clauses.join(" AND ")}
        ORDER BY updated_at DESC, created_at DESC, id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset],
    );
    const readable = await accessibleProjectIds(this.db, identity.spaceId, identity.userId, rows.rows.map(row => row.id));
    const items = rows.rows.map((row) =>
      projectToOut(
        row,
        canSeeSettings(writable, identity.userId, row),
        canApproveProjectContext(writable, identity.userId, row),
        readable.has(row.id),
        grantableMemberRole(writable.spaceRole, identity.userId, row),
      ),
    );
    return page(items, countFromRow(total.rows[0]), filters.limit, filters.offset);
  }

  // Creation presets nothing about shape: a Project has no type field (ADR
  // 0019) — what kind of work it is shows in its goal and in what it comes to
  // hold. Sources are bound from the Project's Sources Area afterwards, never
  // here.
  async create(identity: SpaceUserIdentity, body: Record<string, unknown>, setup?: 'phd_application'): Promise<Record<string, unknown>> {
    const name = requiredString(body.name, "name");
    const now = new Date().toISOString();
    const projectId = randomUUID();
    const settings = {...optionalObject(body.settings_json)};
    delete settings.overview_template;
    if (setup) settings.overview_template = setup;
    return withQueryableTransaction(this.db, async (db) => {
      const result = await db.query<ProjectRow>(
        `INSERT INTO projects (
           id, space_id, owner_user_id, name, description, status, current_focus,
           settings_json,
           created_at, updated_at, archived_at, deleted_at
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7::jsonb, $8, $8, NULL, NULL)
         RETURNING ${PROJECT_COLUMNS}`,
        [
          projectId,
          identity.spaceId,
          identity.userId,
          name,
          optionalString(body.description),
          optionalString(body.current_focus),
          JSON.stringify(settings),
          now,
        ],
      ).catch(rethrowActiveNameConflict);
      const briefId = randomUUID();
      await db.query(
        `INSERT INTO project_brief_versions
          (id,space_id,project_id,version,goal,scope_included,scope_excluded,success_definition,constraints,assumptions,
           project_status,current_focus,confirmed_decisions_json,workspace_identity_json,workspace_boundary_json,
           source_refs_json,status,reviewed_by_user_id,reviewed_at,published_by_user_id,published_at,created_by_user_id,created_at)
         VALUES ($1,$2,$3,'v1',$4,$5,$6,$7,$8,$9,'active',$10,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,
                 '[]'::jsonb,'published',$11,$12,$11,$12,$11,$12)`,
        [
          briefId,
          identity.spaceId,
          projectId,
          optionalString(body.goal),
          optionalString(body.scope_included),
          optionalString(body.scope_excluded),
          optionalString(body.success_definition),
          optionalString(body.constraints),
          optionalString(body.assumptions),
          optionalString(body.current_focus),
          identity.userId,
          now,
        ],
      );
      await db.query(
        `UPDATE projects SET active_brief_version_id=$1 WHERE id=$2 AND space_id=$3`,
        [briefId, projectId, identity.spaceId],
      );
      // The mainline Room is a Project attribute on the same footing as the
      // Brief v1 row above: present from creation, empty until spoken in
      // (ADR 0018 decision 4). Do not wait for the first Room someone creates
      // and call that the mainline. A Project with no Room is not a state.
      //
      // Nothing that can fail is done here. No Assistant is provisioned — that
      // happens on the Room's first message — and no conversation is created
      // (conversations are created through explicit draft setup, decision 5), so a Project
      // cannot fail to be created because of its Room.
      const roomRepository = new PgRoomRepository(db);
      const room = await roomRepository.createRoom({
        space_id: identity.spaceId,
        project_id: projectId,
        created_by_user_id: identity.userId,
        title: name,
        is_mainline: true,
        now,
      });
      await roomRepository.addUserMember({
        space_id: identity.spaceId,
        room_id: room.id,
        user_id: identity.userId,
        role: "owner",
        now,
      });
      result.rows[0]!.active_brief_version_id = briefId;
      return projectToOut(result.rows[0]!, true, true, true, "owner");
    });
  }

  async get(identity: SpaceUserIdentity, projectId: string): Promise<Record<string, unknown> | null> {
    const row = await this.getRow(identity.spaceId, projectId);
    if (!row) return null;
    // settings_json is free-form per-project configuration and may hold private
    // operational detail. Only project writers (owner / space admin / project
    // owner|member) see it; other space members get a null placeholder.
    const includeSettings = await canWriteProject(this.db, identity.spaceId, projectId, identity.userId);
    const canApproveContext = await isProjectOwnerLevel(this.db, identity.spaceId, projectId, identity.userId);
    return projectToOut(row, includeSettings, canApproveContext,
      await canReadProject(this.db, identity.spaceId, projectId, identity.userId),
      await this.grantableProjectRole(identity, row));
  }

  async update(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db,identity.spaceId,projectId,identity.userId,{allowArchived:true});
    return withRunTerminalOwner(this.db,async db=>{
      const current=(await db.query<{status:string}>('SELECT status FROM projects WHERE id=$1 AND space_id=$2',[projectId,identity.spaceId])).rows[0];
      return (optionalString(body.status)??current?.status)==='archived'?projectArchiveRunRefs(db,identity.spaceId,projectId):[];
    },db=>new PgProjectRepository(db).updateLocked(identity,projectId,body));
  }

  private async updateLocked(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId, { allowArchived: true });
    const current = await this.lockProjectRow(identity.spaceId, projectId);
    if (!current) throw new HttpError(404, "Project not found");
    const existingSettings = objectValue(current.settings_json);
    const settings = {...(optionalObject(body.settings_json) ?? existingSettings)};
    delete settings.overview_template;
    if (existingSettings.overview_template === 'phd_application') settings.overview_template = 'phd_application';
    const status = optionalString(body.status) ?? current.status;
    if (!["active", "archived"].includes(status)) throw new HttpError(422, "status must be active or archived");
    const now = new Date().toISOString();
    const result = await this.db.query<ProjectRow>(
      `UPDATE projects
          SET name = $3,
              description = $4,
              status = $5::varchar(32),
              current_focus = $6,
              settings_json = $7::jsonb,
              archived_at = CASE
                WHEN $5::varchar(32) = 'archived' AND archived_at IS NULL THEN $8::timestamptz
                WHEN $5::varchar(32) = 'active' THEN NULL
                ELSE archived_at
              END,
              updated_at = $8
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL
        RETURNING ${PROJECT_COLUMNS}`,
      [
        identity.spaceId,
        projectId,
        optionalString(body.name) ?? current.name,
        body.description === undefined ? current.description : optionalString(body.description),
        status,
        body.current_focus === undefined ? current.current_focus : optionalString(body.current_focus),
        JSON.stringify(settings),
        now,
      ],
    ).catch(rethrowActiveNameConflict);
    if (status === "archived") {
      await this.pauseArchivedProjectActivity(identity, projectId, now);
    }
    return projectToOut(
      result.rows[0]!,
      true,
      await isProjectOwnerLevel(this.db, identity.spaceId, projectId, identity.userId),
      await canReadProject(this.db, identity.spaceId, projectId, identity.userId),
      await this.grantableProjectRole(identity, result.rows[0]!),
    );
  }

  async archive(identity: SpaceUserIdentity, projectId: string): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db,identity.spaceId,projectId,identity.userId,{allowArchived:true});
    return withRunTerminalOwner(this.db,db=>projectArchiveRunRefs(db,identity.spaceId,projectId),
      db=>new PgProjectRepository(db).archiveLocked(identity,projectId));
  }

  private async archiveLocked(identity: SpaceUserIdentity, projectId: string): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId, { allowArchived: true });
    const current = await this.lockProjectRow(identity.spaceId, projectId);
    if (!current) throw new HttpError(404, "Project not found");
    const now = new Date().toISOString();
    const result = await this.db.query<ProjectRow>(
      `UPDATE projects
          SET status = 'archived',
              archived_at = COALESCE(archived_at, $3::timestamptz),
              updated_at = $3
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL
        RETURNING ${PROJECT_COLUMNS}`,
      [identity.spaceId, projectId, now],
    );
    await this.pauseArchivedProjectActivity(identity, projectId, now);
    return projectToOut(
      result.rows[0]!,
      true,
      await isProjectOwnerLevel(this.db, identity.spaceId, projectId, identity.userId),
      await canReadProject(this.db, identity.spaceId, projectId, identity.userId),
      await this.grantableProjectRole(identity, result.rows[0]!),
    );
  }

  async summary(identity: SpaceUserIdentity, projectId: string): Promise<Record<string, unknown>> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const [
      activities,
      artifacts,
      pendingProposals,
      projectFolders,
      activeRuns,
      memories,
    ] = await Promise.all([
      this.countVisible("activity", "activity_records", identity, projectId),
      this.db.query<{ total: string | number }>(
        `SELECT count(a.id)::text AS total
           FROM artifacts a
          WHERE a.space_id = $1 AND a.project_id = $2
            AND a.surface_role <> 'system_archive'
            AND ${contentReadSql("artifact", "a", "$3")}
            -- An Artifact inherits its Run's Room, and a count is an existence
            -- signal (ADR 0018 decision 3). Do not count an archive the page
            -- cannot list. An oversight admin inside the Project would see
            -- "2 artifacts" over an Artifacts page that lists none.
            AND ${roomRunReadAccessSql("a.run_id", "a.space_id", "$3")}`,
        [identity.spaceId, projectId, identity.userId],
      ),
      this.db.query<{ total: string | number }>(
        `SELECT count(id)::text AS total
           FROM proposals p
          WHERE p.space_id = $1 AND p.project_id = $2 AND p.status = 'pending'
            AND ${contentReadSql("proposal", "p", "$3")}
            AND ${roomRunReadAccessSql("p.created_by_run_id", "p.space_id", "$3")}`,
        [identity.spaceId, projectId, identity.userId],
      ),
      this.db.query<{ total: string | number }>(
        `SELECT count(f.id)::text AS total
           FROM project_folders f
           JOIN projects p ON p.id = f.project_id AND p.space_id = f.space_id
          WHERE p.space_id = $1 AND f.project_id = $2 AND p.deleted_at IS NULL
            AND ${projectFolderReadAccessSql({
              spaceExpr: "f.space_id",
              projectFolderExpr: "f.id",
              userExpr: "$3",
            })}`,
        [identity.spaceId, projectId, identity.userId],
      ),
      this.db.query<{ total: string | number }>(
        `SELECT count(id)::text AS total
           FROM runs r
          WHERE r.space_id = $1
            AND r.project_id = $2
            AND r.status IN ('queued', 'running', 'waiting_for_review')
            AND ${contentReadSql("run", "r", "$3")}
            -- Same Room boundary the Run list and detail carry, so Pulse's
            -- count cannot disagree with what the viewer can open.
            AND ${roomRunReadAccessSql("r.id", "r.space_id", "$3")}`,
        [identity.spaceId, projectId, identity.userId],
      ),
      this.db.query<{ total: string | number }>(
        `SELECT count(id)::text AS total
          FROM memory_entries me
          WHERE me.space_id = $1 AND me.project_id = $2 AND me.deleted_at IS NULL AND me.status = 'active'
            AND ${contentReadSql("memory", "me", "$3")}
            AND ${memorySensitivityReadSql("me", "$3")}`,
        [identity.spaceId, projectId, identity.userId],
      ),
    ]);
    return {
      project_id: projectId,
      activity_count: countFromRow(activities.rows[0]),
      artifact_count: countFromRow(artifacts.rows[0]),
      pending_proposal_count: countFromRow(pendingProposals.rows[0]),
      project_folder_count: countFromRow(projectFolders.rows[0]),
      active_run_count: countFromRow(activeRuns.rows[0]),
      memory_entry_count: countFromRow(memories.rows[0]),
    };
  }

  async listPublicSummaries(
    identity: SpaceUserIdentity,
    filters: { limit: number; offset: number },
  ): Promise<Record<string, unknown>> {
    const params: unknown[] = [identity.spaceId];
    const where = "pub.space_id = $1 AND p.deleted_at IS NULL AND p.status = 'active'";
    const total = await this.db.query<{ total: string | number }>(
      `SELECT count(pub.id)::text AS total
         FROM project_public_summary_publications pub
         JOIN projects p ON p.id = pub.project_id AND p.space_id = pub.space_id
        WHERE ${where}`,
      params,
    );
    const rows = await this.db.query<ProjectPublicSummaryPublicationRow>(
      `SELECT ${PUBLIC_SUMMARY_PUBLICATION_COLUMNS}
         FROM project_public_summary_publications pub
         JOIN projects p ON p.id = pub.project_id AND p.space_id = pub.space_id
        WHERE ${where}
        ORDER BY pub.published_at DESC, pub.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset],
    );
    return page(rows.rows.map(projectPublicSummaryToOut), countFromRow(total.rows[0]), filters.limit, filters.offset);
  }

  /** The approved snapshot, or null while nothing is published. */
  async getPublicSummary(
    identity: SpaceUserIdentity,
    projectId: string,
  ): Promise<Record<string, unknown> | null> {
    await this.requireProject(identity.spaceId, projectId);
    const row = await this.loadPublication(identity.spaceId, projectId);
    return row ? projectPublicSummaryToOut(row) : null;
  }

  /**
   * Both sides of the editing surface, for Project writers: the draft they
   * edit and the snapshot readers currently see. `can_publish` tells the
   * client whether to offer publish/revoke, which only owner-level authority
   * may perform.
   */
  async getPublicSummaryEditorState(
    identity: SpaceUserIdentity,
    projectId: string,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const draft = await this.loadDraft(identity.spaceId, projectId);
    const published = await this.loadPublication(identity.spaceId, projectId);
    return {
      project_id: projectId,
      draft: draft ? projectPublicSummaryDraftToOut(draft) : null,
      published: published ? projectPublicSummaryToOut(published) : null,
      can_publish: await isProjectOwnerLevel(this.db, identity.spaceId, projectId, identity.userId),
    };
  }

  /**
   * Saves the draft. Every save bumps `draft_version`, which is what a later
   * publish names. The published snapshot is not read or written here: a
   * writer editing the draft cannot change what readers see.
   */
  async upsertPublicSummary(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const summaryText = publicSummaryText(body.summary_text);
    const topics = publicStringList(body.topics_json ?? body.topics, "topics");
    const highlights = publicStringList(body.highlights_json ?? body.highlights, "highlights");
    const sourceRefs = publicSourceRefs(body.source_refs_json ?? body.source_refs);
    const redactionVersion = optionalString(body.redaction_version) ?? PUBLIC_SUMMARY_REDACTION_VERSION;
    const generatedByRunId = optionalString(body.generated_by_run_id);
    if (generatedByRunId) {
      const run = await this.db.query<{ id: string }>(
        `SELECT r.id FROM runs r
          WHERE r.id = $1 AND r.space_id = $2 AND r.project_id = $3
            AND ${contentReadSql("run", "r", "$4")}`,
        [generatedByRunId, identity.spaceId, projectId, identity.userId],
      );
      if (!run.rows[0]) throw new HttpError(422, "generated_by_run_id must reference this project in this space");
    }
    const now = new Date().toISOString();
    const result = await this.db.query<ProjectPublicSummaryDraftRow>(
      `WITH upserted AS (
         INSERT INTO project_public_summaries (
           id, space_id, project_id, summary_text, topics_json, highlights_json,
           source_refs_json, redaction_version, draft_version, updated_by_user_id,
           generated_by_run_id, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5::jsonb, $6::jsonb,
           $7::jsonb, $8, 1, $9,
           $10, $11, $11
         )
         ON CONFLICT (project_id)
         DO UPDATE SET
           summary_text = EXCLUDED.summary_text,
           topics_json = EXCLUDED.topics_json,
           highlights_json = EXCLUDED.highlights_json,
           source_refs_json = EXCLUDED.source_refs_json,
           redaction_version = EXCLUDED.redaction_version,
           draft_version = project_public_summaries.draft_version + 1,
           updated_by_user_id = EXCLUDED.updated_by_user_id,
           generated_by_run_id = EXCLUDED.generated_by_run_id,
           updated_at = EXCLUDED.updated_at
         RETURNING id, space_id, project_id, summary_text, topics_json,
                   highlights_json, source_refs_json, redaction_version,
                   draft_version, updated_by_user_id, generated_by_run_id,
                   created_at, updated_at
       )
       SELECT ${PUBLIC_SUMMARY_DRAFT_COLUMNS}
         FROM upserted ps
         JOIN projects p ON p.id = ps.project_id AND p.space_id = ps.space_id`,
      [
        randomUUID(),
        identity.spaceId,
        projectId,
        summaryText,
        JSON.stringify(topics),
        JSON.stringify(highlights),
        JSON.stringify(sourceRefs),
        redactionVersion,
        identity.userId,
        generatedByRunId,
        now,
      ],
    );
    return projectPublicSummaryDraftToOut(result.rows[0]!);
  }

  /**
   * Approves one draft version as the space-public snapshot. Owner-level
   * authority only. The draft row is locked and its version compared inside
   * the transaction, so a draft saved after the approver read it is a 409
   * rather than content nobody reviewed going public. The retrieval
   * projection is refreshed in the same transaction as the publication.
   */
  async publishPublicSummary(
    identity: SpaceUserIdentity,
    projectId: string,
    draftVersion: number,
  ): Promise<Record<string, unknown>> {
    const published = await withQueryableTransaction(this.db, async (tx) => {
      await assertProjectOwnerLevelForMutation(tx, identity.spaceId, projectId, identity.userId);
      const draft = await tx.query<ProjectPublicSummaryDraftRow>(
        `SELECT ${PUBLIC_SUMMARY_DRAFT_COLUMNS}
           FROM project_public_summaries ps
           JOIN projects p ON p.id = ps.project_id AND p.space_id = ps.space_id
          WHERE ps.space_id = $1 AND ps.project_id = $2 AND p.deleted_at IS NULL
          FOR UPDATE OF ps`,
        [identity.spaceId, projectId],
      );
      const row = draft.rows[0];
      if (!row) throw new HttpError(404, "Project public summary draft not found");
      if (Number(row.draft_version) !== draftVersion) {
        throw new ProjectManagementMutationError(409, "The draft changed since it was reviewed; reload and review the current draft", {
          detail: "The draft changed since it was reviewed; reload and review the current draft",
          code: "project_public_summary_draft_changed",
          current_draft_version: Number(row.draft_version),
        });
      }
      const now = new Date().toISOString();
      const result = await tx.query<ProjectPublicSummaryPublicationRow>(
        `WITH published AS (
           INSERT INTO project_public_summary_publications (
             id, space_id, project_id, summary_text, topics_json, highlights_json,
             source_refs_json, redaction_version, source_draft_version, published_by_user_id, published_at
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10, $11)
           ON CONFLICT (project_id)
           DO UPDATE SET
             summary_text = EXCLUDED.summary_text,
             topics_json = EXCLUDED.topics_json,
             highlights_json = EXCLUDED.highlights_json,
             source_refs_json = EXCLUDED.source_refs_json,
             redaction_version = EXCLUDED.redaction_version,
             source_draft_version = EXCLUDED.source_draft_version,
             published_by_user_id = EXCLUDED.published_by_user_id,
             published_at = EXCLUDED.published_at
           RETURNING id, space_id, project_id, summary_text, topics_json, highlights_json,
                     source_refs_json, redaction_version, source_draft_version,
                     published_by_user_id, published_at
         )
         SELECT ${PUBLIC_SUMMARY_PUBLICATION_COLUMNS}
           FROM published pub
           JOIN projects p ON p.id = pub.project_id AND p.space_id = pub.space_id`,
        [
          randomUUID(),
          identity.spaceId,
          projectId,
          row.summary_text,
          JSON.stringify(stringArray(row.topics_json)),
          JSON.stringify(stringArray(row.highlights_json)),
          JSON.stringify(Array.isArray(row.source_refs_json) ? row.source_refs_json : []),
          row.redaction_version,
          Number(row.draft_version),
          identity.userId,
          now,
        ],
      );
      await new PgProjectRepository(tx).reindexPublicSummary(identity.spaceId, projectId);
      return result.rows[0]!;
    });
    return projectPublicSummaryToOut(published);
  }

  /**
   * Takes the snapshot down. Owner-level authority only. The draft is left
   * where it is, so a later publish can start from it; the projection row is
   * removed in that same transaction, so search and the assistant stop serving it.
   */
  async revokePublicSummary(identity: SpaceUserIdentity, projectId: string): Promise<void> {
    await withQueryableTransaction(this.db, async (tx) => {
      await assertProjectOwnerLevelForMutation(tx, identity.spaceId, projectId, identity.userId);
      const removed = await tx.query(
        `DELETE FROM project_public_summary_publications WHERE space_id = $1 AND project_id = $2`,
        [identity.spaceId, projectId],
      );
      if ((removed.rowCount ?? 0) === 0) throw new HttpError(404, "Project public summary is not published");
      await new PgProjectRepository(tx).reindexPublicSummary(identity.spaceId, projectId);
    });
  }

  private async loadDraft(spaceId: string, projectId: string): Promise<ProjectPublicSummaryDraftRow | null> {
    const result = await this.db.query<ProjectPublicSummaryDraftRow>(
      `SELECT ${PUBLIC_SUMMARY_DRAFT_COLUMNS}
         FROM project_public_summaries ps
         JOIN projects p ON p.id = ps.project_id AND p.space_id = ps.space_id
        WHERE ps.space_id = $1 AND ps.project_id = $2 AND p.deleted_at IS NULL
        LIMIT 1`,
      [spaceId, projectId],
    );
    return result.rows[0] ?? null;
  }

  private async loadPublication(spaceId: string, projectId: string): Promise<ProjectPublicSummaryPublicationRow | null> {
    const result = await this.db.query<ProjectPublicSummaryPublicationRow>(
      `SELECT ${PUBLIC_SUMMARY_PUBLICATION_COLUMNS}
         FROM project_public_summary_publications pub
         JOIN projects p ON p.id = pub.project_id AND p.space_id = pub.space_id
        WHERE pub.space_id = $1
          AND pub.project_id = $2
          AND p.deleted_at IS NULL
          AND p.status = 'active'
        LIMIT 1`,
      [spaceId, projectId],
    );
    return result.rows[0] ?? null;
  }

  // --- Project membership (the project-level memory access ACL) -------------

  async listMembers(identity: SpaceUserIdentity, projectId: string): Promise<Record<string, unknown>[]> {
    await this.requireProject(identity.spaceId, projectId);
    const rows = await this.db.query<ProjectMemberRow>(
      `SELECT ${MEMBER_COLUMNS}
         FROM project_members
        WHERE space_id = $1 AND project_id = $2 AND status = 'active'
        ORDER BY created_at ASC, id ASC`,
      [identity.spaceId, projectId],
    );
    return rows.rows.map(projectMemberToOut);
  }

  /** Live roster admission shared by the command and replay paths. Caller holds the audience fence. */
  async authorizeMemberChange(identity: SpaceUserIdentity, projectId: string, userId: string, role?: string): Promise<void> {
    const project = await this.requireProjectRow(identity.spaceId, projectId);
    await this.requireProjectAdmin(identity, project);
    if (role !== undefined) assertCanGrantRole(PROJECT_ROLE_LADDER, await this.grantableProjectRole(identity, project), role);
    await this.assertMayReplaceRole(identity, project, userId);
    if (role !== undefined && !(await this.db.query("SELECT id FROM space_memberships WHERE space_id=$1 AND user_id=$2 AND status='active' FOR SHARE", [identity.spaceId,userId])).rows.length)
      throw new ProjectManagementMutationError(422, "user is not an active member of this space");
  }

  async addMember(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const userId = requiredString(body.user_id, "user_id");
    const role = optionalString(body.role) ?? "member";
    const now = new Date().toISOString();
    // A membership change is serialized with any decision resting on the
    // Project's whole current audience (`lockProjectAudience`).
    const result = await withQueryableTransaction(this.db, async (tx) => {
      await lockProjectAudienceForChange(tx, identity.spaceId, projectId);
      await new PgProjectRepository(tx).authorizeMemberChange(identity, projectId, userId, role);
      const changed = await tx.query<ProjectMemberRow>(
        `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $6)
         ON CONFLICT (project_id, user_id)
         DO UPDATE SET role = EXCLUDED.role, status = 'active', updated_at = EXCLUDED.updated_at
         RETURNING ${MEMBER_COLUMNS}`,
        [randomUUID(), identity.spaceId, projectId, userId, role, now],
      );
      if (!await canWriteProject(tx, identity.spaceId, projectId, userId)) {
        await new PgRoomRosterRepository(tx).revokeIssuedGrantsForProject(identity.spaceId, projectId, userId, identity.userId);
      }
      return changed;
    });
    return projectMemberToOut(result.rows[0]!);
  }

  async removeMember(identity: SpaceUserIdentity, projectId: string, userId: string): Promise<void> {
    await withQueryableTransaction(this.db, async (tx) => {
      await lockProjectAudienceForChange(tx, identity.spaceId, projectId);
      await new PgProjectRepository(tx).authorizeMemberChange(identity, projectId, userId);
      await new PgRoomRosterRepository(tx).revokeIssuedGrantsForProject(identity.spaceId, projectId, userId, identity.userId);
      // A standing data consent bound to this Project ends with the access it rests on (ADR 0033).
      await endProjectDataConsents(tx, { spaceId: identity.spaceId, projectId, userId, endedByUserId: identity.userId });
      await tx.query(
        `DELETE FROM project_members WHERE space_id = $1 AND project_id = $2 AND user_id = $3`,
        [identity.spaceId, projectId, userId],
      );
    });
  }

  /** Mutating project membership requires the project owner or a space owner/admin. */
  private async requireProjectAdmin(identity: SpaceUserIdentity, project: ProjectRow): Promise<void> {
    if (project.owner_user_id && project.owner_user_id === identity.userId) return;
    const role = await this.db.query<{ role: string }>(
      `SELECT role FROM space_memberships
        WHERE space_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
      [identity.spaceId, identity.userId],
    );
    const spaceRole = role.rows[0]?.role;
    if (spaceRole === "owner" || spaceRole === "admin") return;
    throw new HttpError(403, "Requires project owner or space owner/admin role");
  }

  /**
   * The highest Project role this person may hand out. The Project's owner and
   * the Space's owner hand out any; a Space admin runs the roster but does not
   * make owners.
   */
  private async grantableProjectRole(identity: SpaceUserIdentity, project: ProjectRow): Promise<"owner" | "member" | null> {
    if (project.owner_user_id === identity.userId) return "owner";
    const role = await this.db.query<{ role: string }>(
      `SELECT role FROM space_memberships
        WHERE space_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
      [identity.spaceId, identity.userId],
    );
    const spaceRole = role.rows[0]?.role;
    return grantableMemberRole(spaceRole, identity.userId, project);
  }

  /** Taking away the role a member holds now takes the standing to grant it. */
  private async assertMayReplaceRole(identity: SpaceUserIdentity, project: ProjectRow, userId: string): Promise<void> {
    const current = await this.db.query<{ role: string }>(
      `SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
      [project.id, userId],
    );
    if (!current.rows[0]) return;
    assertCanGrantRole(PROJECT_ROLE_LADDER, await this.grantableProjectRole(identity, project), current.rows[0].role);
  }

  private async requireProjectRow(spaceId: string, projectId: string): Promise<ProjectRow> {
    const row = await this.getRow(spaceId, projectId);
    if (!row) throw new HttpError(404, "Project not found");
    return row;
  }

  private async getRow(spaceId: string, projectId: string): Promise<ProjectRow | null> {
    const result = await this.db.query<ProjectRow>(
      `SELECT ${PROJECT_COLUMNS}
         FROM projects
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL
        LIMIT 1`,
      [spaceId, projectId],
    );
    return result.rows[0] ?? null;
  }

  private async lockProjectRow(spaceId: string, projectId: string): Promise<ProjectRow | null> {
    const result = await this.db.query<ProjectRow>(
      `SELECT ${PROJECT_COLUMNS}
         FROM projects
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL
        FOR UPDATE`,
      [spaceId, projectId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Archiving a Project preserves historical Tasks, Runs, Artifacts and Memory,
   * but atomically stops every Project-owned source of future work.
   * Reactivating the Project never auto-resumes these records; each one must be
   * reviewed and resumed through its owning module.
   */
  private async pauseArchivedProjectActivity(identity: SpaceUserIdentity, projectId: string, now: string): Promise<void> {
    const spaceId = identity.spaceId;
    await setMonitoringPausedLocked(this.db, spaceId, projectId, { paused: true, archivedAt: now });
    await this.db.query(
      `UPDATE automations
          SET status = 'paused', updated_at = $3
        WHERE space_id = $1 AND project_id = $2 AND status = 'active'`,
      [spaceId, projectId, now],
    );
    await this.db.query(
      `UPDATE workflow_executions execution
          SET status='cancelled', ended_at=$3, updated_at=$3
         FROM automations automation
        WHERE execution.space_id=$1
          AND automation.space_id=execution.space_id
          AND automation.id=execution.automation_id
          AND automation.project_id=$2
          AND execution.status IN ('queued','running')`,
      [spaceId, projectId, now],
    );
    const runIds = (await projectArchiveRunRefs(this.db, spaceId, projectId)).map(row => row.id);
    if (runIds.length > 0) {
      // A Run's dispatch acquires this row before inserting its execution lock.
      // Read the lock and latest launch only after obtaining a fresh snapshot.
      await this.db.query(`SELECT id FROM runs WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR UPDATE`, [spaceId, runIds]);
      const liveRuns = (await this.db.query<{id: string; status: string}>(
        `SELECT r.id, r.status FROM runs r WHERE r.space_id=$1 AND r.id=ANY($2::varchar[])
          AND r.status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency')
          AND (EXISTS (SELECT 1 FROM run_execution_locks l WHERE l.run_id=r.id)
            OR (SELECT a.launch_id FROM run_attempts a WHERE a.space_id=r.space_id AND a.run_id=r.id
                 ORDER BY a.attempt_number DESC LIMIT 1) IS NOT NULL)`, [spaceId, runIds])).rows;
      const runs = new PgRunRepository(this.db);
      const queue = new PgJobQueueRepository(this.db);
      const reason = "Workflow run cancelled because its Project was archived";
      for (const run of liveRuns) {
        if (run.status !== "cancelling") {
          await runs.markRunCancelling({run_id: run.id, space_id: spaceId, requested_at: now,
            requested_by_user_id: identity.userId, reason});
        }
        await queue.ensureRunCancellationJob(spaceId, run.id);
      }
      const liveRunIds = new Set(liveRuns.map(run => run.id));
      const stoppedRunIds = runIds.filter(id => !liveRunIds.has(id));
      await this.db.query(
        `UPDATE jobs
            SET status='cancelled', heartbeat_at=NULL, completed_at=$3, updated_at=$3
          WHERE space_id=$1
            AND job_type='agent_run'
            AND payload_json->>'run_id'=ANY($2::text[])
            AND status IN ('pending','claimed','running')`,
        [spaceId, stoppedRunIds, now],
      );
      for (const runId of stoppedRunIds) {
        await runs.markRunTerminal({
          run_id: runId,
          space_id: spaceId,
          status: "cancelled",
          output_json: canonicalRunOutput({
            success: false,
            outputText: "",
            outputJson: { project_id: projectId, cancellation_source: "project_archive" },
          }),
          error_json: { error_code: "project_archived", error_text: reason },
          exit_code: null,
          completed_at: now,
        });
      }
    }
    await this.db.query(
      `UPDATE workflow_execution_nodes node
          SET status='blocked', blocked_reason='project_archived', updated_at=$3
         FROM workflow_executions execution
         JOIN automations automation
           ON automation.id=execution.automation_id AND automation.space_id=execution.space_id
        WHERE node.space_id=$1
          AND node.execution_id=execution.id
          AND automation.project_id=$2
          AND node.status IN ('inbox','ready','in_progress','waiting_for_review')`,
      [spaceId, projectId, now],
    );
    await this.db.query(
      `UPDATE project_source_bindings
          SET status = 'paused', updated_at = $3
        WHERE space_id = $1 AND project_id = $2 AND status = 'active'`,
      [spaceId, projectId, now],
    );
    await this.db.query(
      `UPDATE source_post_processing_rules
          SET status = 'paused', updated_at = $3
        WHERE space_id = $1 AND project_id = $2 AND status = 'active'`,
      [spaceId, projectId, now],
    );
    await this.db.query(
      `UPDATE project_operations
          SET status = 'cancelled', version = version + 1, updated_at = $3
        WHERE space_id = $1 AND project_id = $2 AND kind = 'research'
          AND status IN ('draft', 'active', 'waiting_review')`,
      [spaceId, projectId, now],
    );
    await this.db.query(
      `WITH changed AS (UPDATE project_research_workflows
          SET status = 'paused'
        WHERE space_id = $1 AND project_id = $2 AND status = 'active'
        RETURNING object_id,space_id)
       UPDATE space_objects object SET updated_at=$3 FROM changed
        WHERE object.id=changed.object_id AND object.space_id=changed.space_id`,
      [spaceId, projectId, now],
    );
  }

  private async requireProject(spaceId: string, projectId: string): Promise<void> {
    if (!(await this.getRow(spaceId, projectId))) throw new HttpError(404, "Project not found");
  }

  /**
   * Resolve which projects a user may see `settings_json` for, in two queries.
   * Space owner/admin sees all; otherwise only projects they own or are an
   * active `owner`/`member` of. Project ownership is checked per-row by the
   * caller against `owner_user_id`.
   */
  private async loadWritableContext(spaceId: string, userId: string): Promise<WritableContext> {
    const role = await this.db.query<{ role: string }>(
      `SELECT role FROM space_memberships
        WHERE space_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
      [spaceId, userId],
    );
    const spaceRole = role.rows[0]?.role;
    if (spaceRole === "owner" || spaceRole === "admin") {
      return { spaceRole, spaceAdmin: true, memberProjectIds: new Set(), ownerProjectIds: new Set() };
    }
    const members = await this.db.query<{ project_id: string; role: string }>(
      `SELECT project_id, role FROM project_members
        WHERE space_id = $1 AND user_id = $2 AND status = 'active'
          AND role IN ('owner', 'member')`,
      [spaceId, userId],
    );
    return {
      spaceRole: spaceRole ?? null,
      spaceAdmin: false,
      memberProjectIds: new Set(members.rows.map((row) => row.project_id)),
      ownerProjectIds: new Set(members.rows.filter((row) => row.role === "owner").map((row) => row.project_id)),
    };
  }

  private async reindexPublicSummary(spaceId: string, projectId: string): Promise<void> {
    await new RetrievalProjectionService(this.db, projectRetrievalRegistry).reindex(spaceId, "project_public_summary", projectId);
  }

  private async countVisible(
    resourceType: "activity" | "artifact",
    table: "activity_records" | "artifacts",
    identity: SpaceUserIdentity,
    projectId: string,
  ): Promise<{ rows: Array<{ total?: unknown }> }> {
    return this.db.query<{ total: string | number }>(
      `SELECT count(content_resource.id)::text AS total
         FROM ${table} content_resource
        WHERE content_resource.space_id = $1
          AND content_resource.project_id = $2
          AND ${contentReadSql(resourceType, "content_resource", "$3")}`,
      [identity.spaceId, projectId, identity.userId],
    );
  }
}

interface WritableContext {
  spaceRole: string | null;
  spaceAdmin: boolean;
  memberProjectIds: Set<string>;
  ownerProjectIds: Set<string>;
}

function grantableMemberRole(spaceRole: string | null | undefined, userId: string, row: ProjectRow): "owner" | "member" | null {
  if (row.owner_user_id === userId || spaceRole === "owner") return "owner";
  return spaceRole === "admin" ? "member" : null;
}

function canSeeSettings(ctx: WritableContext, userId: string, row: ProjectRow): boolean {
  if (ctx.spaceAdmin) return true;
  if (row.owner_user_id && row.owner_user_id === userId) return true;
  return ctx.memberProjectIds.has(row.id);
}

function canApproveProjectContext(ctx: WritableContext, userId: string, row: ProjectRow): boolean {
  if (ctx.spaceAdmin) return true;
  if (row.owner_user_id && row.owner_user_id === userId) return true;
  return ctx.ownerProjectIds.has(row.id);
}

/**
 * `uq_projects_space_name_active` keeps a Project name unique among the
 * Space's active Projects. A create, rename, or re-activation that collides
 * is the caller's conflict to see, not an internal error.
 */
function rethrowActiveNameConflict(error: unknown): never {
  if (isUniqueViolation(error, "uq_projects_space_name_active")) {
    throw new ProjectManagementMutationError(409, "An active Project with this name already exists in this Space");
  }
  throw error;
}

function projectToOut(
  row: ProjectRow,
  includeSettings = true,
  currentUserCanApproveContext = false,
  currentUserCanRead = true,
  grantableRole: "member" | "owner" | null = null,
): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    owner_user_id: row.owner_user_id,
    name: row.name,
    description: row.description,
    status: row.status === "deleted" ? "archived" : row.status,
    current_focus: row.current_focus,
    focus_area_id: row.focus_area_id,
    ...(currentUserCanRead && optionalObject(row.settings_json)?.overview_template === 'phd_application'
      ? { overview_template: 'phd_application' } : {}),
    settings_json: includeSettings
      ? (row.settings_json === null ? null : objectValue(row.settings_json))
      : null,
    active_brief_version_id: row.active_brief_version_id,
    current_user_can_approve_context: currentUserCanApproveContext,
    current_user_can_write: includeSettings,
    current_user_can_read: currentUserCanRead,
    current_user_grantable_member_role: grantableRole,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
    archived_at: dateIso(row.archived_at),
  };
}

function projectMemberToOut(row: ProjectMemberRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    project_id: row.project_id,
    user_id: row.user_id,
    role: row.role,
    status: row.status,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function projectPublicSummaryContentOut(row: ProjectPublicSummaryContentRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    project_id: row.project_id,
    project_name: row.project_name,
    summary_text: row.summary_text,
    topics: stringArray(row.topics_json),
    highlights: stringArray(row.highlights_json),
    source_refs: Array.isArray(row.source_refs_json) ? row.source_refs_json : [],
    redaction_version: row.redaction_version,
  };
}

function projectPublicSummaryToOut(row: ProjectPublicSummaryPublicationRow): Record<string, unknown> {
  return {
    ...projectPublicSummaryContentOut(row),
    source_draft_version: Number(row.source_draft_version),
    published_by_user_id: row.published_by_user_id,
    published_at: dateIso(row.published_at) ?? new Date(0).toISOString(),
  };
}

function projectPublicSummaryDraftToOut(row: ProjectPublicSummaryDraftRow): Record<string, unknown> {
  return {
    ...projectPublicSummaryContentOut(row),
    draft_version: Number(row.draft_version),
    updated_by_user_id: row.updated_by_user_id,
    generated_by_run_id: row.generated_by_run_id,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function publicSummaryText(value: unknown): string {
  const text = requiredString(value, "summary_text");
  if (text.length > PUBLIC_SUMMARY_MAX_CHARS) {
    throw new HttpError(422, `summary_text must be ${PUBLIC_SUMMARY_MAX_CHARS} characters or fewer`);
  }
  return text;
}

function publicStringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(422, `${field} must be an array`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") throw new HttpError(422, `${field} entries must be strings`);
    const normalized = item.trim();
    if (!normalized) continue;
    if (normalized.length > 120) throw new HttpError(422, `${field} entries must be 120 characters or fewer`);
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(normalized);
    }
  }
  if (out.length > 32) throw new HttpError(422, `${field} must contain at most 32 entries`);
  return out;
}

function publicSourceRefs(value: unknown): Array<Record<string, string>> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(422, "source_refs must be an array");
  if (value.length > 50) throw new HttpError(422, "source_refs must contain at most 50 entries");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(422, "source_refs entries must be objects");
    }
    const record = entry as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const key of ["source_type", "source_id", "label", "trust_level"]) {
      const text = optionalString(record[key]);
      if (text) out[key] = text.slice(0, 256);
    }
    if (!out.source_type || !out.source_id) {
      throw new HttpError(422, "source_refs entries require source_type and source_id");
    }
    return out;
  });
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** Exact Workflow Run closure of Project archive, discovered before Project locks. */
export async function projectArchiveRunRefs(db:Queryable,spaceId:string,projectId:string){
 return (await db.query<{id:string;space_id:string}>(`SELECT DISTINCT run_id AS id,$1::varchar AS space_id FROM (
   SELECT e.root_run_id AS run_id FROM workflow_executions e JOIN automations a ON a.id=e.automation_id AND a.space_id=e.space_id WHERE e.space_id=$1 AND a.project_id=$2
   UNION ALL SELECT link.run_id FROM workflow_execution_node_runs link JOIN workflow_execution_nodes n ON n.id=link.node_id AND n.space_id=link.space_id
    JOIN workflow_executions e ON e.id=n.execution_id AND e.space_id=n.space_id JOIN automations a ON a.id=e.automation_id AND a.space_id=e.space_id
    WHERE link.space_id=$1 AND a.project_id=$2
  ) affected WHERE run_id IS NOT NULL`,[spaceId,projectId])).rows;
}
