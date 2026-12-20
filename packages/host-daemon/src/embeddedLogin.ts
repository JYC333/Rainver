import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginEmbeddedInState, type RuntimeStateBoundary } from "@rainver/protocol";
import { probeVersion } from "./capabilities.js";
import { OWN_INSTALLATION, readToolManifestSync } from "./tools.js";

/**
 * A CLI whose login lives inside its own state store (OpenCode 2.x: one
 * SQLite file holds its accounts and every session).
 *
 * B68 gives each Agent × container its own store and lets them share only the
 * login. Here nothing holds the login alone, so nothing is shared: pointing a
 * profile at the installation's store would share every session, and a copy of
 * the credential would outlive a logout. Such a Run starts without the
 * installation's accounts; a ModelProvider binding is how it reaches a paid
 * model.
 */
export async function copyLoginEmbedded(
  boundary: Pick<RuntimeStateBoundary, "login_embedded_since"> | null | undefined,
  runtimeKey: string,
  installation: string,
  /** The PATH command of the machine's own copy. */
  ownCommand: string,
): Promise<boolean> {
  if (!boundary?.login_embedded_since) return false;
  const version = installation === OWN_INSTALLATION
    ? await probeVersion(ownCommand)
    : readToolManifestSync(runtimeKey, installation)?.version ?? null;
  return loginEmbeddedInState(boundary, version);
}

/**
 * Empty state roots for a capability probe, so the models it reports are the
 * ones an Agent's own profile gets, and the probe's session is not written to
 * the installation's store.
 */
export async function isolatedProbeState(
  boundary: Pick<RuntimeStateBoundary, "env">,
): Promise<{ env: Record<string, string>; release: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "rainver-acp-probe-state-"));
  return {
    env: Object.fromEntries(Object.entries(boundary.env).map(([key, relative]) => [key, join(root, relative)])),
    // A probe that answered must not be lost to a vendor process still closing its files.
    release: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined),
  };
}
