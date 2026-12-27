import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { postgresFixtureCommand } from "./pgFixtureCommand.js";

/**
 * Lets the code under test run the real `pg_dump` of the shared PostgreSQL,
 * which this machine need not have. While a file of the name `gate` returns
 * exists, a dump waits before it reads.
 */
export async function providePgDump(connectionUri: string, directory: string): Promise<{ gate: string; started: string; restore(): void }> {
  const { container } = postgresFixtureCommand(connectionUri), bin = join(directory, "bin"), gate = join(directory, "gate"), started = join(directory, "started");
  await mkdir(bin, { recursive: true });
  const real = container
    ? `docker exec -i -e PGUSER -e PGDATABASE -e PGPASSWORD ${container} pg_dump "$@"`
    : `PATH="\${PATH#*:}" pg_dump "$@"`;
  await writeFile(join(bin, "pg_dump"), `#!/bin/bash
if [ "$1" = --version ]; then echo "pg_dump (PostgreSQL) 18.0"; exit 0; fi
args=()
while [ $# -gt 0 ]; do
  if [ "$1" = -f ]; then target="$2"; shift 2; else args+=("$1"); shift; fi
done
set -- "\${args[@]}"
: > "${started}"
while [ -e "${gate}" ]; do sleep 0.05; done
${real} > "$target"
`);
  await chmod(join(bin, "pg_dump"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  return { gate, started, restore: () => { process.env.PATH = path; } };
}
