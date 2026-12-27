import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/** Uses up what descriptors it may have, then spawns as for a read-only namespace: Node cannot even make the pipes. */
const SPAWNS = `
  import { spawn } from "node:child_process";
  import { openSync } from "node:fs";
  import { sendReadOnlyIpcFilter } from ${JSON.stringify(new URL("../src/readOnlyIpc.ts", import.meta.url).href)};
  process.stdout.write("");
  try { for (;;) openSync("/dev/null", "r"); } catch {}
  const child = spawn("/bin/true", [], { stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] });
  sendReadOnlyIpcFilter(child);
  child.on("error", (error) => process.stdout.write(error.code + " "));
  child.on("close", () => process.stdout.write("closed"));`;

it("leaves it to the child to say that it could not be made, and does not end the daemon", () => {
  const limited = ["-c", 'ulimit -n 64; exec "$0" --no-warnings --experimental-strip-types --input-type=module -e "$1"', process.execPath, SPAWNS];
  expect(execFileSync("/bin/sh", limited, { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" })).toBe("EMFILE closed");
});
