import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject } from "vitest";
import "./sharedPostgres.js";
import { verificationPostgres } from "./verificationPostgres.js";

export function postgresFixtureCommand(connectionUri: string) {
  const container = inject("sharedPostgres").containerId;
  const uri = new URL(connectionUri);
  const identity = ["-U", decodeURIComponent(uri.username), "-d", decodeURIComponent(uri.pathname.slice(1))];
  const endpoint = new URL(verificationPostgres.uri);
  if (!container && (uri.host !== endpoint.host
    || uri.username !== endpoint.username || uri.password || uri.protocol !== endpoint.protocol || uri.search || uri.hash
    || !/^[0-9a-f]{32}$/.test(process.env.RAINVER_TEST_POSTGRES_JOB_TOKEN ?? ""))) {
    throw new Error("Shared PostgreSQL fixture transport required");
  }
  const managedArgs = ["-h", endpoint.hostname, "-p", endpoint.port];
  return {
    container,
    user: identity[1]!,
    env: container ? process.env : { ...process.env, PGHOST: endpoint.hostname, PGHOSTADDR: endpoint.hostname, PGPORT: endpoint.port },
    exec(command: "psql" | "pg_dump" | "pg_restore", args: string[], options?: Pick<ExecFileSyncOptions, "input" | "maxBuffer">): Buffer {
      const bufferOptions = { ...options, encoding: null };
      if (container) return execFileSync("docker", ["exec", "-i", container, command, ...identity, ...args], bufferOptions);
      // --list exits after the archive header. A large synchronous stdin write
      // can then fail with EPIPE even though pg_restore read the entire TOC.
      if (command === "pg_restore" && args.includes("--list") && options?.input) {
        const dir = mkdtempSync(join(tmpdir(), "rainver-pg-list-"));
        try {
          const archive = join(dir, "fixture.dump");
          writeFileSync(archive, options.input);
          return execFileSync(command, [...managedArgs, ...identity, ...args, archive], {encoding: null, maxBuffer: options.maxBuffer});
        } finally { rmSync(dir, {recursive: true, force: true}); }
      }
      return execFileSync(command, [...managedArgs, ...identity, ...args], bufferOptions);
    },
  };
}
