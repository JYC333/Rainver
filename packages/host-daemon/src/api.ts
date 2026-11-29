import { developmentVerificationConfig } from "./developmentVerification.js";
import {randomUUID} from 'node:crypto';
import {DAEMON_WORKSPACE_OPERATION_SCHEMAS,type OperationOutcome,type OperationOutput} from '@rainver/protocol';
import {sourceExecutionOffer} from "./sourceCapability.js";
import type { HostHelloInfo, HostRunDiffUpload, HostRunOutputsUpload, RuntimeProbe } from "@rainver/protocol";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { BWRAP_PATH } from "./strictNamespace.js";
import { arch, homedir, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { detectCapabilities, type AskRuntimeOptions } from "./capabilities.js";
import { ambientSessionCounts } from "./ambientCounts.js";
import { probeAcpOptions } from "./acpProbe.js";
import { isRuntimeKeyBeingReplaced, withRuntimeKeyHeld, resolveAcpLaunch, substituteCwd } from "./execution.js";
import { collectWorkspaceStatus } from "./workspaceStatus.js";
import { listManagedWorkspaces } from "./managedWorkspaces.js";
import { daemonVersion } from "./version.js";
import { ensurePackagedAdapter } from "./adapterInstallation.js";
import { loggedIn, OWN_INSTALLATION, readToolManifestSync } from "./tools.js";
import { ordinaryToolsReport } from "./ordinaryTools.js";
import { ordinaryToolAccountsCapability } from "./ordinaryToolAccounts.js";
import { ordinaryToolsRunCapability } from "./ordinaryToolRunAccess.js";

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly code?: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      // Never followed. Every call here carries this host's bearer token, and
      // a redirect is the control plane telling this daemon to send it
      // somewhere else — including from https to http, or to another origin.
      // Registration is the one that matters most: it exchanges a pairing code
      // for a long-lived token.
      redirect: "error",
      headers: { "content-type": "application/json", ...init.headers },
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach the control plane at ${url}: ${cause}`);
  }
  const text = await response.text();
  const body = text ? (JSON.parse(text) as unknown) : undefined;
  if (!response.ok) {
    const detail = body && typeof body === "object" && "detail" in body ? String((body as { detail: unknown }).detail) : response.statusText;
    const failure=body&&typeof body==='object'&&'error' in body?(body as {error:{message?:string;code?:string;retryable?:boolean}}).error:undefined;
    throw new ApiError(response.status, failure?.message??detail,failure?.code,failure?.retryable??false);
  }
  return body as T;
}

/**
 * Everything the control plane knows about one runtime adapter, as sent in
 * `hello_ack.runtime_probes`. The daemon holds no copy of this: a runtime
 * the server can dispatch to is one it can look for, ask, install, and log
 * into. The shape is the wire contract's.
 */
export type { RuntimeProbe } from "@rainver/protocol";

/**
 * Asks one copy of a runtime what it can be set to, over ACP, launched
 * exactly as a job for it would be.
 */
/** Last failure reason logged per copy, so a probe that keeps failing the same way is logged once, not every minute. */
const reportedProbeFailures = new Map<string, string>();

function askRuntimeOptions(probes: RuntimeProbe[], log?: (line: string) => void): AskRuntimeOptions {
  return async (lookup, installation) => {
    const probe = probes.find((candidate) => candidate.runtime_key === lookup.runtime_key);
    if (!probe) return null;
    // A heartbeat probe launches the copy, so it must not run against a
    // directory being renamed away. Returning null leaves the previous answer
    // in the cache rather than caching a failure for this copy.
    if (isRuntimeKeyBeingReplaced(lookup.runtime_key)) return null;
    const key = `${lookup.runtime_key}@${installation}`;
    const failed = (reason: string) => {
      if (reportedProbeFailures.get(key) === reason) return;
      reportedProbeFailures.set(key, reason);
      log?.(`${key}: could not read its login methods and options — ${reason}`);
    };
    let cwd: string;
    try {
      cwd = await mkdtemp(join(tmpdir(), "rainver-acp-probe-"));
    } catch (error) {
      failed(`could not create a probe directory: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    try {
      const [rawCommand, ...args] = probe.argv.map((arg) => substituteCwd(arg, cwd));
      const launch = resolveAcpLaunch(rawCommand!, args, installation, probe.runtime_key);
      // A probe may ask the Agent to `authenticate` only when its credential
      // file is there (the call then confirms a login) or when no boundary
      // says where that file is. A copy known to hold no credential is
      // reported as not logged in instead: for an Agent whose authenticate
      // is interactive, the call would start a browser login and kill it.
      const home = installation === OWN_INSTALLATION ? homedir() : readToolManifestSync(probe.runtime_key, installation)?.home ?? null;
      const authenticate = probe.state && home ? loggedIn(home, probe.state) !== false : true;
      // Held for the probe's duration, so a replacement waits for it rather
      // than deleting the tree it is executing from.
      const options = await withRuntimeKeyHeld(
        lookup.runtime_key,
        () => probeAcpOptions(launch.command, launch.args, launch.env, cwd, undefined, failed, lookup.runtime_key, { authenticate }),
      );
      if (options !== null && reportedProbeFailures.delete(key)) log?.(`${key}: login methods and options read successfully`);
      return options;
    } catch (error) {
      failed(`launch could not be resolved: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}

/**
 * `probes` is what the server said in `hello_ack`; before that (the first
 * hello, registration) no runtime is looked for or asked, so the report
 * names only `git`.
 */
async function helloInfo(
  workspaces: Record<string, string> = {},
  probes?: RuntimeProbe[],
  log?: (line: string) => void,
): Promise<HostHelloInfo> {
  const capabilities = await detectCapabilities(
    probes ? askRuntimeOptions(probes, log) : undefined,
    probes ?? [],
    async (lookup) => {
      const probe = probes?.find(candidate => candidate.runtime_key === lookup.runtime_key);
      const command = probe?.argv[0];
      return command ? ensurePackagedAdapter(command) : true;
    },
    log,
  );
  const currentPlatform = platform();
  const environment_kind = currentPlatform === "win32"
    ? "windows_native"
    : currentPlatform === "darwin" ? "macos_native" : "linux_native";
  const verification = developmentVerificationConfig();
  return {
    platform: currentPlatform,
    arch: arch(),
    daemon_version: daemonVersion(),
    environment_kind,
    capabilities_json: { ...capabilities, ...(currentPlatform !== "win32" ? { managed_cli_updates: true, antigravity_own_updates: true } : {}), sources_execution:await sourceExecutionOffer(),
      // Separate from `installations`: ordinary CLIs are not ACP Runtimes.
      ordinary_tools: await ordinaryToolsReport(log),
      ordinary_tool_accounts: ordinaryToolAccountsCapability(),
      ordinary_tools_runs: ordinaryToolsRunCapability(),
      // Journaled, generation-fenced managed-workspace archive/restore (managedWorkspaceOperations.ts).
      managed_workspace_operations: 1,
      // Isolated-workspace profile archives journaled under the thread's archive identity (executionWorkspace.ts).
      workspace_profile_operations: 1,
      run_completion_ack: 1,
      // Identity-less archives can be drained and closed for good (legacyArchiveDrain.ts).
      legacy_archive_drain: 1,
      // Journaled Host commands with durable receipts (hostCommandJournal.ts).
      host_command_receipts: 1,
      ...(verification ? { development_verification: { version: 1 as const, workspace_location_ids: verification.locations } } : {}),
      // Egress-none strict Runs with a model-only channel (modelChannel.ts); needs the namespace.
      ...(currentPlatform === "linux" && existsSync(BWRAP_PATH) ? { model_channel: 1 as const } : {}) },
    workspace_reports: await collectWorkspaceStatus(workspaces),
    managed_workspaces: await listManagedWorkspaces(),
    ambient_sessions: ambientSessionCounts(),
  };
}

export interface RegisterResult {
  host_id: string;
  token: string;
  name: string;
}

export async function registerHost(serverUrl: string, pairingCode: string): Promise<RegisterResult> {
  const info = await helloInfo();
  return request<RegisterResult>(`${serverUrl}/api/v1/hosts/register`, {
    method: "POST",
    body: JSON.stringify({ pairing_code: pairingCode, ...info }),
  });
}

/** Revokes the bearer token that authenticates this daemon and its live socket. */
export async function revokeCurrentHost(serverUrl: string, token: string): Promise<void> {
  await request<void>(`${serverUrl}/api/v1/hosts/me/revoke`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
}

export interface WorkspaceOut {
  id: string;
  project_id: string;
  name: string;
  display_path: string | null;
  host_kind: string;
  root_path: string | null;
  created_at: string;
}

export async function createWorkspace(
  serverUrl: string,
  token: string,
  input: { projectId: string; name: string; displayPath: string },
  idempotencyKey: string = randomUUID(),
): Promise<WorkspaceOut> {
  const result = await request<OperationOutcome<OperationOutput<'host.workspace.create'>>>(`${serverUrl}/api/v1/hosts/me/workspaces`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': idempotencyKey },
    body: JSON.stringify({ project_id: input.projectId, name: input.name, display_path: input.displayPath }),
  });
  if(!('status' in result)||result.status!=='succeeded')throw new Error('Workspace registration did not complete');
  return DAEMON_WORKSPACE_OPERATION_SCHEMAS['host.workspace.create'].output.parse(result.data);
}

export async function listWorkspaces(serverUrl: string, token: string): Promise<WorkspaceOut[]> {
  const result = await request<{ items: WorkspaceOut[] }>(`${serverUrl}/api/v1/hosts/me/workspaces`, {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
  });
  return result.items;
}

export async function removeWorkspace(serverUrl: string, token: string, folderId: string, idempotencyKey: string = randomUUID()): Promise<void> {
  const result=await request<OperationOutcome<OperationOutput<'host.workspace.remove'>>>(`${serverUrl}/api/v1/hosts/me/workspaces/${encodeURIComponent(folderId)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': idempotencyKey },
  });
  if(!('status' in result)||result.status!=='succeeded')throw new Error('Workspace removal did not complete');
  DAEMON_WORKSPACE_OPERATION_SCHEMAS['host.workspace.remove'].output.parse(result.data);
}

export async function uploadRunDiff(
  serverUrl: string,
  token: string,
  runId: string,
  input: HostRunDiffUpload,
): Promise<void> {
  await request<void>(`${serverUrl}/api/v1/hosts/me/runs/${encodeURIComponent(runId)}/diff`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
  });
}

export async function uploadRunOutputs(
  serverUrl: string,
  token: string,
  runId: string,
  upload: HostRunOutputsUpload,
): Promise<void> {
  // Sent even when empty: the control plane applies this run's artifact
  // declarations here, and a run that declared a deliverable and wrote nothing
  // is exactly the case a person needs told about.
  await request<void>(`${serverUrl}/api/v1/hosts/me/runs/${encodeURIComponent(runId)}/outputs`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(upload),
  });
}

export { helloInfo };
