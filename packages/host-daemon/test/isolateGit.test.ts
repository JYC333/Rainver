import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import isolateGit from "./support/isolateGit.js";

/**
 * Stands for Git 2.31, the oldest the daemon accepts, which has neither GIT_CONFIG_GLOBAL nor GIT_CONFIG_SYSTEM:
 * the latter is its /etc/gitconfig here, and `template` the template it was installed with. It is the first on
 * PATH and finds these, and the real Git, from its own place: a path written into the script would be shell text.
 */
const OLD_GIT = `#!/bin/sh
here="\${0%/*}"
unset GIT_CONFIG_GLOBAL
export GIT_CONFIG_SYSTEM="$here/gitconfig" GIT_TEMPLATE_DIR="\${GIT_TEMPLATE_DIR:-$here/template}" PATH="\${PATH#*:}"
exec git "$@"
`;

/** Every file under `dir`, with its bytes. */
async function contents(dir: string): Promise<Record<string, string>> {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  return Object.fromEntries(await Promise.all(files.map(async ({ parentPath, name }) => {
    const path = join(parentPath, name);
    return [path, await readFile(path, "base64")] as const;
  })));
}

describe.skipIf(process.platform === "win32")("the environment this suite's Git runs in", () => {
  let root: string;
  /** A repository of the person's. */
  let outer: string;
  /** The machine's temporary directory, inside that repository. */
  let temporary: string;
  /** What a Git hook of that repository hands the suite. */
  let machine: Record<string, string>;
  let started: Array<() => void> = [];

  /** The setup in this process, closed after the test at the latest. */
  function start(): () => void {
    const close = isolateGit();
    started.push(close);
    return close;
  }

  // No commit succeeds on this machine: Git signs it with a program that fails, and its template holds a hook that does.
  beforeEach(async () => {
    // The quote is in every path here, PATH included, as it may be in a person's.
    root = await mkdtemp(join(tmpdir(), "rainver-isolate-git's-"));
    outer = join(root, "outer");
    temporary = join(outer, "tmp");
    const [home, bin] = [join(root, "home"), join(root, "bin")];
    const hooks = join(bin, "template", "hooks");
    for (const directory of [temporary, join(home, "xdg", "git"), hooks]) await mkdir(directory, { recursive: true });
    for (const file of [join(home, ".gitconfig"), join(home, "xdg", "git", "config"), join(bin, "gitconfig")]) {
      await writeFile(file, "[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = /bin/false\n");
    }
    await writeFile(join(bin, "git"), OLD_GIT, { mode: 0o755 });
    await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const PATH = `${bin}${delimiter}${process.env.PATH}`;
    execFileSync("git", ["init", "-q", outer], { env: { PATH } });
    // The control for the template: that Git does use it.
    expect(await readdir(join(outer, ".git", "hooks"))).toEqual(["pre-commit"]);
    await writeFile(join(outer, "own.txt"), "own\n");
    machine = {
      PATH, HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), TMPDIR: temporary,
      GIT_DIR: join(outer, ".git"), GIT_INDEX_FILE: join(outer, ".git", "index"), GIT_TEMPLATE_DIR: join(bin, "template"),
    };
  });

  afterEach(async () => {
    for (const close of started.splice(0).reverse()) close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  /**
   * The suite as that Git hook would start it. A Vitest run of its own, because `support/isolateGit.ts` acts
   * before any test process exists. When it fails to, the tests may still pass: what shows it is the repository
   * the environment named.
   */
  it("keeps this suite's Git out of the repository and configuration of whoever runs it", async () => {
    const before = await contents(outer);
    // This file's cases commit, let the daemon write objects through an index of its own, and ask outside any repository.
    const run = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--no-cache", "test/gitDiff.test.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", env: machine,
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(await contents(outer)).toEqual(before);
    expect(await readdir(temporary)).toEqual([]);
  });

  /** The repository Git finds from `cwd`. */
  function repositoryAt(cwd: string): string | null {
    const found = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
    return found.status === 0 ? found.stdout.trimEnd() : null;
  }

  async function linkTo(target: string, name: string): Promise<string> {
    await symlink(target, join(root, name));
    return join(root, name);
  }

  it.each([
    ["relative", async () => relative(process.cwd(), temporary)],
    ["a link", () => linkTo(temporary, "link")],
    ["a link whose name a list of paths would split", () => linkTo(temporary, `a${delimiter}link`)],
  ])("finds no repository around a temporary directory that is %s", async (_, given) => {
    vi.stubEnv("TMPDIR", await given());
    // The control: there is one to find.
    expect(repositoryAt(temporary)).toBe(outer);
    start();
    expect(tmpdir()).toBe(temporary);
    expect(repositoryAt(temporary)).toBeNull();
    expect(repositoryAt(await mkdtemp(join(tmpdir(), "case-")))).toBeNull();
  });

  /** Names only, because a failure prints them and the values may be the person's. */
  function changedSince(before: NodeJS.ProcessEnv): string[] {
    return Object.keys({ ...before, ...process.env }).filter((name) => process.env[name] !== before[name]);
  }

  it.each([
    ["is one a list of paths would split", async (path: string) => path],
    ["links to one", (path: string) => linkTo(path, "link")],
  ])("refuses a temporary directory that %s, before it changes anything", async (_, given) => {
    const divided = join(outer, `temp${delimiter}area`);
    await mkdir(divided);
    vi.stubEnv("TMPDIR", await given(divided));
    const [before, listeners] = [{ ...process.env }, process.listeners("exit")];
    expect(start).toThrow(`The temporary directory cannot be ${divided}`);
    expect(changedSince(before)).toEqual([]);
    expect(process.listeners("exit")).toEqual(listeners);
    expect(await readdir(divided)).toEqual([]);
  });

  it("isolates every restart in watch mode anew, and leaves nothing of the one before", async () => {
    for (const [name, value] of Object.entries(machine)) vi.stubEnv(name, value);
    const [before, listeners] = [{ ...process.env }, process.listeners("exit")];
    let closeAgain = () => {};
    for (let run = 1; run <= 3; run += 1) {
      const close = start();
      // A second call, by now for a setup that is over, does not undo this one.
      closeAgain();
      closeAgain = close;
      const repository = await mkdtemp(join(tmpdir(), "case-"));
      execFileSync("git", ["init", "-q"], { cwd: repository });
      expect(await readdir(join(repository, ".git", "hooks"))).toEqual([]);
      await rm(repository, { recursive: true });
      expect(await readdir(temporary)).toHaveLength(1);

      close();
      expect(changedSince(before)).toEqual([]);
      expect(process.listeners("exit")).toEqual(listeners);
      expect(await readdir(temporary)).toEqual([]);
    }
  });

  it("removes its directory when the process exits without closing", async () => {
    const script = "const { default: isolateGit } = await import(process.argv[1]); isolateGit(); console.log(process.env.HOME); process.exit(3);";
    const run = spawnSync(process.execPath, ["--input-type=module", "--eval", script, new URL("./support/isolateGit.ts", import.meta.url).href], {
      encoding: "utf8", env: { ...process.env, TMPDIR: temporary },
    });
    expect(run.status, run.stderr).toBe(3);
    expect(run.stdout).toContain(join(temporary, "rainver-host-tests-"));
    expect(await readdir(temporary)).toEqual([]);
  });
});
