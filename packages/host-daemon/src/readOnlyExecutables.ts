import { accessSync, closeSync, constants, existsSync, openSync, readSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { filePaths, followPath, followPathAsNode, hostFile, hostLinkAt, hostLoads, LOOKS, mainPaths, manifestFor, readManifest, takenByNode, UNREADABLE, type NeededPackage, type NodePackage } from './namespacePaths.js';
import { inside, leadsFrom, readOnlyRootGuard } from './readOnlyWorkspace.js';

/**
 * What a read-only namespace has at `path`, which no link leads to: what is there
 * on the Host, a link with the same text (`link`), or a directory with nothing in
 * it (`empty`), for paths to lead through as they do on the Host. For what is only
 * `needed` nothing is put there: if Node would run another file than on the Host for
 * it, or load that one in another way, there is no namespace.
 */
export interface ReadOnlyPlace { path: string; link?: string; empty?: true; needed?: NeededPackage }

const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };
/** The file the system runs by that name: the first it can. One relative to the Run's own directory is there as that is. */
function findExecutable(name: string, path: string): string | null {
  if (name.includes(sep)) return isAbsolute(name) && existsSync(name) ? name : null;
  // Joined as text, not by `join`, which folds: Node is given that text for a script.
  return path.split(':').filter(isAbsolute).map(dir => `${dir}/${name}`).find(file => {
    try { accessSync(file, constants.X_OK); return isFile(file); } catch { return false; }
  }) ?? null;
}
/** What Node is run by; a shim in PATH has the name too. */
const namesNode = (command: string): boolean => /^node(?:js)?$/.test(basename(command));
/** Whether a command is Node: by its own name, or by that of the file it leads to. */
function isNode(command: string, path: string): boolean {
  const file = findExecutable(command, path);
  return namesNode(command) || (file !== null && namesNode(leadsFrom('/', file) ?? ''));
}
/** The Node that the system runs a script with, as its first line names it; null for any other file. */
function nodeOf(path: string): string | null {
  try {
    const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK), start = Buffer.alloc(256);
    try {
      const line = start.toString('latin1', 0, readSync(file, start, 0, start.length, 0)).split('\n')[0]!;
      return line.startsWith('#!') ? line.slice(2).split(/\s+/).find(word => (isAbsolute(word) || !word.includes(sep)) && namesNode(word)) ?? null : null;
    } finally { closeSync(file); }
  } catch { return null; }
}
/** `followPathAsNode` on the Host, null also for a path that is not there. */
function loadedFrom(...way: Parameters<typeof followPathAsNode>): string | null {
  try { return followPathAsNode(...way); } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}
/** What a namespace needs for a command with its arguments; an absolute first one can be what the command runs. */
export function launchRoots(command: string, args: readonly string[], env: Record<string, string>): ReadOnlyPlace[] {
  const [script] = args;
  return [...executableRoots(command, env), ...(script && isAbsolute(script) ? executableRoots(script, env, isNode(command, env.PATH ?? process.env.PATH ?? '')) : [])];
}
/**
 * What a namespace needs for an executable to run as it does on the Host: its
 * package with the declared dependencies, found through Node's own lookup, or its
 * directory, and the way there.
 *
 * Nothing gets another name. The system and Node follow the same text differently:
 * the system takes `..` from the directory reached so far, Node takes it as text,
 * for a script or a package it loads. So a path given to both can lead to two
 * files, and no other path does. Each file is bound where it really is, for the
 * one who gets there, and the links on the way and the directories a `..` goes
 * back from are there as well. A path then leads where it leads on the Host, or
 * nowhere if it does there.
 *
 * `byNode`: `command` is a script given to Node, which the system itself never
 * looks for by that text.
 */
export function executableRoots(command: string, env: Record<string, string>, byNode = false): ReadOnlyPlace[] {
  const roots = new Set<string>(), needed: NeededPackage[] = [], links = new Map<string, string>(), directories = new Set<string>();
  const seen = new Set<string>(), candidates = new Map<string, boolean>(), manifests = new Map<string, ReturnType<typeof readManifest>>();
  const searched = env.PATH ?? process.env.PATH ?? '';
  const safe = readOnlyRootGuard(env);
  const add = (path: string) => {
    if (!safe(path)) throw new Error('Executable binding would expose a login HOME; use a dedicated installation directory');
    roots.add(path);
  };
  const linkAt = (path: string): string | null => {
    const link = links.get(path) ?? hostLinkAt(path);
    if (link !== null) links.set(path, link);
    return link;
  };
  /**
   * Where the system gets by that path, null for nowhere. What is on the way is
   * there for that too: after a link that leads to itself neither it looks further
   * in PATH, nor Node for a package.
   */
  const bySystem = (path: string): string | null => {
    const led = leadsFrom('/', path);
    try {
      // The way ends at what cannot be gone back from.
      followPath(path, linkAt, directory => { accessSync(`${directory}/.`, constants.X_OK); directories.add(directory); });
    } catch (error) { if (led !== null) throw error; }
    return led;
  };
  /**
   * Where Node loads from what it is given by that path, null for nowhere. What it
   * has the system look for on the way is there as well.
   */
  const byNodeItself = (path: string): string | null => loadedFrom(path, linkAt, link => {
    const there = bySystem(link);
    if (!there) return false;
    if (statSync(there).isDirectory()) directories.add(there); else add(there);
    return true;
  });
  const packageRoot = (file: string): string | null => {
    for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
      if (!safe(dir)) return null;
      if (existsSync(join(dir, 'package.json'))) return dir;
    }
    return null;
  };
  /** The manifest that the system finds in a directory, null for none. */
  const manifestOf = (directory: string) => {
    const file = join(directory, 'package.json');
    if (!manifests.has(file)) manifests.set(file, readManifest(file));
    return manifests.get(file) ?? null;
  };
  const packageAt = (directory: string): NodePackage => {
    const manifest = manifestOf(directory), { main, exports } = manifest ?? {};
    return {
      directory,
      manifest: manifest && leadsFrom('/', join(directory, 'package.json')),
      main: typeof main === 'string' && main ? resolve(directory, main) : null,
      // Node takes any other `exports` as none.
      last: manifest === UNREADABLE || typeof exports === 'string' || (typeof exports === 'object' && exports !== null),
    };
  };
  /** A path given to Node to run: for a directory it does not look at `exports`. */
  const givenAt = (directory: string): NodePackage => ({ ...packageAt(directory), last: false });
  const addPackage = (entry: string) => {
    // Node reads the manifest through the system, and what that names from where it has the package itself.
    const found = bySystem(entry), loaded = byNodeItself(entry);
    for (const root of [found, loaded]) if (root) add(root);
    // One that Node does not load fails on the Host too, when it is used.
    if (!found || !loaded || seen.has(loaded)) return;
    if (seen.size >= 1024) throw new Error('Executable dependency closure exceeds read-only launch limit');
    seen.add(loaded);
    addDependencies(manifestOf(loaded) ?? manifestOf(found), join(loaded, 'package.json'));
  };
  /** Adds the packages that a manifest declares, as Node finds them for `file`. */
  const addDependencies = (manifest: Record<string, unknown> | null, file: string) => {
    const names = new Set([manifest?.dependencies, manifest?.optionalDependencies, manifest?.peerDependencies].flatMap(each => Object.keys(each ?? {})));
    const lookup = createRequire(file);
    for (const name of names) {
      if (!/^(@[^/]+\/)?[^/]+$/.test(name) || name === '..' || name === '.') continue;
      // With the slash also for one that has the name of a module of Node's own.
      const entries = (lookup.resolve.paths(`${name}/`) ?? [])
        // Of a HOME, and a Run has its own.
        .filter(directory => !/^\.node_(?:modules|libraries)$/.test(basename(directory)))
        .map(directory => join(directory, name));
      entries.some((entry, i) => addCandidate(entry, () => entries.slice(i + 1)));
    }
  };
  /**
   * Adds what Node looks at for a dependency. It looks for a file of it (`name/file`)
   * in each such directory in turn, up to a last one: whether that is this one.
   * `further` are those after it.
   */
  const addCandidate = (entry: string, further: () => string[]): boolean => {
    const known = candidates.get(entry);
    if (known !== undefined) return known;
    const found = packageAt(entry), { last } = found;
    candidates.set(entry, last);
    addPackage(entry);
    // Another package there can ask for this one too, so it is noted also if one is before it.
    need(found, further);
    if (last) return true;
    // Before a directory Node has a file of the name. It has none for `name/`.
    const file = filePaths(entry).find(isFile);
    for (const there of file ? [bySystem(file), byNodeItself(file)] : []) if (there) add(there);
    return false;
  };
  /** Whether a file is in a package by that path, with no link after that: it is there, as the package is. */
  const isWithin = (directory: string, path: string): boolean => {
    const place = leadsFrom('/', directory);
    return place !== null && inside(path, directory) && leadsFrom('/', path) === place + path.slice(directory.length);
  };
  /**
   * Notes a package if what Node takes for it, its manifest, or the one that the script
   * belongs to, is outside it. None is bound for that, nor is a link made on the way: it
   * could be any file. Without it Node can take another, also of a directory `further` up,
   * or run the script in another way.
   */
  const need = (found: NodePackage, further: () => string[]) => {
    const { directory, manifest, main, last } = found, place = leadsFrom('/', directory);
    const taken = LOOKS.dependency.flatMap(byName => takenByNode([found], hostFile, byName)?.path ?? []);
    const scripts = taken.flatMap(path => hostLoads(path) ?? []), theirs = scripts.flatMap(script => manifestFor(script, hostFile) ?? []);
    // In the package there is by each path what there is on the Host. `main` can also name a place outside where that has nothing.
    if ([...manifest ? [join(directory, 'package.json')] : [], ...taken].every(path => isWithin(directory, path))
      && theirs.every(path => place !== null && isWithin(place, path))
      && (last || !main || taken.some(path => mainPaths(main).includes(path)))) return;
    needed.push({ packages: [found, ...further().filter(entry => existsSync(dirname(entry))).map(packageAt)], as: 'dependency' });
  };
  const addProgram = (loaded: string) => {
    const root = packageRoot(loaded);
    if (root) addPackage(root);
    else add(safe(dirname(loaded)) ? dirname(loaded) : loaded);
  };
  /**
   * Adds the script that Node runs for that path, which it takes as text before it
   * has the system look: where it loads that from, null for none.
   */
  const addScript = (path: string): string | null => {
    const text = resolve(path), given = givenAt(text), file = takenByNode([given], hostFile, true)?.path;
    const isScript = file !== undefined && filePaths(text).includes(file);
    if (!isScript) addPackage(text);
    const found = file && bySystem(file), loaded = file && byNodeItself(file);
    if (!found || !loaded) return null;
    if (found !== loaded) add(found);
    // Its manifest can be a link to outside what is bound, and says how Node loads it.
    needed.push({ packages: [given], as: 'entry' });
    if (isScript) addProgram(loaded); else addMain(text, loaded);
    return loaded;
  };
  /**
   * Adds what Node runs of a directory given to it, which can be outside that: as
   * any program if it is not, else without a directory that has the given one too.
   */
  const addMain = (given: string, loaded: string) => {
    const manifest = manifestOf(given), places = [bySystem(given), byNodeItself(given)].filter(place => place !== null);
    // What it names is not known, and Node reads some that are not quite JSON.
    if (manifest === UNREADABLE) throw new Error('Cannot read the package.json of the directory given to Node');
    if (places.some(place => inside(loaded, place))) { addProgram(loaded); return; }
    const around = (directory: string) => [...places, leadsFrom('/', dirname(given))].some(place => place !== null && inside(place, directory));
    const root = packageRoot(loaded), directory = dirname(loaded);
    if (root && !around(root)) addPackage(root);
    else {
      add(safe(directory) && !around(directory) ? directory : loaded);
      // It says what kind of script that is.
      const kind = root && leadsFrom('/', join(root, 'package.json'));
      if (kind && inside(kind, root)) add(kind);
      if (root) addDependencies(manifestOf(root), loaded);
    }
    addDependencies(manifest, loaded);
  };
  // Also a tool that is there for another reason is found by PATH as on the Host.
  for (const directory of searched.split(':').filter(isAbsolute)) bySystem(directory);
  if (byNode) addScript(command);
  // A script adds the Node that runs it, which need not be this one.
  const programs = new Set([byNode ? null : command, process.execPath, env.CODEX_PATH, env.CLAUDE_CODE_EXECUTABLE].filter((p): p is string => !!p));
  for (const program of programs) {
    const path = findExecutable(program, searched), file = path && bySystem(path);
    if (!file) continue;
    const node = nodeOf(file);
    if (!node) { addProgram(file); continue; }
    programs.add(node);
    // The system reads its first line, and Node gets the path by which it was found.
    if (addScript(path) !== file) add(file);
  }
  return [
    ...[...roots].map(path => ({ path })),
    ...[...links].map(([path, link]) => ({ path, link })),
    ...[...directories].map(path => ({ path, empty: true as const })),
    ...needed.map(each => ({ path: each.packages[0]!.directory, needed: each })),
  ];
}
