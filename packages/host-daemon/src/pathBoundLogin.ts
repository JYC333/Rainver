import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { PATH_BOUND_LOGINS, type HostLaunchProviderBinding, type RuntimeStateBoundary } from "@rainver/protocol";

type Layout = NonNullable<RuntimeStateBoundary["path_bound_login"]>;

// No directory discovery, token parsing, or account guessing. In particular,
// a logged-out region can retain a status file without a credential.
function loginFiles(runtime: string, home: string, layout: Layout): string[][] {
  const spec = PATH_BOUND_LOGINS[layout];
  if (runtime !== spec.runtime || !isAbsolute(home)) throw new Error("Unexpected login layout");
  return spec.accounts.map(account => spec.files.map(file =>
    join(home, spec.root, spec.locks, account, file),
  )).filter(files => files.every(file => {
    const info = lstatSync(file, { throwIfNoEntry: false });
    return info?.isFile() && realpathSync(file) === file
      && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
  }));
}

export function hasPathBoundLogin(runtime: string, home: string, layout: Layout): boolean {
  try {
    return loginFiles(runtime, home, layout).length === 1;
  } catch {
    return false;
  }
}

export interface PathBoundLogin {
  profile: string;
  root: string;
  locks: string;
  files: string[];
  cache?: string;
  env: Record<string, string>;
}

export function preparePathBoundLogin(
  runtime: string, binding: HostLaunchProviderBinding, profileDir: string, home: string | null,
): PathBoundLogin {
  const layout = binding.login_link?.path_bound_login;
  if (!layout || !home || binding.credential_source !== "host_login" || process.platform !== "linux") {
    throw new Error("A path-bound login needs a Linux Host with bubblewrap and an installation login");
  }
  const spec = PATH_BOUND_LOGINS[layout];
  if (!new RegExp(`/${runtime}/ambient([.][a-f0-9]{10})?$`, "u").test(binding.profile_key) || binding.files.length || Object.keys(binding.env).length
      || Object.keys(binding.profile_env).length !== spec.selectors.length
      || !spec.selectors.every(key => binding.profile_env[key] === spec.root)) {
    throw new Error("Invalid path-bound profile");
  }
  const candidates = loginFiles(runtime, home, layout);
  if (candidates.length !== 1) {
    throw new Error("Expected one private file login. Check the installation's signed-in account and region.");
  }
  const root = join(home, spec.root);
  const profile = join(profileDir, spec.root);
  if (profile === root || profile.startsWith(root + sep) || root.startsWith(profile + sep)
      || !isAbsolute(profileDir)) throw new Error("Unsafe profile directory");
  for (const dir of [profileDir, profile, join(profile, spec.locks)]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir) throw new Error("Unsafe profile directory");
  }
  const env: Record<string, string> = Object.fromEntries(spec.selectors.map(key => [key, root]));
  const cache = join(home, spec.cache);
  const cached = lstatSync(cache, { throwIfNoEntry: false })?.isDirectory() && realpathSync(cache) === cache;
  if (cached) env[spec.cacheEnv] = cache;
  return { profile, root, locks: join(root, spec.locks), files: candidates[0]!, env, ...(cached ? { cache } : {}) };
}

// Account ids may depend on the absolute path. Keep that name inside the
// process, with the Agent's own backing directory. A fresh lock area avoids
// writing credentials or even mount placeholders into persistent profiles.
export function pathBoundMounts(login: PathBoundLogin): string[] {
  return [
    "--bind", login.profile, login.root,
    "--perms", "0700", "--tmpfs", login.locks,
    ...login.files.flatMap(file => ["--ro-bind", file, file]),
    ...(login.cache ? ["--ro-bind", login.cache, login.cache] : []),
  ];
}
