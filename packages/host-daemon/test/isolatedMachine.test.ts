import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { configDir } from "../src/config.js";
import { isolatedEnvironment } from "./support/isolatedMachine.js";

describe("the machine a daemon test sees", () => {
  it("is an empty home of its own, also for the daemon's default config directory", () => {
    expect(dirname(homedir())).toBe(process.env.VITEST_HOMES);
    expect(readdirSync(homedir())).toEqual([]);
    expect(configDir()).toBe(join(homedir(), ".rainver-host"));
    expect(Object.keys(process.env).filter(key => /^(RAINVER|CLAUDE|ANTHROPIC|OPENAI|CODEX|LARK|SSH|DBUS|XDG)/.test(key))).toEqual([]);
  });

  it("still has the Git isolation of the whole run", () => {
    expect(Object.keys(process.env).filter(key => key.startsWith("GIT_")).sort())
      .toEqual(["GIT_ATTR_NOSYSTEM", "GIT_CEILING_DIRECTORIES", "GIT_CONFIG_NOSYSTEM", "GIT_TEMPLATE_DIR"]);
  });

  it("keeps only named variables, so an unknown one never leaks", () => {
    const live = {
      PATH: "/bin", LC_ALL: "C", HOME: "/home/me", RAINVER_HOST_CONFIG_DIR: "/live", RAINVER_HOST_INSTALL_ROOT: "/live",
      CLAUDE_CONFIG_DIR: "/live", CLAUDE_CODE_MESSAGING_TOKEN: "secret", SOMETHING_NEW: "live", GIT_DIR: "/live", DBUS_SESSION_BUS_ADDRESS: "bus",
    };
    expect(isolatedEnvironment(live, "/tmp/h")).toEqual({ PATH: "/bin", LC_ALL: "C", HOME: "/tmp/h", USERPROFILE: "/tmp/h" });
    // The containment tests are asked for by name and need the real user session to start their units.
    expect(isolatedEnvironment({ ...live, SOURCE_EXECUTION_OS_SMOKE: "1" }, "/tmp/h")).toHaveProperty("DBUS_SESSION_BUS_ADDRESS", "bus");
  });
});
