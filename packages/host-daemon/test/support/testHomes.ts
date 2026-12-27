import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Vitest global setup: one directory for every worker's home, removed here because a worker is ended without a goodbye. */
export default function testHomes(): () => void {
  const root = mkdtempSync(join(tmpdir(), "rainver-host-test-homes-"));
  process.env.VITEST_HOMES = root;
  return () => rmSync(root, { recursive: true, force: true });
}
