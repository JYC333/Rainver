import { join } from "node:path";
import { configDir } from "./config.js";
import { launchLeasePlan, type LaunchFrame } from "./execution.js";
import { worktreeLeaseKey } from "./locationLease.js";
import type { IdentifiedPlace } from "./locationPlace.js";
import { workspacePathLeaseKeys } from "./readOnlyWorkspace.js";
import { repositoryLeaseKey } from "./repositoryGate.js";
import { taskLeaseKey, validTaskWorktreeIds, type LocationRepository } from "./taskWorktree.js";
import type { IdentifiedAttachment } from "./workspaceAttachments.js";

/**
 * How often one launch decides what to hold. What it decides follows from what
 * Git says of its workspace, and a Run it waits for may change that twice: a
 * directory becomes a repository, and that gets its first commit.
 */
export const LAUNCH_PLANS = 3;

/** What a launch holds before it prepares anything, as decided from its places. */
export interface LaunchPlan {
  /** What the Run's Task worktree is made of; null when it works in place, or reviews. */
  taskRepository: LocationRepository | null;
  taskKey: string | null;
  /**
   * Of `exclusive`, that of the worktree itself: no host command is in it until
   * it is prepared, or for a review verified. Then the launch gives it back.
   */
  worktreeKey: string | null;
  exclusive: string[];
  shared: string[];
  /** Every repository this Run prepares, mounts, reads or writes, by canonical identity. */
  repositories: string[];
}

/**
 * Decides what to hold (hosts.md, "Location lease"), or why the launch cannot
 * be. It looks nothing up: of `place` and each attachment it takes what was
 * found, so that deciding anew never finds another place.
 */
export function planLaunch({ frame, namespaced, locationId, taskId, reviewKey, place, directory, attachments, workspaces }: {
  frame: LaunchFrame;
  /** The Run is in a namespace that can hold it to reading. */
  namespaced: boolean;
  locationId: string | null;
  taskId: string | null;
  reviewKey: string | null;
  place: IdentifiedPlace;
  directory: string;
  attachments: readonly IdentifiedAttachment[];
  /** Registered now; overlapping roots share their path keys. */
  workspaces: Record<string, string>;
}): LaunchPlan | { refused: string } {
  const { checkout, repository } = place;
  const isolated = frame.workspace?.kind === "location" && frame.workspace.execution_workspace;
  // An execution Task Run works in its Task's worktree and waits only for an
  // earlier Run of the same Task; a Location that is not the top level of a
  // git checkout cannot give it one, or has nothing committed to start it
  // from, so it runs in place like any other writer. A checkout git refuses
  // fails the launch instead — it is still the person's checkout, and a Task
  // does not run there.
  if (locationId && taskId && checkout) {
    if (isolated && checkout.kind !== "repository") return { refused: "execution_workspace_repository_unavailable" };
    if (checkout.kind === "unusable") return { refused: `This Location is a git checkout Rainver cannot make a Task worktree of: ${checkout.reason}` };
    if (checkout.kind === "repository" && !validTaskWorktreeIds(locationId, taskId)) return { refused: "This Task's id cannot name a Task worktree on this host." };
    // The checkout a Task worktree is made from is the repository gated below.
    if (checkout.kind === "repository" && checkout.repo.gitCommonDir !== repository) return { refused: "execution_workspace_repository_unavailable" };
  }
  const taskRepository = locationId && taskId && checkout?.kind === "repository" ? checkout.repo : null;
  const taskKey = taskRepository ? taskLeaseKey(locationId!, taskId!) : null;
  const readOnly = frame.isolation?.sandbox_mode === "read_only";
  // Every Location this Run may write — its own, unless it runs in its Task
  // worktree, and each attachment granted `write` — and the Task worktree's
  // own lease, exclusively; a read-only Run's Locations shared. Taken
  // together, in sorted order.
  const { exclusive, shared } = launchLeasePlan(frame, namespaced, locationId, taskKey);
  if (reviewKey) shared.push(reviewKey);
  const ownKey = reviewKey ?? taskKey, worktreeKey = ownKey && worktreeLeaseKey(ownKey);
  if (worktreeKey) exclusive.push(worktreeKey);
  // Task code runs in its own checkout, not the original Location. Lock that
  // physical root (also when registered through an alias) without serializing
  // independent Tasks on their shared git object store.
  const own = workspacePathLeaseKeys(taskKey ? join(configDir(), "task-worktrees", locationId!, taskId!) : directory,
    [...Object.values(workspaces), ...(frame.workspace_access ?? []).flatMap((a) => workspaces[a.workspace_location_id] ?? [])]);
  if (repository && !taskKey) own.push(`workspace-git:${repository}`);
  (!taskKey && readOnly && namespaced ? shared : exclusive).push(...own);
  for (const { attachment, path, directory: found, repository: attached } of attachments) {
    if (attachment.execution_workspace) continue;
    if (path) (readOnly || attachment.access_mode === "read" ? shared : exclusive).push(...workspacePathLeaseKeys(found ?? path, Object.values(workspaces)));
    if (attached) (readOnly ? shared : exclusive).push(`workspace-git:${attached}`);
  }
  // The Agents an observing Run looks in on hold those leases; it must not wait
  // for them or make them wait. Only the repository gate below still applies.
  if (frame.isolation?.observe) { exclusive.length = 0; shared.length = 0; }
  // Every repository this Run reaches — its own and each attachment's, isolated
  // execution workspaces included — shared: the gate a branch alignment takes
  // exclusively, whichever Location either came through.
  const repositories = [...new Set([repository, ...attachments.map((a) => a.repository)].filter((found): found is string => !!found))];
  shared.push(...repositories.map(repositoryLeaseKey));
  return { taskRepository, taskKey, worktreeKey, exclusive, shared, repositories };
}
