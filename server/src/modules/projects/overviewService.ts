import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { getDbPool } from "../../db/pool.js";
import { assertProjectReadable } from "./access.js";
import { ATTENTION_SHOWN, type ProjectAttentionAudience } from "./attentionRegistry.js";
import { ProjectAttentionService } from "./attentionService.js";
import { ProjectKernelService } from "./kernelService.js";
import { listRunningProjectOperations } from "./runningOperations.js";

interface ProjectSummaryRow {
  id: string;
  name: string;
  status: string;
}

export class ProjectOverviewService {
  private readonly attention: ProjectAttentionService;
  private readonly kernel: ProjectKernelService;

  constructor(private readonly db: Queryable, config?: ServerConfig) {
    this.attention = new ProjectAttentionService(db, config);
    this.kernel = new ProjectKernelService(db);
  }

  static fromConfig(config: ServerConfig): ProjectOverviewService {
    if (!config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    return new ProjectOverviewService(getDbPool(config.databaseUrl), config);
  }

  async getOverview(identity: SpaceUserIdentity, projectId: string, audience: ProjectAttentionAudience): Promise<Record<string, unknown>> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const projectRow = await this.db.query<ProjectSummaryRow>(
      `SELECT id, name, status
         FROM projects
        WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL`,
      [projectId, identity.spaceId],
    );
    const project = projectRow.rows[0];
    if (!project) throw new HttpError(404, "Project not found");

    const guidance = await this.getGuidance(identity, projectId, audience);
    const inProgress = await listRunningProjectOperations(this.db, identity.spaceId, projectId,identity.userId);
    const folders = await this.db.query(
      `SELECT 1 FROM project_folders WHERE space_id = $1 AND project_id = $2 AND status = 'active' LIMIT 1`,
      [identity.spaceId, projectId],
    );
    return {
      project,
      ...guidance,
      has_project_folder: (folders.rowCount ?? 0) > 0,
      // Attention answers "what needs me". `in_progress` answers "what is happening".
      in_progress: inProgress,
    };
  }

  /** Project facts consumed by both a Room turn and the Overview page. */
  async getGuidance(identity: SpaceUserIdentity, projectId: string, audience: ProjectAttentionAudience) {
    // The brief read checks Project access. Both reads can use a sending transaction's client.
    // It is the reader's own Brief read (`getActiveBriefVersion`): a Brief whose Source lineage they
    // do not read comes back withheld, and nothing derived from it (the goal below) is read around it.
    const brief = await this.kernel.getActiveBriefVersion(identity, projectId);
    const attention = await this.attention.listAttentionItems(identity, projectId, audience);
    // User-facing initialization means the Project has a formally published
    // goal/problem definition. Audit metadata and downstream work are separate.
    const goalOrProblem = typeof brief?.goal === "string" ? brief.goal.trim() : "";
    const projectDefinition = brief?.content_withheld === true
      ? {
          // The Project is defined; its goal is not this reader's to read.
          status: "initialized" as const,
          basis: "published_brief_goal" as const,
          goal_or_problem: null,
        }
      : goalOrProblem
      ? {
          status: "initialized" as const,
          basis: "published_brief_goal" as const,
          goal_or_problem: goalOrProblem,
        }
      : {
          status: "needs_definition" as const,
          basis: "missing_published_brief_goal" as const,
          goal_or_problem: null,
        };
    return { brief, definition_status: projectDefinition, attention: attention.slice(0, ATTENTION_SHOWN) };
  }
}
