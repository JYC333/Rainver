import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

/** What a link has in it, null for what is none. */
type LinkAt = (path: string) => string | null;
/** The real file of the Host that the system finds by a path, null for none. */
type Found = (path: string) => string | null;

/**
 * Where the system gets by an absolute path: by each link from the directory
 * that has it, and by `..` from the directory reached so far. `left` is told each
 * directory that a `..` goes back from, which has to be there as well.
 */
export function followPath(path: string, linkAt: LinkAt, left: (directory: string) => void = () => {}): string {
  const rest = path.split("/");
  let at = "/";
  for (let followed = 0; rest.length > 0;) {
    const name = rest.shift()!;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      left(at);
      at = dirname(at);
      continue;
    }
    const next = join(at, name);
    // As many as the system follows.
    const target = followed < 40 ? linkAt(next) : null;
    if (target === null) {
      at = next;
      continue;
    }
    followed += 1;
    rest.unshift(...target.split("/"));
    if (isAbsolute(target)) at = "/";
  }
  return at;
}

/**
 * Where Node loads a file or package from that it has by a path: as its
 * `realpathSync`, which takes `..` as text. Before it follows a link it has the
 * system look for what is there (`found`); null when that is nothing. Node itself
 * does not end for a link that as text leads to itself: that is null too.
 */
export function followPathAsNode(path: string, linkAt: LinkAt, found: (link: string) => boolean): string | null {
  let at = "/", rest = resolve(path).split("/");
  for (let followed = 0; rest.length > 0;) {
    const next = join(at, rest.shift()!), target = linkAt(next);
    if (target === null) {
      at = next;
      continue;
    }
    if (!found(next) || ++followed > 1024) return null;
    [at, rest] = ["/", resolve(at, target, ...rest).split("/")];
  }
  return at;
}

/** The link that the Host has at a path; one that is not there throws. */
export const hostLinkAt: LinkAt = (path) => lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;

/** Thrown where it cannot be told what a namespace has at a path. */
const UNTOLD = new Error("What the namespace has at a path cannot be told");

/** What Node puts after a name in turn, if there is no file of it: its `require.extensions`. */
const withEnding = (text: string): string[] => [".js", ".json", ".node"].map((ending) => text + ending);
/** Where Node looks for a file by that text, before it looks for a directory: it takes the first there is. */
export const filePaths = (text: string): string[] => [text, ...withEnding(text)];
/** Where it looks for what `main` names, by the text that this is with its directory. */
export const mainPaths = (main: string): string[] => [...filePaths(main), ...withEnding(join(main, "index"))];

/** A directory where Node looks for a package, with what the Host has there. */
export interface NodePackage {
  directory: string;
  /** Its manifest, as the real file; null for none. */
  manifest: string | null;
  /** What that names in `main`, as an absolute path. */
  main: string | null;
  /** Whether Node looks no further by it: it says in `exports` what there is, or Node refuses it. */
  last: boolean;
}

/** What Node takes: a file by its path, or, for one that is `last`, what its manifest at that path gives. */
interface Taken { path: string; byManifest?: true }

/**
 * What Node takes for a name that it looks for in these directories in turn, null
 * if it fails. For `name/` it passes over a file of the name (`byName` is false).
 * In the order of Node's own look, which has no public form that neither caches nor
 * follows links without end, nor one for another namespace.
 */
export function takenByNode(packages: readonly NodePackage[], found: Found, byName: boolean): Taken | null {
  const first = (paths: string[]) => paths.find((path) => found(path) !== null);
  for (const { directory, manifest, main, last } of packages) {
    const path = join(directory, "package.json"), read = found(path);
    // One that has not been looked at.
    if (read !== null && read !== manifest) throw UNTOLD;
    if (read !== null && last) return { path, byManifest: true };
    const file = byName ? first(filePaths(directory)) : undefined;
    if (file) return { path: file };
    const named = read !== null && main !== null ? mainPaths(main) : [];
    const own = first([...named, ...withEnding(join(directory, "index"))]);
    if (own) return { path: own };
    if (named.length > 0) return null;
  }
  return null;
}

/** How Node comes to what it loads: it is given the path to run (`entry`), or code asks for the package. */
export type LoadedAs = "entry" | "dependency";
/** The ways in which it can look for each, as `byName` of `takenByNode`: only code can ask for `name/`. */
export const LOOKS: Readonly<Record<LoadedAs, readonly boolean[]>> = { entry: [true], dependency: [true, false] };

/** What Node has to get in a namespace, if it gets anything: what it gets on the Host. */
export interface NeededPackage {
  /** Where it looks for it: a dependency with those further up, or the path that it is given to run. */
  packages: readonly NodePackage[];
  as: LoadedAs;
}

export const hostFile: Found = (path) => {
  try { return statSync(path).isFile() ? realpathSync.native(path) : null; } catch { return null; }
};
/** Where Node loads from on the Host what it has by that path, null if it fails. */
export const hostLoads = (path: string): string | null => {
  try { return followPathAsNode(path, hostLinkAt, existsSync); } catch { return null; }
};

/** A manifest that Node refuses, or that cannot be read here. */
export const UNREADABLE: Record<string, unknown> = {};
/** The manifest in that file, null for none. */
export function readManifest(file: string): Record<string, unknown> | null {
  if (hostFile(file) === null) return null;
  try {
    const manifest: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (typeof manifest === "object" && manifest && !Array.isArray(manifest)) return manifest as Record<string, unknown>;
  } catch { /* as below */ }
  return UNREADABLE;
}
/**
 * The manifest that a file belongs to, by the path that Node loads the file from:
 * the first one up from there, but none of a `node_modules` or above it.
 */
export function manifestFor(file: string, found: Found): string | null {
  for (let at = dirname(file); basename(at) !== "node_modules"; at = dirname(at)) {
    const path = join(at, "package.json");
    if (found(path) !== null) return path;
    if (at === dirname(at)) break;
  }
  return null;
}
/**
 * What that says of how Node loads the file, to compare; null for nothing. For a script
 * it is the `type`, if the name does not say that. What `imports` and `exports` give the
 * script is not looked at: only the same manifest says the same.
 *
 * A file that is called just `.cjs` or `.mjs` has no ending for the loader of modules, so
 * the `type` counts there. Only an entry `.cjs` never comes to that loader; a dependency
 * does if code has `import` for it.
 *
 * Data and an addon are no scripts, and code gets them whatever a manifest says. But Node
 * reads that for any such entry, and has its loader of modules take that of a `module`:
 * it refuses data, and an addon if this Node has no support for that.
 */
function saidOf(path: string, found: Found, as: LoadedAs): string | null {
  const ending = extname(path), isScript = ending !== ".json" && ending !== ".node";
  if (!isScript && as === "dependency") return null;
  const place = manifestFor(path, found), file = place && found(place), manifest = file && readManifest(file);
  if (!manifest) return null;
  const { type, imports, exports } = manifest;
  if (manifest === UNREADABLE) return file;
  if (!isScript) return type === "module" ? type : null;
  if (imports != null || exports != null) return file;
  const isNamed = ending === ".cjs" || ending === ".mjs" || (as === "entry" && path.endsWith(".cjs"));
  return !isNamed && (type === "module" || type === "commonjs") ? type : null;
}

const inside = (path: string, directory: string) => path === directory || path.startsWith(directory === "/" ? "/" : `${directory}/`);

/**
 * Whether Node gets, in the namespace that these `bwrap` arguments make, the file
 * that it gets on the Host, and loads it in the same way, or gets none.
 * With none it fails when the code asks for it, which the code can expect; another
 * file, or the same in another way, it would run and not say so. The arguments
 * alone say what is there: a directory can be mounted at another path than its own,
 * and something over it. What cannot be told is taken for another file.
 */
export function namespaceKeeps(args: readonly string[]): (needed: NeededPackage) => boolean {
  /** In the order made: a mount with what it has of the Host, or that has its `own`, a link, or an empty directory. */
  const made: Array<{ at: string; host?: string | null; own?: true; link?: string }> = [];
  const placeAt = (path: string) => {
    for (let i = made.length - 1; i >= 0; i -= 1) {
      const place = made[i]!;
      if (place.link !== undefined ? place.at === path : place.host !== undefined && inside(path, place.at)) return place;
    }
    return null;
  };
  const isMade = (path: string) => made.some(({ at }) => inside(at, path));
  const hostPath = (path: string): string | null => {
    const place = placeAt(path);
    if (place?.own && !isMade(path)) throw UNTOLD;
    return place?.host ? join(place.host, relative(place.at, path)) : null;
  };
  const linkAt: LinkAt = (path) => {
    const host = hostPath(path);
    // One that cannot be looked at is found not to be there.
    try { return host ? hostLinkAt(host) : placeAt(path)?.link ?? null; } catch { return null; }
  };
  const isThere = (path: string) => {
    const host = hostPath(path);
    return host ? existsSync(host) : isMade(path);
  };
  const bySystem = (path: string): string | null => {
    let whole = true;
    const at = followPath(path, linkAt, (directory) => { whole &&= isThere(directory); });
    return whole && isThere(at) ? at : null;
  };
  /** The file of the Host at a path that has been followed, null for none. */
  const fileAt = (path: string | null): string | null => {
    const host = path === null ? null : hostPath(path);
    try { return host && !statSync(host).isDirectory() ? host : null; } catch { return null; }
  };
  const mountedAt = (path: string): string => {
    try { return bySystem(path) ?? path; } catch (error) { if (error === UNTOLD) return path; throw error; }
  };
  const read = (path: string): string | null => {
    try { return realpathSync.native(path); } catch { return null; }
  };
  for (let i = 0; i < args.length;) {
    const [op, first = "", second = ""] = args.slice(i, i + 3);
    if (op === "--ro-bind" || op === "--bind") made.push({ at: mountedAt(second), host: read(first) });
    else if (op === "--symlink") made.push({ at: second, link: first });
    else if (op === "--tmpfs") made.push({ at: first, host: null });
    else if (op === "--proc" || op === "--dev") made.push({ at: first, host: null, own: true });
    else if (op === "--dir") made.push({ at: first });
    else {
      i += 1;
      continue;
    }
    i += op === "--ro-bind" || op === "--bind" || op === "--symlink" ? 3 : 2;
  }
  const found: Found = (path) => fileAt(bySystem(path));
  /** Whether Node gets by the one what it gets on the Host by the other, or fails. */
  const isKept = (taken: Taken | null, outside: Taken | null, as: LoadedAs): boolean => {
    if (taken === null) return true;
    // Which file `exports` gives is not looked at.
    if (taken.byManifest) return outside?.byManifest === true && outside.path === taken.path;
    // Node has taken it, and fails if it does not get to it by its own rule.
    const path = followPathAsNode(taken.path, linkAt, (link) => bySystem(link) !== null), loaded = fileAt(path);
    if (path === null || loaded === null) return true;
    if (outside === null || outside.byManifest || hostLoads(outside.path) !== loaded) return false;
    // By whatever path Node has come to it.
    return saidOf(path, found, as) === saidOf(loaded, hostFile, as);
  };
  return ({ packages, as }) => {
    try {
      return LOOKS[as].every((byName) => isKept(takenByNode(packages, found, byName), takenByNode(packages, hostFile, byName), as));
    } catch (error) { if (error === UNTOLD) return false; throw error; }
  };
}
