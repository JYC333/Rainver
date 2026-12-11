import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hostDaemonMeetsMinimumVersion, hostUploadAdmitted, MIN_HOST_DAEMON_VERSION } from "../src/modules/hosts/daemonCompatibility.js";

/**
 * Migration 0034 changes what the control plane confirms for Host uploads, and
 * a daemon from before it replays kept copies by older rules at each
 * `hello_ack`. The floor is what keeps such a daemon from reaching that ack.
 */
describe("Host daemon version floor across migration 0034", () => {
  it("is the version the daemon in this tree reports", () => {
    const daemon = JSON.parse(readFileSync(new URL("../../packages/host-daemon/package.json", import.meta.url), "utf8")) as { version: string };
    expect(daemon.version).toBe(MIN_HOST_DAEMON_VERSION);
    expect(MIN_HOST_DAEMON_VERSION).toBe("0.4.11");
  });

  it("refuses every build of the release before 0034's recovery rules, whatever its build id", () => {
    for (const version of ["0.4.10", "0.4.10+local-30926864448c", "unknown", ""]) {
      expect(hostDaemonMeetsMinimumVersion(version), version).toBe(false);
      expect(hostUploadAdmitted(version), version).toBe(false);
    }
    expect(hostDaemonMeetsMinimumVersion("0.4.11+local-abc")).toBe(true);
    expect(hostUploadAdmitted("0.5.0")).toBe(true);
    // Never acknowledged, so it never replayed: left to the Run binding checks.
    expect(hostUploadAdmitted(null)).toBe(true);
  });
});
