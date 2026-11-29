import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  developmentVerificationConfig, developmentVerificationContainerArgs, exportDevelopmentSnapshot,
} from "../src/developmentVerification.js";
import { captureWorkspaceTree } from "../src/gitDiff.js";

describe("development verification boundary", () => {
  it("uses an immutable local image and bounded scratch without host mounts or ports", () => {
    const image = "sha256:" + "a".repeat(64);
    const locationId = randomUUID();
    const env = { RAINVER_DEVELOPMENT_VERIFICATION_IMAGE: image, RAINVER_DEVELOPMENT_VERIFICATION_LOCATIONS: locationId };
    if (process.platform === "linux") expect(developmentVerificationConfig(env)).toEqual({ image, locations: [locationId] });
    expect(developmentVerificationConfig({ ...env, RAINVER_DEVELOPMENT_VERIFICATION_IMAGE: "latest" })).toBeNull();
    expect(developmentVerificationConfig({ ...env, RAINVER_DEVELOPMENT_VERIFICATION_LOCATIONS: "" })).toBeNull();
    const args = developmentVerificationContainerArgs(image, "rainver-test", ["browser", "/--privileged", ""]);
    expect(args).toEqual(expect.arrayContaining(["--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pull=never", "--user=1000:1000", "--memory=4g"]));
    expect(args.slice(0, args.indexOf(image))).not.toEqual(expect.arrayContaining(["--privileged"]));
    expect(args.some(value => /^--(mount|volume|publish|env)(=|$)/.test(value))).toBe(false);
    expect(args.slice(-3)).toEqual(["browser", "/--privileged", ""]);
  });

  it("captures uncommitted code without source credentials, ignored files or staging the user index", async () => {
    const dir = await mkdtemp(join(tmpdir(), "verification-test-"));
    try {
      const repo = join(dir, "repo");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
      execFileSync("git", ["init", "-q", repo]);
      await writeFile(join(repo, ".gitignore"), "ignored.txt\n");
      await writeFile(join(repo, "app.txt"), "before\n");
      await writeFile(join(repo, ".env"), "fixture_secret=synthetic\n");
      await writeFile(join(repo, ".npmrc"), "token=synthetic\n");
      git("add", ".");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
      await writeFile(join(repo, "app.txt"), "after\n");
      await writeFile(join(repo, "new.txt"), "new\n");
      await writeFile(join(repo, "ignored.txt"), "ignored\n");
      const tree = await captureWorkspaceTree(repo);
      expect(tree).toMatch(/^[a-f0-9]{40,64}$/);
      const archive = join(dir, "snapshot.tar");
      await exportDevelopmentSnapshot(repo, tree!, archive);
      const files = execFileSync("tar", ["-tf", archive], { encoding: "utf8" }).trim().split("\n");
      expect(files.sort()).toEqual([".gitignore", "app.txt", "new.txt"]);
      expect(execFileSync("tar", ["-xOf", archive, "app.txt"], { encoding: "utf8" })).toBe("after\n");
      expect(git("diff", "--cached", "--name-only")).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
