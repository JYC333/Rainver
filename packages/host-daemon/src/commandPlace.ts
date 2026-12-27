import type { ExecutionWorkspaceRef } from "@rainver/protocol";
import { identifyLocation, LOCATION_CHANGED, registeredWorkspaces, type IdentifiedPlace, type PlaceMount } from "./locationPlace.js";
import { hasTaskWorktree } from "./taskWorktree.js";
import { ATTACHMENT_CHANGED, existingWorkspaceAttachments, type FoundAttachment, type IdentifiedAttachment } from "./workspaceAttachments.js";
import { workspaceWorktreeKey } from "./worktreeIdentity.js";
import { findWorktree, refusedUse, type WorktreePlace } from "./worktreePlace.js";

/** What of a `command_run` says where it is to run. */
interface CommandWorkspaceRequest {
  scratch_workspace?: boolean;
  workspace?: { kind: "managed" } | ({ kind: "location" } & NamedLocation);
  /** A Location by its id alone, without a `workspace`. */
  workspace_location_id?: string;
}
interface NamedLocation {
  workspace_location_id?: string | undefined;
  workspace_relative_path?: string;
  execution_workspace?: ExecutionWorkspaceRef;
  worktree?: { task_id: string };
}

/** The Location a command names as its workspace, and the worktree of it that it asks about, if any. */
export interface CommandLocation {
  workspace_location_id: string;
  workspace_relative_path?: string | undefined;
  /** `isolated`: an execution workspace, which is there or the command is refused. A Task without a worktree was worked on in place. */
  worktree: { key: string; isolated: boolean; subpath?: string | undefined } | null;
}

/**
 * The one reading of which Location a command is about, for what it holds and
 * for where it runs. Null for one that names none: it has a directory of its
 * own (`scratch_workspace`), a managed workspace, or nothing to run in.
 */
export function commandLocation(request: CommandWorkspaceRequest): CommandLocation | null {
  if (request.scratch_workspace || request.workspace?.kind === "managed") return null;
  const named: NamedLocation = request.workspace ?? { workspace_location_id: request.workspace_location_id };
  if (!named.workspace_location_id) return null;
  const { workspace_location_id, workspace_relative_path, execution_workspace: ref, worktree } = named;
  return {
    workspace_location_id, workspace_relative_path,
    worktree: ref ? { key: workspaceWorktreeKey(ref), isolated: true, subpath: ref.cwd_subpath }
      : worktree ? { key: worktree.task_id, isolated: false } : null,
  };
}

/** A command's Location, and what it was found to be when the command took what it holds. */
export interface HeldLocation {
  location: CommandLocation;
  place: IdentifiedPlace;
}

/** Where a command runs and what of it is mounted, all of one look. */
export interface CommandPlace extends PlaceMount {
  /** The Git common directory there, for a Location that of the repository held for it; null when it is in none. */
  gitCommonDir: string | null;
  /** The worktree it runs in; null when it runs in place. */
  worktree: WorktreePlace | null;
}

/** All of the workspaces a command is given: where it runs, and its attachments. */
export interface CommandPlaces {
  own: CommandPlace;
  attachments: FoundAttachment[];
}

/** What a Location is refused with that is not what it was, or whose worktree is not. */
const changedOf = ({ worktree }: CommandLocation) => worktree?.isolated ? "execution_workspace_repository_unavailable" : LOCATION_CHANGED;

/**
 * Where the command runs, looked for from `held`: its Location as it was found
 * when the command took what it holds. The worktree is one of that directory,
 * wherever the Location leads since, and that is itself refused.
 */
async function findCommandPlace({ location, place: held }: HeldLocation): Promise<CommandPlace> {
  const { worktree: asked, workspace_location_id } = location, { path, directory } = held;
  if (!path) throw new Error(`This daemon has no local path registered for workspace ${workspace_location_id}.`);
  // Not left to the system to find: by the time it does, the path may lead somewhere.
  if (!directory) throw new Error(`The path registered for workspace ${workspace_location_id} leads nowhere on this Host.`);
  const inPlace: CommandPlace = { path, directory, gitCommonDir: held.repository, worktree: null };
  if (!asked) return inPlace;
  const now = await identifyLocation(location, await registeredWorkspaces());
  if (asked.isolated && !now.repository) throw new Error("execution_workspace_missing");
  if (now.directory !== held.directory) throw new Error(changedOf(location));
  // Throws for a worktree that is there but broken: the command fails rather
  // than checking the person's checkout instead.
  const worktree = await findWorktree(directory, { workspace_location_id, key: asked.key, subpath: asked.subpath }, held.repository, changedOf(location));
  if (worktree) return { path: worktree.directory, directory: worktree.directory, gitCommonDir: worktree.gitCommonDir, worktree };
  if (asked.isolated) throw new Error("execution_workspace_missing");
  return inPlace;
}

/** An attachment's refusal, as the server is given it. */
const attachmentRefusal = (error: unknown) => ({ refused: String(error) });

/**
 * Finds the workspaces of a command: that of its Location, or `own` for one
 * that names none, and its attachments. `refused` says which of them it cannot
 * be given, the first of them if there are more.
 */
export async function findCommandPlaces(held: HeldLocation | null, attached: readonly IdentifiedAttachment[], own: () => Promise<CommandPlace>): Promise<CommandPlaces | { refused: string }> {
  let place: CommandPlace;
  try { place = await (held ? findCommandPlace(held) : own()); } catch (error) { return { refused: error instanceof Error ? error.message : String(error) }; }
  try { return { own: place, attachments: await existingWorkspaceAttachments(attached) }; } catch (error) { return attachmentRefusal(error); }
}

/**
 * The same look again once the command is prepared, and the last wait before
 * it starts: what is answered holds, for all of them at once, until the caller
 * next awaits something. What the first look found decides only whether it runs
 * in a worktree; where it runs, what it is told and what is mounted come from
 * this one.
 */
export async function confirmCommandPlaces(held: HeldLocation | null, attached: readonly IdentifiedAttachment[], first: CommandPlaces): Promise<CommandPlaces | { refused: string }> {
  const found = await findCommandPlaces(held, attached, async () => first.own);
  if ("refused" in found) return found;
  const { own, attachments } = found;
  // Finding them takes several waits, longer for one than for another, so all
  // they rest on is compared once more, together, and after that, without a
  // wait, that there still is no worktree where none was found.
  const refusal = await refusedUse([
    ...(held ? [{ places: [held.place], worktree: own.worktree, refusal: changedOf(held.location) }] : []),
    ...attachments.map(({ identified, worktree }) => ({ places: [identified], worktree, refusal: attachmentRefusal(new Error(ATTACHMENT_CHANGED)).refused })),
  ]);
  // A Task's worktree that came or went meanwhile: what the command asks about is no longer what it was let in for.
  // This Host itself makes and removes none while the command is there (`useTaskWorktrees`).
  const asked = held?.location.worktree;
  if (asked && (!own.worktree !== !first.own.worktree || (!own.worktree && hasTaskWorktree(held.location.workspace_location_id, asked.key)))) return { refused: changedOf(held.location) };
  return refusal === null ? found : { refused: refusal };
}
