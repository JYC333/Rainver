import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

/**
 * Vitest's global setup. Git that inherits this environment, whether a test,
 * the daemon code under test or a child of theirs starts it, takes nothing
 * from the machine: no repository, index or object store named by a `GIT_*`
 * variable (a Git hook that runs this suite exports them, and the fixtures'
 * commits went there while the tests passed), no signing, hook, filter, ignore
 * or template of the person's, and no repository the temporary directory
 * happens to be in. A process given an environment of its own has only what
 * that environment carries.
 *
 * It runs before the workers start and they inherit this environment, so a case
 * that is about one of these variables just sets it. HOME is part of it because
 * Git 2.31, which the daemon supports, has no `GIT_CONFIG_GLOBAL`.
 * This HOME is removed once the workers have ended, so a case can leave in it what may still be in use.
 *
 * Vitest calls the function it returns when it closes, and before each restart
 * in watch mode: the next setup starts from the person's environment again.
 */
export default function isolateGit(): () => void {
  // One absolute path without links, because tests work in many directories. It has to fit in a list of paths:
  // Git's ceilings are one, and so is the PATH some tests put a directory of theirs on.
  const temporary = realpathSync.native(tmpdir());
  if (temporary.includes(delimiter)) {
    throw new Error(`The temporary directory cannot be ${temporary}: Git splits GIT_CEILING_DIRECTORIES at "${delimiter}", so the tests' Git could work in a repository around it. Set TMPDIR to a directory without "${delimiter}" in its real path.`);
  }

  const root = mkdtempSync(join(temporary, "rainver-host-tests-"));
  const remove = () => rmSync(root, { recursive: true, force: true });
  // For a run that exits without closing. A signal that ends the process directly leaves the directory behind.
  process.once("exit", remove);
  const home = join(root, "home");
  // The parts of Git's own template that tests write to, without what else this machine's may hold.
  const template = join(root, "git-template");
  for (const directory of [home, join(template, "hooks"), join(template, "info")]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(template, "info", "exclude"), "");

  const own: Record<string, string> = {
    TMPDIR: temporary,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: template,
    // Git started in the temporary directory itself heeds only a ceiling above it.
    GIT_CEILING_DIRECTORIES: [dirname(temporary), temporary].join(delimiter),
  };
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("GIT_") || name === "XDG_CONFIG_HOME");
  const before = [...new Set([...inherited, ...Object.keys(own)])].map((name) => [name, process.env[name]] as const);
  for (const name of inherited) delete process.env[name];
  Object.assign(process.env, own);

  return () => {
    // Emptied, so that a second call cannot undo a later setup.
    for (const [name, value] of before.splice(0)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    // Last, so that a removal that fails here is tried again at exit.
    remove();
    process.off("exit", remove);
  };
}
