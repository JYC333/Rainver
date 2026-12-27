import { accessSync, constants, lstatSync, readFileSync, readlinkSync, statSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig, workspacesRoot } from "./config.js";
import { resolveLocationCwd } from "./execution.js";
import { canonicalPath, leadsFrom, workspaceGitDirectory } from "./readOnlyWorkspace.js";
import { checkLocationRepository, readSmallRegularFile, type LocationRepositoryCheck } from "./taskWorktree.js";

/** How a frame names a Location: registered with this Host, or below the shared workspace root. */
interface LocationName {
  workspace_location_id?: string | undefined;
  workspace_relative_path?: string | undefined;
}

/**
 * A place a Run uses as it is — its own workspace or an attachment — as found
 * at one moment. Leases are taken on it, and every later look must find the
 * same, so that nothing the Host has not admitted is ever used instead.
 */
export interface IdentifiedPlace {
  /** The Location it was found by; null for a directory of this Host's own, which only its path names. */
  location: LocationName | null;
  /** As the Location names it, a link not resolved: what the Run is told. Null when it names nothing here. */
  path: string | null;
  /** `path` with its links resolved: what this Host leases, reads and mounts. Null when that cannot be told. */
  directory: string | null;
  /** The canonical Git common directory there; null when it is not in a repository. */
  repository: string | null;
  /** What it is to a Task that is to get a worktree of it; null when that was not asked. */
  checkout: LocationRepositoryCheck | null;
}
/** What Git says of a place. Unlike the rest it may rightly change while a Run waits: the one before it can commit there. */
type PlaceGit = Pick<IdentifiedPlace, "repository" | "checkout">;

/** A place as a Run gets it. */
export interface PlaceMount {
  /** What the Run is told. In a namespace it is the one of the two that exists. */
  path: string;
  /** The directory that is at `path`, no link in it: what is mounted there, and where the Run's inputs are looked up. */
  directory: string;
}

/** What a Run is told when its own Location is not where it was admitted. */
export const LOCATION_CHANGED = "workspace_location_changed";

/** The Locations registered with this Host now. A Run can wait long enough for one to be unregistered. */
export async function registeredWorkspaces(): Promise<Record<string, string>> {
  return (await loadConfig())?.workspaces ?? {};
}

function lookUp(place: Pick<IdentifiedPlace, "location" | "path">, workspaces: Record<string, string>): Pick<IdentifiedPlace, "path" | "directory"> {
  const path = place.location
    ? resolveLocationCwd(workspaces, place.location.workspace_location_id, place.location.workspace_relative_path, workspacesRoot())
    : place.path;
  let directory: string | null = null;
  try { directory = path && canonicalPath(path); } catch { /* No directory; taking a lease on such a path fails. */ }
  return { path, directory };
}

/** What a small file of Git's says, without the end of its line, also through a link. Null when there is nothing to read. */
function saidIn(directory: string, name: string): string | null {
  const file = leadsFrom(directory, name);
  return (file && readSmallRegularFile(file) || null)?.replace(/[\r\n]+$/, "") ?? null;
}

/** What is at the path, or, with `lstatSync`, the link that is there; null when that cannot be told. */
function statAt(path: string, stat: typeof statSync | typeof lstatSync = statSync): Stats | null {
  try { return stat(path); } catch { return null; }
}

/** Whether HEAD there can name something, as it does in every repository. An old one can have a link for it, to a ref that need not be there yet. */
function hasHead(directory: string): boolean {
  try { if (readlinkSync(join(directory, "HEAD")).startsWith("refs/")) return true; } catch { /* No link. */ }
  return /^(?:ref:\s*refs\/|[\da-fA-F]{40})/.test(saidIn(directory, "HEAD") ?? "");
}

/**
 * The repository a directory is to Git, bare or as the `.git` of one: which
 * directory it is, and which has the objects and refs, that `commondir` names in
 * the entry of a linked worktree. Null when it is none, and Git looks further.
 * It is found as Git finds it, so a file of a project says nothing by its name:
 * only with a HEAD that can name something is there a `commondir` to read, and
 * only with objects and refs it can enter is it a repository. What HEAD names is
 * not told, as a commit or a branch changes that, nor how `commondir` is written.
 */
function repositoryIn(directory: string): string | null {
  if (!hasHead(directory)) return null;
  let common = directory;
  if (statAt(join(directory, "commondir"), lstatSync)) {
    const said = saidIn(directory, "commondir"), led = said === null ? null : leadsFrom(directory, said);
    // Git gives up on one it cannot read or follow. But it follows a path of which only the end is not there, to no objects.
    if (!led) return said !== null && leadsFrom(directory, dirname(said)) ? null : "unusable";
    common = led;
  }
  try {
    for (const part of ["objects", "refs"]) accessSync(join(common, part), constants.X_OK);
    return [common, ...[directory, common].flatMap((path) => { const { dev, ino } = statSync(path, { bigint: true }); return [dev, ino]; })].join();
  } catch {
    return null;
  }
}

/**
 * What Git finds from a directory, as it is on disk: the first one, there or
 * above, with a `.git` that is a repository or a file, which must lead to one,
 * or that is itself a repository. Git looks no further, so nothing above that
 * is told. Read without a wait, so an answer of Git, which takes a while to
 * come, still holds for as long as this is what it was before Git was asked. No
 * commit changes it: what the first one does is `unbornMarks`.
 */
function repositoryMarks(directory: string): string {
  for (let at = directory, below = ""; at !== below; below = at, at = dirname(at)) {
    const dotGit = join(at, ".git");
    if (statAt(dotGit)?.isFile()) {
      const pointer = /^gitdir: ([^]+)$/.exec(saidIn(at, ".git") ?? "")?.[1], entry = pointer ? leadsFrom(at, pointer) : null;
      return [at, entry, entry && repositoryIn(entry)].join();
    }
    const found = repositoryIn(dotGit) ?? repositoryIn(at);
    if (found) return [at, found].join();
  }
  return "";
}

/**
 * The same for the answer that a repository has no commit yet, which has a Task
 * work in the checkout: HEAD and each ref it leads to, the last of which is not
 * there, and where Git keeps refs that have no file of their own. A commit that
 * HEAD comes to name changes one of them, on whatever branch and however stored.
 */
function unbornMarks(gitDirectory: string): string {
  const mark = (path: string) => {
    try {
      const { ino, size, mtimeNs, ctimeNs } = statSync(join(gitDirectory, path), { bigint: true });
      return [ino, size, mtimeNs, ctimeNs].join();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code;
    }
  };
  const next = (ref: string) => {
    try { return /^ref:\s*(.+?)\s*$/.exec(readFileSync(join(gitDirectory, ref), "utf8"))?.[1]; } catch { return undefined; }
  };
  const refs: string[] = [];
  // Git follows no more than five.
  for (let ref: string | undefined = "HEAD"; ref && refs.length <= 5; ref = next(ref)) refs.push(ref);
  return [...refs, "packed-refs", "reftable/tables.list"].map(mark).join("|");
}

async function askGit(directory: string, forTask: boolean): Promise<PlaceGit> {
  const [repository, checkout] = await Promise.all([workspaceGitDirectory(directory), forTask ? checkLocationRepository(directory) : null]);
  return { repository, checkout };
}

async function identify(named: Pick<IdentifiedPlace, "location" | "path">, workspaces: Record<string, string>, forTask = false): Promise<IdentifiedPlace> {
  const { path, directory } = lookUp(named, workspaces);
  // Asked of the directory just found: the link may lead elsewhere by now.
  return { location: named.location, path, directory, ...(path ? await askGit(directory ?? path, forTask) : { repository: null, checkout: null }) };
}

/** `forTask`: a Task is to get a worktree of it, if it is a checkout that can give one. */
export const identifyLocation = ({ workspace_location_id, workspace_relative_path }: LocationName, workspaces: Record<string, string>, forTask = false): Promise<IdentifiedPlace> =>
  identify({ location: { workspace_location_id, workspace_relative_path }, path: null }, workspaces, forTask);

/** A directory this Host made or keeps itself. */
export const identifyDirectory = (path: string): Promise<IdentifiedPlace> => identify({ location: null, path }, {});

/**
 * Each place as it is now. `elsewhere`: it is another directory, or none, by
 * now. Git is asked of the directory it was found to be, wherever it leads
 * since, so `git` is never that of another place. One where a repository came
 * or went while this looked, or got the first commit a Task's worktree needs, is
 * `changed`, whether Git saw it or not. What is answered holds until the caller
 * next awaits something.
 */
export async function lookAgain<T extends IdentifiedPlace>(places: readonly T[]): Promise<Array<{ was: T; elsewhere: boolean; git: PlaceGit; changed: boolean }>> {
  const marksOf = ({ directory, checkout }: T) => directory && [
    repositoryMarks(directory),
    // To a Task it is a checkout by any `.git` directory, also by one Git passes over (`checkLocationRepository`).
    checkout && statAt(join(directory, ".git"), lstatSync)?.isDirectory(),
    checkout?.kind === "no_commit" && unbornMarks(join(directory, ".git")),
  ].join("|");
  const marks = places.map(marksOf);
  const answers = await Promise.all(places.map(({ directory, checkout }): Promise<PlaceGit> | PlaceGit =>
    directory ? askGit(directory, checkout !== null) : { repository: null, checkout: null }));
  const workspaces = await registeredWorkspaces();
  // After the last wait, and for all of them at once: asking Git takes a while, longer for one than for another.
  return places.map((was, index) => {
    const now = lookUp(was, workspaces), git = answers[index]!;
    const elsewhere = now.path !== was.path || now.directory !== was.directory;
    return { was, elsewhere, git, changed: elsewhere || marksOf(was) !== marks[index] || git.repository !== was.repository || git.checkout?.kind !== was.checkout?.kind };
  });
}
