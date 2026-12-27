import { homedir } from 'node:os';
import {sendReadOnlyIpcFilter} from './readOnlyIpc.js';
import { execFile, spawn } from 'node:child_process';
import { lstatSync, readdirSync, readlinkSync, realpathSync, existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { HostLaunchFrame } from '@rainver/protocol';
import type { StrictBind } from './strictNamespace.js';
export const readOnlyBinary = () => process.env.RAINVER_HOST_BWRAP ?? '/usr/bin/bwrap';
/**
 * Whether a paired Host must give a Run or a command a namespace, which it
 * otherwise runs natively: its workspace, or anything attached to it, is to be
 * read-only, and only a mount makes it so.
 */
export function needsReadOnlyNamespace(request: Pick<HostLaunchFrame, 'isolation' | 'workspace_access'>): boolean {
  return request.isolation?.sandbox_mode === 'read_only'
    || (request.workspace_access ?? []).some((attachment) => attachment.access_mode === 'read');
}
let cached: {
  at: number;
  binary: string;
  result: {
    supported: boolean;
    mechanism: 'bwrap-v1';
    reason: string | null;
  };
} | undefined;
let pending: Promise<{
  supported: boolean;
  mechanism: 'bwrap-v1';
  reason: string | null;
}> | undefined;
export function probeReadOnlyWorkspace() {
  if (cached && cached.binary === readOnlyBinary() && Date.now() - cached.at < 60000) return Promise.resolve(cached.result);
  if (pending) return pending;
  const binary = readOnlyBinary();
  pending = new Promise<{
    supported: boolean;
    mechanism: 'bwrap-v1';
    reason: string | null;
  }>(done => {
    const finish = (supported: boolean) => {
      const result = {
        supported,
        mechanism: 'bwrap-v1' as const,
        reason: supported ? null : 'Requires Linux x64/arm64, bubblewrap with seccomp and permitted mount/PID namespaces; configure this Host, then reconnect.'
      };
      cached = {
        at: Date.now(),
        binary,
        result
      };
      done(result);
    };
    if (process.platform !== 'linux'||!['x64','arm64'].includes(process.arch)) {
      finish(false);
      return;
    }
    const child = spawn(readOnlyBinary(), ['--seccomp','4','--die-with-parent', '--new-session', '--unshare-pid', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--', '/bin/true'], {
      stdio: ['ignore','ignore','ignore','ignore','pipe'],
      env: {
        PATH: '/usr/bin:/bin'
      }
    });
    sendReadOnlyIpcFilter(child);
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
    child.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    child.once('close', code => {
      clearTimeout(timer);
      finish(code === 0);
    });
  }).finally(() => {
    pending = undefined;
  });
  return pending;
}
/**
 * The path with every link in it resolved, by the system itself: `..` in a link
 * is the parent of the directory reached so far, not what its text folds to (as
 * `resolve` and plain `realpathSync` have it), which can be another directory.
 *
 * What is not there yet, also behind a link, keeps its name below the directory
 * it would be made in. A path that goes back up from something that is not there
 * leads nowhere: that throws `ENOENT` (`leadsTo`), never what it folds to.
 */
export function canonicalPath(path: string, links = 0): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const name = basename(path), parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || name === '..' || parent === path || links > 32) throw error;
    // Joined as text, not by `join`, which folds. Without a slash at its end, which would follow the link.
    const target = lstatSync(`${parent}/${name}`, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(`${parent}/${name}`) : null;
    if (target === null) return join(canonicalPath(parent, links), name);
    return canonicalPath(isAbsolute(target) ? target : `${parent}/${target}`, links + 1);
  }
}
/**
 * What `path` leads to, as something in `directory` names it; null when nothing
 * is there. As `canonicalPath`, not what its text folds to.
 */
export function leadsFrom(directory: string, path: string): string | null {
  try {
    // Joined as text, not by `join`, which folds.
    return realpathSync.native(isAbsolute(path) ? path : `${directory}/${path}`);
  } catch {
    return null;
  }
}
/** `canonicalPath`, or null for a path that leads nowhere, and so to nothing it could share with another. */
function leadsTo(path: string): string | null {
  try {
    return canonicalPath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export const inside = (a: string, b: string) => a === b || a.startsWith(b + sep);
/**
 * Reject writable shadows and preexisting inode aliases; new links across RO mounts fail EXDEV.
 *
 * `granted` are the directories the Run was given to write in: they may not
 * overlap either, but a link in one leads to the read-only mount, and a file
 * with several names is refused only if one is in there (`sharedFile`): package
 * managers make those as a matter of course.
 */
export function assertReadOnlyBinds(protectedPaths: readonly string[], binds: StrictBind[], granted: readonly string[] = []) {
  const protectedRoots = protectedPaths.map(canonicalPath);
  for (const bind of binds.filter(b => b.access === 'read_write')) {
    const root = canonicalPath(bind.path);
    if (protectedRoots.some(p => inside(root, p) || inside(p, root))) throw new Error('Read-only workspace overlaps writable runtime/profile/output. Choose a non-overlapping configured directory.');
    if (granted.includes(bind.path)) continue;
    let left = 100000;
    const visit = (path: string) => {
      if (--left < 0) throw new Error('Writable runtime state too large to verify safely for read-only execution');
      let stat;try{stat=lstatSync(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
      if (stat.isSymbolicLink()) {
        const target = leadsTo(path);
        if (target && protectedRoots.some(p => inside(target, p) || inside(p, target))) throw new Error('Writable runtime symlink reaches protected workspace');
        return;
      }
      if (stat.isFile() && stat.nlink > 1) throw new Error('Writable runtime state contains hard links; read-only execution refused');
      if (stat.isSocket()) return; // Named Unix clients are denied by the per-process seccomp filter.
      if (stat.isDirectory()){let names:string[];try{names=readdirSync(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}for(const name of names)visit(join(path,name));}
    };
    if (existsSync(root)) visit(root);
  }
}
/**
 * A file in one of `writable` that is also in one of `read`, by hard link: to
 * write in the one is to write in the other, whatever is mounted read-only.
 * Null when there is none. Checkouts are large, so others get their turn.
 */
export async function sharedFile(read: readonly string[], writable: readonly string[]): Promise<string | null> {
  let seen = 0;
  const find = async (roots: readonly string[], is: (inode: string) => boolean): Promise<string | null> => {
    const left = roots.map((root) => ({ root, path: canonicalPath(root) }));
    for (let next = left.pop(); next; next = left.pop()) {
      if (++seen % 2000 === 0) await new Promise((resume) => setImmediate(resume));
      const { root, path } = next, stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.nlink > 1 && is(`${stat.dev}:${stat.ino}`)) return relative(canonicalPath(root), path);
      if (!stat?.isDirectory()) continue;
      try {
        for (const name of readdirSync(path)) left.push({ root, path: join(path, name) });
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // Closed to this user, whom a Run runs as too, unless it is theirs to open.
        if (code !== 'ENOENT' && !(code === 'EACCES' && stat.uid !== process.getuid?.())) throw error;
      }
    }
    return null;
  };
  const inodes = new Set<string>();
  await find(read, (inode) => { inodes.add(inode); return false; });
  return inodes.size ? find(writable, (inode) => inodes.has(inode)) : null;
}
/** Include configured overlapping roots so aliases/nested Locations and managed cwd share the same lock. */
export function workspacePathLeaseKeys(cwd: string, roots: string[]) {
  const path = canonicalPath(cwd);
  return [...new Set([path, ...roots.map(leadsTo).filter((p): p is string => p !== null && (inside(path, p) || inside(p, path)))])].map(p => 'workspace-path:' + p);
}
export function workspaceGitDirectory(cwd: string): Promise<string | null> {
  return new Promise(done => execFile('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    timeout: 4000,
    maxBuffer: 8192,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_OPTIONAL_LOCKS: '0'
    }
  }, (error, out) => {try{done(error?null:canonicalPath(out.trim()));}catch{done(null);}}));
}
/** Never bind a HOME/ancestor as an executable root, including through aliases. */
export function readOnlyRootGuard(env: Record<string, string | undefined>) {
  const homes = [...new Set([homedir(), env.HOME].filter((p): p is string => !!p)
    .flatMap(p => [resolve(p), canonicalPath(p)]))];
  return (p: string) => [resolve(p), canonicalPath(p)].every(at => at !== sep && !homes.some(home => inside(home, at)));
}
/** Git filters also execute inside RO mounts; tree objects/index live only in disposable scratch. */
export async function captureReadOnlyBasis(cwd: string, gitCommon: string | null): Promise<string | null> {
  if (!gitCommon) return null;
  const {
    mkdtemp,
    mkdir,
    rm
  } = await import('node:fs/promises');
  const {
    tmpdir
  } = await import('node:os');
  const scratch = await mkdtemp(join(tmpdir(), 'rainver-read-basis-'));
  try {
    assertReadOnlyBinds([cwd, gitCommon], [{
      path: scratch,
      access: 'read_write'
    }]);
    await mkdir(join(scratch, 'objects'));
    await mkdir(join(scratch, 'home'));
    const {
      buildStrictNamespaceCommand
    } = await import('./strictNamespace.js');
    const plan = buildStrictNamespaceCommand({
      command: '/bin/sh',
      args: ['-c', 'set -e; git -c core.fsmonitor=false -c core.hooksPath=/dev/null read-tree HEAD; git -c core.fsmonitor=false -c core.hooksPath=/dev/null add --all; git write-tree'],
      cwd,
      home: join(scratch, 'home'),
      binds: [{
        path: scratch,
        access: 'read_write'
      }, {
        path: gitCommon,
        access: 'read_only'
      }],
      isolation: {
        sandbox_mode: 'read_only',
        egress_profile: 'none'
      },
      env: {
        PATH: '/usr/bin:/bin',
        GIT_INDEX_FILE: join(scratch, 'index'),
        GIT_OBJECT_DIRECTORY: join(scratch, 'objects'),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(gitCommon, 'objects')),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_OPTIONAL_LOCKS: '0'
      }
    });
    return await new Promise(done => {
      const child = spawn(readOnlyBinary(), ['--seccomp','4',...plan.args], {
        stdio: ['ignore', 'pipe', 'ignore', 'pipe','pipe'],
        env: plan.env
      });
      sendReadOnlyIpcFilter(child);
      let out = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      child.stdout?.on('data', b => {
        out += String(b);
        if (out.length > 1024) child.kill('SIGKILL');
      });
      child.once('error', () => {
        clearTimeout(timer);
        done(null);
      });
      child.once('close', code => {
        clearTimeout(timer);
        done(code === 0 && /^[a-f0-9]{40,64}$/.test(out.trim()) ? out.trim() : null);
      });
    });
  } finally {
    await rm(scratch, {
      recursive: true,
      force: true
    });
  }
}
