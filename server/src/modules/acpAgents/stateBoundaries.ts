import { PATH_BOUND_LOGINS } from "@rainver/protocol";
import type { RuntimeStateBoundary } from "../runtimeAdapters/specs.js";

const miniMax = PATH_BOUND_LOGINS["minimax-code-v1"];

/**
 * State boundaries of registry agents, by registry id.
 *
 * The ACP registry says how an agent is obtained and launched, not where it
 * keeps its state or its credential — and nothing infers that: each product
 * decides it. Without a boundary an enabled agent can be installed and
 * logged in but not dispatched to, because Rainver cannot give each Agent
 * its own state root while sharing the login (B68). An entry here is the
 * two facts that unlock dispatch; the rest of the adapter stays what the
 * registry entry generates. Verified against the product's own source or
 * documentation — a wrong credential path silently breaks login sharing.
 * Retire an entry when the registry starts carrying this itself.
 */
export const ACP_AGENT_STATE_BOUNDARIES: Readonly<Record<string, RuntimeStateBoundary>> = {
  // @minimax-ai/code 0.8.8 hashes the absolute auth root into its
  // account id and refuses symlinks. The Host projects only the file pair.
  "minimax-code": {
    env: Object.fromEntries(miniMax.selectors.map(key => [key, miniMax.root])),
    home_subdir: miniMax.root,
    credential_file: miniMax.files[0],
    path_bound_login: "minimax-code-v1",
  },
  cursor: {
    // On the Linux Host, Cursor's file login is under XDG_CONFIG_HOME;
    // configuration and project/session data have independent selectors.
    env: { CURSOR_CONFIG_DIR: ".cursor", CURSOR_DATA_DIR: ".cursor" },
    home_subdir: ".config",
    credential_file: "cursor/auth.json",
    shared_credential_env: "XDG_CONFIG_HOME",
  },
  "antigravity-acp": {
    // Names the first of the CLI's two token files. A daemon that knows the
    // second (its `antigravityLogin.ts`) handles both; an older one only this.
    env: { RAINVER_ANTIGRAVITY_STATE_DIR: ".gemini" },
    home_subdir: ".gemini/antigravity-cli",
    credential_file: "antigravity-oauth-token",
  },
};

export function acpAgentStateBoundary(registryId: string): RuntimeStateBoundary | undefined {
  return ACP_AGENT_STATE_BOUNDARIES[registryId];
}
