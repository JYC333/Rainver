import { existingTaskWorktree, ownEntry } from "./taskWorktree.js";
import { lookAgain, type IdentifiedPlace } from "./locationPlace.js";
import { leadsFrom } from "./readOnlyWorkspace.js";
import { scopedDirectory } from "./workspaceScope.js";

/** A worktree of this Host's as a Run or a command uses it: where in it, and what of its repository goes with it. All of one look. */
export interface WorktreePlace {
  root: string;
  /** Its own entry in the repository. */
  entry: string;
  gitCommonDir: string;
  /** The directory of it that is used: `subpath` in it, or all of it. */
  directory: string;
  subpath: string | undefined;
}

/** What is asked for: a worktree of this Location, by its key. */
interface WorktreeName {
  workspace_location_id: string;
  key: string;
  subpath: string | undefined;
}

/**
 * The worktree a command names, looked for in the repository at `from`; null
 * when there is none. It is only used in the repository the command holds: an
 * alignment of another would not be kept out, nor would its quarantine have
 * refused the command. One of another is refused as `changed`.
 */
export async function findWorktree(from: string, { workspace_location_id, key, subpath }: WorktreeName, repository: string | null, changed: string): Promise<WorktreePlace | null> {
  const found = await existingTaskWorktree(from, workspace_location_id, key);
  if (!found) return null;
  if (found.gitCommonDir !== repository) throw new Error(changed);
  return { ...found, directory: scopedDirectory(found.root, subpath), subpath };
}

/**
 * The entry a worktree is to be used by: the paths between the two and the
 * repository lead there on disk, not only as text. Whether Git can use it, only
 * Git says.
 */
export const usedEntry = ({ root, gitCommonDir }: Pick<WorktreePlace, "root" | "gitCommonDir">) => ownEntry({ root, gitCommonDir }, root, leadsFrom);

/** The worktree a launch has at `root`, by the entry that is its own there now; `unverified` is what it is refused with if there is none. */
export function ownedWorktree({ root, gitCommonDir }: Pick<WorktreePlace, "root" | "gitCommonDir">, subpath: string | undefined, unverified: string): WorktreePlace {
  const entry = usedEntry({ root, gitCommonDir });
  if (!entry) throw new Error(unverified);
  return { root, entry, gitCommonDir, directory: scopedDirectory(root, subpath), subpath };
}

/** A directory that needs no Location to be found, as it is to be looked at again. */
export const identifiedAs = (directory: string, repository: string | null): IdentifiedPlace => ({ location: null, path: directory, directory, repository, checkout: null });

/** What a Run or a command is about to use, as it was found, and what it is refused with if that is not so any more. */
export interface PlaceUse {
  /** What it rests on besides the worktree. For a worktree that was made for it that is nothing: wherever the Location leads by now, it is there. */
  places: readonly IdentifiedPlace[];
  worktree: WorktreePlace | null;
  refusal: string;
  /** Instead, if the worktree is not its repository's own by the same entry, or Git can do nothing with it. */
  entryRefusal?: string;
}

/**
 * The refusal of the first of `uses` that is not what it was found to be; null
 * if all are. It is the last wait before they are used: what is answered holds,
 * for all of them at once, until the caller next awaits something.
 *
 * Looks taken one after another would let the first go stale during the next.
 * So there is one (`lookAgain`), for all the places and the top of every
 * worktree, and after that, without a wait, what Git does not tell: whether a
 * worktree is still the repository's by the same entry, as it answers alike for
 * two worktrees of a repository, and whatever the entry leads back to, and
 * whether the directory used is still one in it, not reached through a link.
 */
export async function refusedUse(uses: readonly PlaceUse[]): Promise<string | null> {
  // The top of a worktree: where in it something is may rightly become a repository of its own.
  const all = uses.map((use) => ({ ...use, top: use.worktree && identifiedAs(use.worktree.root, use.worktree.gitCommonDir) }));
  const looks = await lookAgain(all.flatMap(({ places, top }) => top ? [...places, top] : places));
  const moved = new Set(looks.flatMap(({ was, changed }) => changed ? [was] : []));
  for (const { places, worktree, top, refusal, entryRefusal = refusal } of all) {
    if (worktree && (moved.has(top!) || usedEntry(worktree) !== worktree.entry)) return entryRefusal;
    if (places.some((place) => moved.has(place)) || (worktree && !directoryHolds(worktree))) return refusal;
  }
  return null;
}

function directoryHolds({ root, directory, subpath }: WorktreePlace): boolean {
  try { return scopedDirectory(root, subpath) === directory; } catch { return false; }
}
