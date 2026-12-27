import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { bodyWithheld } from "../access/contentAccessTypes.js";
import { isolatedWorkspaceContract } from "./workspaceContract.js";
import { requireDatabaseReadAuthority } from "../../db/readAuthority.js";
import { InvocationSnapshotService } from "../runtimeContext/invocationSnapshotService.js";
import { PgRunRepository } from "./repository.js";
import { runToOut } from "./runReadModel.js";
import { resolveRunRemoteness } from "./runRemoteness.js";
import { PgRunToolIdentityRepository } from "./runToolIdentityRepository.js";

/** One Run's part of a read of several: its detail, or why it alone could not be read. */
type RunDetailRead = { detail: Record<string, unknown> } | { error: unknown };

/**
 * The Runs of a set this person can see (`getVisibleRuns`), each as the Run page reads it: the Run DTO with its
 * invocation snapshots, the readable Tasks it is linked to, its workspace changes and its work Skill hash. One Run
 * (`runs.get`) and a page of them (`/runs/details`) are this same read, so a Run says the same in both.
 *
 * Every record is read once for the whole set, one query after another on one connection (which may be a
 * transaction, the Assistant's read), so a page of Runs costs about the queries of one. What a Run says is put
 * together Run by Run: one that cannot be fails alone. A Run this person may not see is absent, like one that is
 * not there.
 */
export async function readRunDetails(
  { db, config }: { db: Queryable; config: ServerConfig },
  { spaceId, userId }: SpaceUserIdentity,
  runIds: readonly string[],
): Promise<Map<string, RunDetailRead>> {
  const repository = new PgRunRepository(db, config);
  const reads = await repository.getVisibleRuns(spaceId, userId, runIds);
  const runs = [...reads.values()].flatMap(read => "run" in read ? [read.run] : []);
  const ids = runs.map(run => run.id);
  const providers = await repository.getModelProviderSummaries(spaceId, runs.map(run => run.model_provider_id));
  // A remote run records a provider it never used, so the read model has to know where it actually executes.
  const remote = await resolveRunRemoteness(db, runs);
  const snapshotsOf = await new InvocationSnapshotService(db).safeSnapshotsFor(spaceId, ids);
  const tasks = await repository.linkedTasksForViewer(spaceId, ids, userId);
  const skills = await new PgRunToolIdentityRepository(db).workSkillContentHashes(spaceId, ids);
  const workspaceRunIds = runs
    .filter(run => isolatedWorkspaceContract(run.contract_snapshot_json) && !bodyWithheld(run.effective_access_level))
    .map(run => run.id);
  const changesOf = workspaceRunIds.length
    ? await requireDatabaseReadAuthority(db).workspaceChangesForRuns(db, spaceId, workspaceRunIds, userId)
    : () => [];
  const details = new Map<string, RunDetailRead>();
  for (const [id, read] of reads) {
    if ("error" in read) { details.set(id, read); continue; }
    const { run } = read;
    try {
      const provider = run.model_provider_id ? providers.get(run.model_provider_id) : undefined;
      const skill = skills.get(id);
      details.set(id, { detail: {
        ...runToOut(run, provider ?? null, { executes_remotely: remote.has(id) }),
        invocation_snapshots: snapshotsOf(id),
        linked_tasks: tasks.get(id) ?? [],
        workspace_changes: changesOf(id),
        // A hash of code-owned Skill text, not Run content, so a summary viewer sees it too.
        work_skill: skill ? { content_hash: skill } : null,
      } });
    } catch (error) {
      details.set(id, { error });
    }
  }
  return details;
}

/** What one Run of the set answers its reader: its detail, its own failure, or the 404 of a Run that is absent. */
export function runDetailOf(reads: ReadonlyMap<string, RunDetailRead>, runId: string): Record<string, unknown> {
  const read = reads.get(runId);
  if (!read) throw new HttpError(404, "Run not found in this space");
  if ("error" in read) throw read.error;
  return read.detail;
}
