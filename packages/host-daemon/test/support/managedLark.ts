import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ordinaryAccountRoot } from "../../src/ordinaryToolAccounts.js";
import { ordinaryToolsRoot } from "../../src/ordinaryTools.js";

/**
 * A `/bin/sh` stand-in for lark-cli that works inside an empty-root namespace:
 * `refresh` rewrites a token file in the data directory the way the real CLI
 * persists a refreshed token, and `whoami` prints the configured user.
 */
export const FAKE_LARK = `#!/bin/sh
case "$1" in
  --version) echo "lark-cli version 1.0.99" ;;
  refresh) n=$(cat "$LARKSUITE_CLI_DATA_DIR/token" 2>/dev/null || echo 0); echo $((n + 1)) > "$LARKSUITE_CLI_DATA_DIR/token" ;;
  whoami) cat "\${LARKSUITE_CLI_CONFIG_DIR:-$HOME/.lark-cli}/user" 2>/dev/null || echo "(nobody)"; echo ;;
  auth) while [ -e "$(dirname "$0")/logout-gate" ]; do sleep 0.05; done; echo '{"ok":true,"loggedOut":false,"reason":"not_configured"}' ;;
  *) exit 2 ;;
esac
`;

/** A Rainver-managed copy, as P1 promotes it. */
export async function installManagedLark() {
  const dir = join(ordinaryToolsRoot(), "managed", "lark_cli", "1.0.99");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "lark-cli"), FAKE_LARK);
  await chmod(join(dir, "lark-cli"), 0o755);
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ tool_id: "lark_cli", version: "1.0.99", cmd: "lark-cli", installed_at: new Date().toISOString() }));
  return dir;
}

export async function seedAccount(key: string, user: string) {
  const state = ordinaryAccountRoot("lark_cli", key);
  await mkdir(join(state, "config"), { recursive: true });
  await mkdir(join(state, "data"), { recursive: true });
  await writeFile(join(state, "config", "user"), user);
  await writeFile(join(state, "data", "token"), "0");
}
