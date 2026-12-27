import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeMemoryLimit, endBeforeDaemon, memoryLimitValue, setMemoryLimit } from "../src/memoryLimit.js";

describe("the memory limit a person types", () => {
  it.each([["70%", "70%"], ["24G", "24G"], ["24g", "24G"], ["3000M", "3000M"], ["off", "infinity"]])("%s", (typed, value) => {
    expect(memoryLimitValue(typed)).toBe(value);
  });
  it.each(["", "5%", "101%", "1G", "0G", "24", "24G\nExecStart=/bin/true", "default"])("refuses %j", (typed) => {
    expect(() => memoryLimitValue(typed)).toThrow(/memory limit/);
  });
});

describe.runIf(process.platform === "linux")("the installed service's memory limit", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  const file = () => join(root, "rainver-host.service.d", "memory.conf");
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rainver-memory-limit-"));
    env = { RAINVER_HOST_INSTALL_ROOT: "/opt/rainver-host", RAINVER_HOST_SYSTEMD_DIR: root };
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("is kept beside the unit and applied without a restart; default returns to the unit's own", async () => {
    const run = vi.fn(async () => "");
    await setMemoryLimit("50%", env, run);
    expect(await readFile(file(), "utf8")).toContain("[Service]\nMemoryMax=50%\n");
    await setMemoryLimit("off", env, run);
    expect(await readFile(file(), "utf8")).toContain("MemoryMax=infinity\nMemorySwapMax=infinity\n");
    await setMemoryLimit("default", env, run);
    expect(existsSync(file())).toBe(false);
    expect(run.mock.calls).toEqual([[["daemon-reload"]], [["daemon-reload"]], [["daemon-reload"]]]);
  });

  it("changes nothing for a refused value or a source checkout", async () => {
    const run = vi.fn(async () => "");
    await expect(setMemoryLimit("1%", env, run)).rejects.toThrow();
    await expect(setMemoryLimit("50%", { RAINVER_HOST_SYSTEMD_DIR: root }, run)).rejects.toThrow(/has none/);
    expect(existsSync(file())).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("says what systemd applies", async () => {
    await expect(describeMemoryLimit(env, async () => "MemoryCurrent=3221225472\nMemoryMax=36507222016\n")).resolves.toBe("Memory limit: 34.0 GiB. In use now: 3.0 GiB.");
    await expect(describeMemoryLimit(env, async () => "MemoryCurrent=[not set]\nMemoryMax=infinity\n")).resolves.toBe("Memory limit: none. In use now: unknown.");
  });

  it("marks a launched process to be ended before the daemon", async () => {
    const child = spawn("sleep", ["30"]);
    try {
      endBeforeDaemon(child.pid);
      expect((await readFile(`/proc/${child.pid}/oom_score_adj`, "utf8")).trim()).toBe("500");
    } finally { child.kill("SIGKILL"); }
  });
});
