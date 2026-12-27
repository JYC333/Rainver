import type {CliAccountChoice} from '@rainver/protocol';
import {chosenInstallation} from './accountChoice.js';
import {nativeAccountProblem,normalizeHostCapabilities} from '../hosts/capabilities.js';
import {hostIsOnline,type ExecutionContextRow,type ExecutionHostRow,type ExecutionLocationRow,type RuntimeProfileRow} from './executionContextRepository.js';

/** A bound Profile may change its CLI on the same Host. The thread supplies its workspace and the conversation its account. */
export function profileForConversationWorkspace(
  profile: RuntimeProfileRow,
  thread: Pick<RuntimeProfileRow, "execution_host_id" | "workspace_mode" | "workspace_location_id" | "runtime_key" | "runtime_installation">
    & { account_choice?: CliAccountChoice | null },
  context: ExecutionContextRow,
): RuntimeProfileRow | null {
  if (
    profile.execution_host_id !== context.execution_host_id
    || thread.execution_host_id !== context.execution_host_id
    || thread.workspace_mode !== context.primary_workspace_mode
    || thread.workspace_location_id !== context.primary_workspace_location_id
  ) {
    return null;
  }
  return { ...profile, workspace_mode: thread.workspace_mode, workspace_location_id: thread.workspace_location_id,
    runtime_installation: chosenInstallation(profile, thread, thread.account_choice ?? null) };
}

export function locationIsOnline(location: Pick<ExecutionLocationRow, "host_kind" | "host_status" | "last_heartbeat_at">): boolean {
  return hostIsOnline({
    kind: location.host_kind,
    status: location.host_status,
    last_heartbeat_at: location.last_heartbeat_at,
  });
}

export function runtimeAvailability(
  profile: RuntimeProfileRow,
  host: ExecutionHostRow | null,
  location: ExecutionLocationRow | null,
  options: { allowStaleLocation?: boolean; ignoreDefaultLocation?: boolean } = {},
): { usable: boolean; reason: string | null } {
  if (!profile.enabled) return { usable: false, reason: "The runtime profile is disabled" };
  if (!profile.execution_host_id || !profile.workspace_mode || !profile.runtime_installation) {
    return { usable: false, reason: "The runtime is not bound to an execution Host and workspace" };
  }
  if (!host) return { usable: false, reason: "The execution Host is unavailable" };
  // `listHosts(userId)` has already applied Host ownership visibility; this
  // helper only evaluates the current heartbeat/capability state.
  if (!hostIsOnline(host)) return { usable: false, reason: "The execution Host is offline" };
  const installation = hostInstallationAvailability(host, profile.runtime_key, profile.runtime_installation, profile.backend_mode);
  if (!installation.usable) return installation;
  if (profile.workspace_mode === "location" && !options.ignoreDefaultLocation) {
    if (!location || location.execution_host_id !== host.id) {
      return { usable: false, reason: "The bound Workspace Location is unavailable" };
    }
    if (location.status !== "active" && !(options.allowStaleLocation && location.status === "stale")) {
      return { usable: false, reason: "The bound Workspace Location is unavailable" };
    }
    if (!location.execution_ready || !locationIsOnline(location)) {
      return { usable: false, reason: "The bound Workspace Location is not ready" };
    }
  }
  return { usable: true, reason: null };
}

export function hostInstallationAvailability(
  host: Pick<ExecutionHostRow, "capabilities_json">,
  runtimeKey: string,
  installationId: string | null,
  /** Omitted for an installation with no Profile yet, which would use its own account. */
  backendMode: RuntimeProfileRow["backend_mode"] = "runtime_native",
): { usable: boolean; reason: string | null } {
  // The built-in host reports its installations like any other daemon, and a
  // container with nothing installed reports none. Do not waive the check
  // for it. That offers a copy that does not exist and fails at launch.
  const installation = normalizeHostCapabilities(host.capabilities_json).installations[runtimeKey]
    ?.find((candidate) => candidate.id === installationId);
  if (!installation) return { usable: false, reason: "The CLI installation is unavailable on the Host" };
  const accountProblem = backendMode === "runtime_native" ? nativeAccountProblem(installation.native_account) : null;
  if (accountProblem) return { usable: false, reason: accountProblem };
  if (backendMode === "runtime_native" && installation.logged_in === false && (installation.native_account || installation.options?.session_available !== true)) {
    return { usable: false, reason: "The CLI installation has no signed-in account or available ACP session" };
  }
  return { usable: true, reason: null };
}
