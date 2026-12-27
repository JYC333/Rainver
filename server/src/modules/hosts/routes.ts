import {registerDaemonWorkspaceOperations} from './workspaceOperationRoutes.js';
import {reconcilePendingManagedWorkspaceArchives} from './managedWorkspaceArchiveRecovery.js';
import { cutOffRevokedHost } from "./revocation.js";
import { activeRuntimeCommands, registerHostOperationRoutes } from "./operationRoutes.js";
import { isRemoteDispatchEligible, remoteInstallableRuntimeKeys } from "./runtimeEligibility.js";
import { wakeHostCommandsForHost } from "./hostCommandWorker.js";
import { ownCliReleases } from "./ownCliReleases.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { stateChangingReadAllowed } from "../../gateway/csrfOrigin.js";
import websocketPlugin from "@fastify/websocket";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { errorEnvelope, sendErrorEnvelope } from "../../gateway/errorEnvelope.js";
import { REQUEST_ID_HEADER, resolveRequestId } from "../../gateway/requestContext.js";
import { HostDaemonFrameSchema, HostHelloInfoSchema, HostRunDiffUploadSchema,
  HostRunOutputsUploadSchema, repositoryAcpAdapter, type HostHelloInfo, LOGIN_CALLBACK_URL_MAX_CHARS, LOGIN_INPUT_MAX_CHARS,
  HOST_RUN_TOOL_IMAGE_FILES, HOST_RUN_TOOL_CAPTURE_POINT,
  GuidedLoginFlowSchema, hostOffersGuidedLogin, isOfficialLoginPrompt, supportsGuidedLogin } from "@rainver/protocol";
import { scheduleAmbientSyncs } from "../importedSessions/syncScheduler.js";
import { authRepositoryFromConfig, sessionRefreshSink, sessionTokenFromRequest, introspectIdentity, type AuthFailure } from "../auth/identity.js";
import { hostRepositoryFromConfig, type HostFailure, type DaemonHelloInfo, type HostRow, type HostUploadRefusal } from "./repository.js";
import { PgWorkspaceLocationRepository } from "../projectFolders/workspaceLocations.js";
import { params, HttpError, dbPool } from "../routeUtils/common.js";
import { requireInstanceAdmin } from "../routeUtils/access.js";
import { hostRegisterRateLimited } from "./pairingRateLimit.js";
import { MIN_HOST_DAEMON_VERSION, hostDaemonMeetsMinimumVersion, hostUploadAdmitted } from "./daemonCompatibility.js";
import type { Pool } from "../../db/pool.js";
import { sharedHostConnectionRegistry, type HostFrameSink } from "./connectionRegistry.js";
import { markHostCopyAuthChanged } from "../sessions/observedSessionOptions.js";
import { HostRunToolChannel } from "./runToolChannel.js";
import { parseFolderReadResultFrame } from "./folderReadFrames.js";
import { parseFolderWriteResultFrame } from "./folderWriteFrames.js";
import { hostProviderProxyBaseUrl } from "../runs/hostProviderProxyAddress.js";
import { assertProjectReadable } from "../projects/access.js";
import { getDbPool } from "../../db/pool.js";
import { runAsWork } from "../../db/admission.js";
import { invalidateHostUsage, listHostRuntimeChanges, readHostUsage } from "./usageService.js";
import { getAgentRuntimeDefinition, listRuntimeAdapterSpecs } from "../runtimeAdapters/index.js";
import { acpRuntimeProbe, acpRuntimeProbes, type ProbeHostKind } from "./runtimeProbes.js";
import { hostInstallationAuthMethods, hostInstallationCliLoginAvailable, hostInstallationLogoutAvailable, normalizeHostCapabilities } from "./capabilities.js";
import { PgRuntimeProvisioningRepository } from "./runtimeProvisioningRepository.js";
import { serverOpenCodeProvisioningStatus } from "./serverOpenCodeProvisioner.js";
import { sseResponseHeaders } from "../../gateway/sse.js";
import { wakeTaskBranchJobs } from "./taskBranchJobs.js";
import { wakeTaskMergesForHost } from "./taskMerges.js";

function isFailure(value: unknown): value is AuthFailure | HostFailure {
  return Boolean(value && typeof value === "object" && "statusCode" in value);
}

/**
 * An upload the control plane will not take. `run_not_on_host` is the
 * authorization answer (404, as the Run is not this host's to know about);
 * the attempt answers are 409s the daemon logs: the attempt whose nonce the
 * upload carries is no longer the Run's current one, or it has already ended.
 */
function sendUploadRefusal(reply: FastifyReply, reason: HostUploadRefusal) {
  switch (reason) {
    case "run_not_on_host":
      return reply.code(404).send({ detail: "Run not found for this host", code: reason });
    case "attempt_superseded":
      return reply.code(409).send({ detail: "This upload belongs to an attempt the Run has moved past", code: reason });
    case "attempt_ended":
      return reply.code(409).send({ detail: "This Run attempt has already ended; its outputs are closed", code: reason });
  }
}

/** 403, not 409: a released daemon keeps the copy unjudged on 403 and an updated daemon delivers it. */
function sendOutdatedUpload(reply: FastifyReply, version: string | null) {
  return reply.code(403).send({
    detail: `rainver-host ${version || "unknown"} is older than the required ${MIN_HOST_DAEMON_VERSION}; update this host before it delivers Run outputs`,
    code: "daemon_outdated",
  });
}

/** The open login terminal per host × adapter × copy — one at a time, the newest wins. */
const activeLoginSessions = new Map<string, string>();
function loginSessionKey(hostId: string, runtimeKey: string, installation: string): string {
  return `${hostId}/${runtimeKey}/${installation}`;
}


/**
 * Space-scoped identity plus proof the caller may manage this host. For a
 * paired host that is ownership, because a paired host only ever serves its
 * owner (B63); the Space is what a ModelProvider grant is scoped to.
 *
 * The built-in host has no owner — it is the instance's own execution host,
 * serving every Space — so *managing* it (installing a runtime, logging a copy
 * in or out, choosing its default CLI) is instance-admin work rather than
 * anyone's ownership. `allowBuiltin` says a route is one of those; a route
 * that is meaningless for the built-in host, such as attaching an existing
 * directory on the machine, or pointing it at a provider
 * proxy it reaches in-network, leaves it off and keeps answering 404.
 *
 * Returns null after having already answered the request.
 */

export async function resolveOwnedHost(
  context: ModuleContext,
  request: FastifyRequest,
  reply: FastifyReply,
  options: { allowBuiltin?: boolean } = {},
): Promise<{ pool: Pool; hostId: string; spaceId: string; userId: string } | null> {
  const requestId = resolveRequestId(request);
  reply.header(REQUEST_ID_HEADER, requestId);
  if (!context.config.databaseUrl) {
    await sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    return null;
  }
  const identity = await introspectIdentity(context.config, request);
  if (!identity.ok) {
    if (identity.reason === "denied") {
      reply.code(identity.statusCode);
      reply.header("content-type", "application/json");
      await reply.send(identity.body);
      return null;
    }
    await sendErrorEnvelope(reply, 502, errorEnvelope("identity_unavailable", "Identity introspection failed", requestId));
    return null;
  }
  const hostId = params(request).hostId;
  if (!hostId) {
    await reply.code(400).send({ detail: "hostId is required" });
    return null;
  }
  const pool = getDbPool(context.config.databaseUrl);
  const owned = await pool.query<{ kind: string }>(
    `SELECT kind FROM hosts
      WHERE id = $1 AND status <> 'revoked'
        AND ((kind = 'remote' AND owner_user_id = $2) OR (kind = 'server' AND $3))
      LIMIT 1`,
    [hostId, identity.userId, options.allowBuiltin === true],
  );
  if (owned.rowCount === 0) {
    // Not 403: an unowned host id should not be distinguishable from a
    // nonexistent one, matching `revoke`'s own 404-on-not-yours behavior.
    await reply.code(404).send({ detail: "Host not found" });
    return null;
  }
  // Deliberately after the row is known to exist and to be the built-in one:
  // a non-admin asking about a paired host they do not own still gets 404, and
  // only the built-in host — whose existence is not a secret, it is on every
  // member's host list — answers 403.
  if (owned.rows[0]?.kind === "server"
    && !(await requireInstanceAdmin(context.config, identity, reply, "Managing the built-in host requires instance admin"))) {
    return null;
  }
  return { pool, hostId, spaceId: identity.spaceId, userId: identity.userId };
}

function body<T extends object>(request: FastifyRequest): Partial<T> {
  if (!(request.body instanceof Buffer) || request.body.length === 0) return {};
  try {
    const parsed = JSON.parse(request.body.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
}


/** A Host whose liveness is not recorded is dropped with its live Runs, so that one write does not queue behind them. */
const asLiveness = <T>(write: () => Promise<T>): Promise<T> => runAsWork("critical", write);

const wsUpgradeHosts = new WeakMap<FastifyRequest, string>();

/**
 * What a daemon's hello/heartbeat frame contributes to its host row.
 *
 * The frame is already the contract's (`HostHelloFrameSchema`), so nothing is
 * read field by field here. Every field of `DaemonHelloInfo` is optional, and
 * a field-by-field mapping that forgot one would compile cleanly. Do not
 * rebuild it that way. The one transformation is the
 * capabilities blob, normalized into the shape every reader uses. Its wire
 * format is `capabilities.ts`'s concern alone.
 *
 * Legacy daemons omit the flag. An empty hello precedes discovery, while a
 * reconnect with copies already present and all heartbeats carry inventory.
 */
function daemonHelloInfo(frame: HostHelloInfo, kind: "hello" | "heartbeat" | "register"): DaemonHelloInfo {
  const { capabilities_json, runtime_probes_applied, ...info } = frame;
  const capabilities = capabilities_json ? normalizeHostCapabilities(capabilities_json) : null;
  return {
    ...info,
    capabilities_json: capabilities as unknown as Record<string, unknown> | null,
    runtime_probes_applied: runtime_probes_applied ??
      (kind === "heartbeat" || Object.keys(capabilities?.installations ?? {}).length > 0),
  };
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  app.register(websocketPlugin);
  registerHostOperationRoutes(app, context);
  registerDaemonWorkspaceOperations(app, context.config);

  app.post("/api/v1/hosts/pairing-codes", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    const auth = authRepositoryFromConfig(context.config);
    const hosts = hostRepositoryFromConfig(context.config);
    if (!auth || !hosts) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const user = await auth.getCurrentUser(sessionTokenFromRequest(request), sessionRefreshSink(reply));
    if (isFailure(user)) return reply.code(user.statusCode).send({ detail: user.detail });
    const payload = body<{ name: string }>(request);
    const result = await hosts.issuePairingCode(user.id, typeof payload.name === "string" ? payload.name : "");
    if (isFailure(result)) return reply.code(result.statusCode).send({ detail: result.detail });
    return reply.code(201).send(result);
  });

  // No session auth: the daemon presents the pairing code itself as its
  // one-time credential before it has any other identity with the control
  // plane. See ADR 0016 / hosts.ts schema doc comment.
  app.post("/api/v1/hosts/register", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    if (hostRegisterRateLimited(request.ip, Date.now(), context.config.rainverHome)) {
      return sendErrorEnvelope(
        reply,
        429,
        errorEnvelope("host_register_rate_limited", "Too many host registration attempts", requestId),
      );
    }
    const hosts = hostRepositoryFromConfig(context.config);
    if (!hosts) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const payload = body<{ pairing_code: string } & Record<string, unknown>>(request);
    const code = typeof payload.pairing_code === "string" ? payload.pairing_code : "";
    if (!code) return reply.code(422).send({ detail: "pairing_code is required" });
    // The same hello info the daemon later sends over the socket, in the same shape.
    const info = HostHelloInfoSchema.safeParse(payload);
    if (!info.success) return reply.code(422).send({ detail: `Malformed host info: ${info.error.issues[0]?.path.join(".") ?? "body"}` });
    const result = await hosts.registerViaPairingCode(code, daemonHelloInfo(info.data, "register"));
    if (isFailure(result)) return reply.code(result.statusCode).send({ detail: result.detail });
    return reply.code(201).send(result);
  });

  app.get("/api/v1/hosts", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    const auth = authRepositoryFromConfig(context.config);
    const hosts = hostRepositoryFromConfig(context.config);
    if (!auth || !hosts) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const user = await auth.getCurrentUser(sessionTokenFromRequest(request), sessionRefreshSink(reply));
    if (isFailure(user)) return reply.code(user.statusCode).send({ detail: user.detail });
    const items = await hosts.listVisibleTo(user.id);
    return reply.send({
      // The address each host will actually be handed, resolved by the same
      // function a dispatched run uses — so the Command Center cannot show one
      // answer while runs get another.
      items: items.map((host) => ({
        ...host,
        provider_proxy_effective_url: host.kind === "remote"
          ? hostProviderProxyBaseUrl(host, context.config)
          : null,
        // How many Runs the built-in host executes at once. bubblewrap has no
        // cgroups, so this and the container's own `cpus`/`mem_limit` are the
        // only levers there are, and both are sized per machine rather than
        // per Run. A paired machine is the owner's to size.
        max_concurrent_runs: host.kind === "server" ? context.config.builtinHostMaxConcurrentRuns : null,
      })),
    });
  });

  app.get("/api/v1/hosts/execution-targets", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    if (!context.config.databaseUrl) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const identity = await introspectIdentity(context.config, request);
    if (!identity.ok) {
      if (identity.reason === "denied") {
        reply.code(identity.statusCode);
        reply.header("content-type", "application/json");
        return reply.send(identity.body);
      }
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_unavailable", "Identity introspection failed", requestId));
    }
    const projectId = (request.query as Record<string, string | undefined>).project_id ?? null;
    if (projectId) {
      try {
        await assertProjectReadable(getDbPool(context.config.databaseUrl), identity.spaceId, projectId, identity.userId);
      } catch (error) {
        if (error instanceof HttpError) return reply.code(error.statusCode).send({ detail: error.message });
        throw error;
      }
    }
    const targets = await new PgWorkspaceLocationRepository(getDbPool(context.config.databaseUrl))
      .listHostExecutionTargets(identity.spaceId, projectId, identity.userId);
    return reply.send({ targets });
  });

  // Static catalog of ACP runtime definitions and their dispatch eligibility.
  // The single source of truth the frontend reads instead of hardcoding the
  // same ACP-only eligibility rule the dispatch endpoint above already
  // enforces. No per-user or per-space data — session-authenticated only for
  // consistency with the rest of this module.
  app.get("/api/v1/hosts/runtime-definitions", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    const auth = authRepositoryFromConfig(context.config);
    if (!auth) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const user = await auth.getCurrentUser(sessionTokenFromRequest(request), sessionRefreshSink(reply));
    if (isFailure(user)) return reply.code(user.statusCode).send({ detail: user.detail });
    const latestManagedVersions = new Map(acpRuntimeProbes().map((probe) => [probe.runtime_key, probe.version]));
    const items = await Promise.all(listRuntimeAdapterSpecs()
      .filter((spec) => spec.runtime_kind === "local_cli" && spec.executable?.command)
      .map(async (spec) => {
        const definition = getAgentRuntimeDefinition(spec.runtime_key);
        return {
          runtime_key: spec.runtime_key,
          display_name: spec.display_name,
          command: spec.executable!.command!,
          // What a host's capability probe actually reports when it differs
          // from the registry launch command.
          capability_probe: spec.invocation?.remote_capability_probe ?? spec.executable!.command!,
          remote_eligible: isRemoteDispatchEligible(spec.runtime_key),
          // A built-in runtime's managed copy comes from this ACP registry entry;
          // the registry picker hides it so the same agent is not offered twice.
          registry_id: repositoryAcpAdapter(spec.runtime_key)?.registry_id ?? (spec.distribution && "registry_id" in spec.distribution ? spec.distribution.registry_id : null),
          /** Available Registry Agent package version. */
          latest_managed_version: repositoryAcpAdapter(spec.runtime_key) ? null : latestManagedVersions.get(spec.runtime_key) ?? null,
          latest_own_version: await ownCliReleases.initial(spec.runtime_key),
          /** Current bootstrap/upgrade target for the built-in Server Host. */
          server_supported_version: spec.runtime_key === "opencode" ? acpRuntimeProbe("opencode", "server")?.version ?? null : null,
          /** Whether this runtime bundles a distinct CLI whose version the host reports. */
          reports_managed_cli_version: Boolean(spec.managed_runtime_version_command),
          // Which backend modes the runtime contract supports, read from the
          // same AgentRuntimeDefinition that Profile admission enforces
          // (`supportsRuntimeBackendMode`), so the composer cannot offer a mode
          // the server answers with 422.
          supports_runtime_native: definition?.supports_runtime_native ?? false,
          supports_model_provider: definition?.supports_model_provider ?? false,
          provider_api: spec.model.provider_api ?? null,
        };
      }));
    return reply.send({ items });
  });

  // Owner-only host actions the daemon answers. The server forwards the
  // request and never opens a path.
  app.post("/api/v1/hosts/:hostId/browse-directories", async (request, reply) => {
    const resolved = await resolveOwnedHost(context, request, reply);
    if (!resolved) return reply;
    const payload = body<{ path?: string }>(request);
    const listing = await sharedHostConnectionRegistry.listHostDirectories(resolved.hostId, payload.path ?? null);
    if (!listing.ok) {
      // `host_disconnected`: the request left, then the connection dropped; for a listing that is still "no answer".
      const offline = listing.error === "host_offline" || listing.error === "host_disconnected" || listing.error === "host_timeout";
      return reply.code(offline ? 409 : 422).send({ detail: offline ? "The host is offline or did not respond." : listing.error, code: offline ? listing.error : undefined });
    }
    return reply.send({ path: listing.path, parent: listing.parent, dirs: listing.dirs, truncated: listing.truncated });
  });

  app.get("/api/v1/hosts/:hostId/tool-operations", async (request, reply) => {
    const resolved = await resolveOwnedHost(context, request, reply, { allowBuiltin: true });
    if (!resolved) return reply;
    // On the socket now, or committed and waiting for its Job: one entry per runtime.
    const items = [...await activeRuntimeCommands(resolved.pool, resolved.hostId), ...sharedHostConnectionRegistry.toolOperations(resolved.hostId)];
    return { items: [...new Map(items.map((item) => [item.runtime_key, item] as const)).values()] };
  });

  app.get("/api/v1/hosts/:hostId/runtime-provisioning/opencode", async (request, reply) => {
    const identity = await introspectIdentity(context.config, request);
    if (!identity.ok) {
      if (identity.reason === "denied") {
        reply.code(identity.statusCode);
        reply.header("content-type", "application/json");
        return reply.send(identity.body);
      }
      return reply.code(502).send({ detail: "Identity introspection failed" });
    }
    const hostId = params(request).hostId ?? "";
    const hosts = hostRepositoryFromConfig(context.config);
    const visible = hosts ? await hosts.listVisibleTo(identity.userId) : [];
    const host = visible.find((item) => item.id === hostId);
    if (!host || host.kind !== "server") return reply.code(404).send({ detail: "Host not found" });
    const state = context.config.databaseUrl
      ? await new PgRuntimeProvisioningRepository(getDbPool(context.config.databaseUrl)).get(hostId, "opencode")
      : null;
    const status = serverOpenCodeProvisioningStatus(hostId, state, host.capabilities_json);
    return reply.send(status);
  });

  /** What has changed about the hosts this viewer can see, newest first; the Updates page reads it. */
  app.get("/api/v1/hosts/runtime-changes", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    if (!context.config.databaseUrl) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const identity = await introspectIdentity(context.config, request);
    if (!identity.ok) return reply.code(identity.reason === "denied" ? identity.statusCode : 502).send({ detail: "Unauthorized" });
    return reply.send({ items: await listHostRuntimeChanges(getDbPool(context.config.databaseUrl), identity.userId) });
  });

  /**
   * What each copy on this host has left of its subscription, from the cache.
   *
   * Reading is a cache read, never a probe: rendering a host card must not
   * wait on a CLI launch, and a card someone leaves open must not keep asking
   * the vendor.
   */
  app.get("/api/v1/hosts/:hostId/usage", async (request, reply) => {
    const resolved = await resolveOwnedHost(context, request, reply, { allowBuiltin: true });
    if (!resolved) return reply;
    return reply.send({ items: await readHostUsage(resolved.pool, resolved.hostId) });
  });

  // An interactive login for one copy of a runtime on a host, as a terminal
  // stream: the daemon runs the copy's login command on a PTY and relays it;
  // the person reads it here and types through the input route. Host owner
  // only — it is their machine and their account.
  app.get("/api/v1/hosts/:hostId/installations/:runtimeKey/:installation/login/stream", async (request, reply) => {
    // A GET, because it is a long-lived stream the client reads through a
    // `ReadableStream`; a state change, because `login_action` starts a login
    // or a logout on the machine. `SameSite=Lax` sends the cookie on a
    // top-level cross-site GET, so this needs the check a POST gets. The web
    // client's own `fetch` also sets `X-Rainver-Space-Id`, which a cross-site
    // page cannot add without a preflight this server does not answer.
    if (!stateChangingReadAllowed(request, context.config.frontendUrl)) {
      return reply.code(403).send({ detail: "Cross-site request refused" });
    }
    const resolved = await resolveOwnedHost(context, request, reply, { allowBuiltin: true });
    if (!resolved) return reply;
    const { runtimeKey, installation } = params(request);
    if (!runtimeKey || !installation) return reply.code(400).send({ detail: "runtimeKey and installation are required" });
    if (!remoteInstallableRuntimeKeys().includes(runtimeKey)) {
      return reply.code(422).send({ detail: `Runtime adapter '${runtimeKey}' is not eligible for remote dispatch` });
    }
    const probe = acpRuntimeProbe(runtimeKey);
    if (!probe) return reply.code(422).send({ detail: `Unknown runtime adapter '${runtimeKey}'` });
    const authMethodId = typeof (request.query as Record<string, unknown>).auth_method_id === "string"
      ? String((request.query as Record<string, unknown>).auth_method_id)
      : null;
    const rawLoginAction = (request.query as Record<string, unknown>).login_action;
    const loginAction = rawLoginAction === "cli" ? "cli" as const : rawLoginAction === "logout" ? "logout" as const
      : rawLoginAction === "guided" ? "guided" as const : null;
    if (rawLoginAction !== undefined && !loginAction) {
      return reply.code(400).send({ detail: "login_action must be 'cli', 'logout' or 'guided'" });
    }
    const guidedFlow = GuidedLoginFlowSchema.safeParse((request.query as Record<string, unknown>).guided_flow ?? "device_code");
    if (!guidedFlow.success) return reply.code(400).send({ detail: "guided_flow must be 'device_code' or 'browser'" });
    if (authMethodId && loginAction) {
      return reply.code(400).send({ detail: "Choose either auth_method_id or login_action" });
    }
    const host = await resolved.pool.query<{ capabilities_json: unknown }>(`SELECT capabilities_json FROM hosts WHERE id = $1`, [resolved.hostId]);
    const authMethods = hostInstallationAuthMethods(host.rows[0]?.capabilities_json, runtimeKey, installation);
    const cliLoginAvailable = hostInstallationCliLoginAvailable(host.rows[0]?.capabilities_json, runtimeKey, installation);
    const authMethod = authMethodId ? authMethods.find((candidate) => candidate.id === authMethodId) ?? null : null;
    if (authMethodId && !authMethod) {
      return reply.code(422).send({ detail: `Authentication method '${authMethodId}' is not advertised by this installation` });
    }
    if (loginAction === "guided") {
      if (!supportsGuidedLogin(runtimeKey)) {
        return reply.code(422).send({ detail: "This runtime has no guided login; use the terminal login" });
      }
      // An older daemon refuses the whole frame and never answers.
      if (!hostOffersGuidedLogin(normalizeHostCapabilities(host.rows[0]?.capabilities_json), runtimeKey)) {
        return reply.code(409).send({ detail: "guided_login_host_update_required" });
      }
    }
    if (loginAction === "cli" && !cliLoginAvailable) {
      return reply.code(422).send({ detail: "CLI login is not available for this installation" });
    }
    // Logout is the vendor's own command from the login spec, or — for a
    // registry agent Rainver logs in through its fixed `login` — the same
    // entry's `logout`, also where the Host reports that it has one. Nothing else is ever run.
    if (loginAction === "logout" && !probe.login?.logout_command && !cliLoginAvailable
      && !hostInstallationLogoutAvailable(host.rows[0]?.capabilities_json, runtimeKey, installation)) {
      return reply.code(422).send({ detail: "This installation does not declare a logout command" });
    }
    if (!probe.login && !authMethod && !loginAction) {
      let selectionDetail = "This installation does not advertise a supported login method";
      if (authMethods.length > 0 && cliLoginAvailable) selectionDetail = "auth_method_id or login_action is required for this installation";
      else if (authMethods.length > 0) selectionDetail = "auth_method_id is required for this installation";
      else if (cliLoginAvailable) selectionDetail = "login_action is required for this installation";
      return reply.code(422).send({
        detail: selectionDetail,
      });
    }
    await invalidateHostUsage(resolved.pool, resolved.hostId, runtimeKey, installation);
    await markHostCopyAuthChanged(resolved.pool, resolved.hostId, runtimeKey, installation).catch(() => undefined);
    reply.raw.writeHead(200, sseResponseHeaders());
    const emit = (event: unknown) => {
      if (!reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    const key = loginSessionKey(resolved.hostId, runtimeKey, installation);
    const previous = activeLoginSessions.get(key);
    if (previous) sharedHostConnectionRegistry.closeLoginSession(resolved.hostId, previous);
    const sessionId = sharedHostConnectionRegistry.openLoginSession(
      resolved.hostId,
      { runtime_key: runtimeKey, installation, login: probe.login, state: probe.state ?? null, argv: probe.argv, auth_method: authMethod, login_action: loginAction,
        ...(loginAction === "guided" ? { guided_flow: guidedFlow.data } : {}) },
      (reported) => {
        // The Host has already judged its links; one it should not have offered ends here, before any browser sees it.
        const event = reported.type === "prompt" && !isOfficialLoginPrompt(runtimeKey, reported.prompt)
          ? { type: "exit" as const, exit_code: 1, logged_in: null, outcome: "unavailable" as const, detail: null } : reported;
        if (event !== reported && sessionId) sharedHostConnectionRegistry.closeLoginSession(resolved.hostId, sessionId);
        emit(event);
        if (event.type === "exit") {
          void markHostCopyAuthChanged(resolved.pool, resolved.hostId, runtimeKey, installation).catch(() => undefined);
          if (activeLoginSessions.get(key) === sessionId) activeLoginSessions.delete(key);
          reply.raw.end();
        }
      },
    );
    if (!sessionId) {
      emit({ type: "error", message: "host_offline" });
      reply.raw.end();
      return reply;
    }
    activeLoginSessions.set(key, sessionId);
    const hint = loginAction === "logout" || loginAction === "guided" ? null : authMethod?.description ?? probe.login?.hint;
    if (hint) emit({ type: "hint", text: hint });
    reply.raw.once("close", () => {
      if (activeLoginSessions.get(key) === sessionId) {
        activeLoginSessions.delete(key);
        sharedHostConnectionRegistry.closeLoginSession(resolved.hostId, sessionId);
      }
    });
    return reply;
  });

  app.post("/api/v1/hosts/:hostId/installations/:runtimeKey/:installation/login/input", async (request, reply) => {
    const resolved = await resolveOwnedHost(context, request, reply, { allowBuiltin: true });
    if (!resolved) return reply;
    const { runtimeKey, installation } = params(request);
    const data = body<{ data?: unknown }>(request).data;
    if (!runtimeKey || !installation || typeof data !== "string") return reply.code(400).send({ detail: "data is required" });
    if (data.length > LOGIN_INPUT_MAX_CHARS) {
      return reply.code(413).send({ detail: `Login input is limited to ${LOGIN_INPUT_MAX_CHARS} characters per message` });
    }
    const sessionId = activeLoginSessions.get(loginSessionKey(resolved.hostId, runtimeKey, installation));
    if (!sessionId || !sharedHostConnectionRegistry.sendLoginInput(resolved.hostId, sessionId, data)) {
      return reply.code(409).send({ detail: "No login session is open for this installation" });
    }
    return reply.code(204).send();
  });

  /**
   * The browser's OAuth redirect, delivered on the host. A login that waits
   * on a loopback redirect can only be completed by a browser on that
   * machine; a person elsewhere pastes the `http://127.0.0.1:…` address
   * their browser could not open, and the daemon makes that request
   * locally, against the port the login announced. The address is relayed,
   * never stored or logged: its query carries a one-time authorization code.
   */
  app.post("/api/v1/hosts/:hostId/installations/:runtimeKey/:installation/login/callback", async (request, reply) => {
    const resolved = await resolveOwnedHost(context, request, reply, { allowBuiltin: true });
    if (!resolved) return reply;
    const { runtimeKey, installation } = params(request);
    const url = body<{ url?: unknown }>(request).url;
    if (!runtimeKey || !installation || typeof url !== "string" || !url.trim()) return reply.code(400).send({ detail: "url is required" });
    if (url.length > LOGIN_CALLBACK_URL_MAX_CHARS) return reply.code(413).send({ detail: "The callback address is too long" });
    let parsed: URL;
    try {
      parsed = new URL(url.trim());
    } catch {
      return reply.code(422).send({ detail: "Paste the full address the browser landed on, starting with http://127.0.0.1:" });
    }
    if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
      return reply.code(422).send({ detail: "Only a loopback redirect (http://127.0.0.1:… or http://localhost:…) can be delivered to the host" });
    }
    const sessionId = activeLoginSessions.get(loginSessionKey(resolved.hostId, runtimeKey, installation));
    if (!sessionId || !sharedHostConnectionRegistry.sendLoginCallback(resolved.hostId, sessionId, url.trim())) {
      return reply.code(409).send({ detail: "No login session is open for this installation" });
    }
    return reply.code(204).send();
  });

  // `workspace add/list/remove`: authenticated by the host's own bearer
  // token, never a user session — the daemon has no session to present.
  async function authenticateHost(request: FastifyRequest, hostsRepo: ReturnType<typeof hostRepositoryFromConfig>): Promise<HostRow | null> {
    const token = bearerToken(request);
    if (!token || !hostsRepo) return null;
    return hostsRepo.authenticate(token);
  }

  // Host-bearer self-revocation lets `rainver-host unregister` complete both
  // sides without borrowing a browser session. The token is valid for this
  // Host only, and revoke is terminal, so it cannot affect another row.
  app.post("/api/v1/hosts/me/revoke", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    const hosts = hostRepositoryFromConfig(context.config);
    if (!hosts) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const host = await authenticateHost(request, hosts);
    if (!host) return reply.code(401).send({ detail: "Invalid host token" });
    if (!host.owner_user_id) return reply.code(403).send({ detail: "The server host cannot unregister through the daemon API" });
    const revoked = await hosts.revoke(host.owner_user_id, host.id);
    if (!revoked) return reply.code(401).send({ detail: "Invalid host token" });
    cutOffRevokedHost(host.id);
    return reply.code(204).send();
  });

  app.get("/api/v1/hosts/me/workspaces", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    const hosts = hostRepositoryFromConfig(context.config);
    if (!hosts || !context.config.databaseUrl) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const host = await authenticateHost(request, hosts);
    if (!host) return reply.code(401).send({ detail: "Invalid host token" });
    const locations = new PgWorkspaceLocationRepository(getDbPool(context.config.databaseUrl));
    return reply.send({ items: await locations.listForHost(host.id) });
  });

  // Upload endpoints: the daemon posts its diff/output-directory
  // contents here after a Run completes, bearer-token authenticated. A
  // host Run's diff is stored as a read-only artifact, never a code-patch
  // proposal: on an execution host a change lands without per-change review
  // (ADR 0016 §11, B65).
  app.post("/api/v1/hosts/me/runs/:runId/diff", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    const hosts = hostRepositoryFromConfig(context.config);
    if (!hosts) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const host = await authenticateHost(request, hosts);
    if (!host) return reply.code(401).send({ detail: "Invalid host token" });
    if (!hostUploadAdmitted(host.daemon_version)) return sendOutdatedUpload(reply, host.daemon_version);
    const runId = params(request).runId;
    if (!runId) return reply.code(400).send({ detail: "runId is required" });
    const parsed = HostRunDiffUploadSchema.safeParse(body(request));
    if (!parsed.success) return reply.code(422).send({ detail: "diff upload is malformed" });
    // A body with neither says nothing; one with only `git_after` is a Run
    // whose diff could not be read but whose checkout could.
    if (parsed.data.diff === null && !parsed.data.git_after) return reply.code(422).send({ detail: "diff is required" });
    const outcome = await hosts.recordDiffArtifact(host.id, host.owner_user_id, runId, parsed.data);
    if (!outcome.ok) return sendUploadRefusal(reply, outcome.reason);
    return reply.code(201).send(outcome.result);
  });

  app.post("/api/v1/hosts/me/runs/:runId/outputs", async (request, reply) => {
    const requestId = resolveRequestId(request);
    reply.header(REQUEST_ID_HEADER, requestId);
    const hosts = hostRepositoryFromConfig(context.config);
    if (!hosts) {
      return sendErrorEnvelope(reply, 502, errorEnvelope("identity_db_unavailable", "Identity database is unavailable", requestId));
    }
    const host = await authenticateHost(request, hosts);
    if (!host) return reply.code(401).send({ detail: "Invalid host token" });
    if (!hostUploadAdmitted(host.daemon_version)) return sendOutdatedUpload(reply, host.daemon_version);
    const runId = params(request).runId;
    if (!runId) return reply.code(400).send({ detail: "runId is required" });
    const parsed = HostRunOutputsUploadSchema.safeParse(body(request));
    if (!parsed.success) return reply.code(422).send({ detail: "outputs upload is malformed" });
    const outcome = await hosts.recordOutputArtifacts(host.id, host.owner_user_id, runId, parsed.data);
    if (!outcome.ok) return sendUploadRefusal(reply, outcome.reason);
    return reply.code(201).send(outcome.result);
  });


  // Hello, heartbeat, job dispatch, output, and complete. This handler
  // authenticates, records liveness, and routes frames to and from
  // `sharedHostConnectionRegistry`. Vendor stdout parsing, argv rendering,
  // and diff/artifact handling live outside this file.
  app.register(async (scoped) => {
    scoped.get("/internal/hosts/ws", {
      websocket: true,
      config: { work: "critical" },
      preValidation: async (request, reply) => {
        const token = bearerToken(request);
        if (!token) return reply.code(401).send({ detail: "Unauthorized" });
        const hosts = hostRepositoryFromConfig(context.config);
        if (!hosts) return reply.code(503).send({ detail: "database_unavailable" });
        const host = await hosts.authenticate(token);
        if (!host) return reply.code(401).send({ detail: "Unauthorized" });
        wsUpgradeHosts.set(request, host.id);
      },
    }, (socket, request) => {
      const upgradeHostId = wsUpgradeHosts.get(request) ?? null;
      let helloCompleted = false;
      let helloInProgress = false;
      // Set by the `close` handler whether or not hello finished: a hello
      // awaits the database twice, and a socket that closed meanwhile must
      // not be registered as the host's live connection — nothing would ever
      // unregister a sink that was dead when it was registered.
      let socketClosed = false;
      // The `close` event is the last thing a closing socket does: its close
      // frame has already been exchanged and `readyState` left OPEN by then.
      // A hello that finishes authenticating in that gap must see the socket
      // going and write nothing.
      const socketGone = () => socketClosed || socket.readyState !== socket.OPEN;
      // Which machine this connection is, learned at hello and reused by every
      // later acknowledgement: the probe list a daemon is told to install from
      // differs for the built-in Server Host (the release pin) and a paired one
      // (the ACP registry). A heartbeat cannot arrive before hello, so this is
      // always the connected host's own kind by the time it is read.
      let probeHostKind: ProbeHostKind = "remote";
      let acknowledgesRunCompletion = false;
      // Learned at hello: this daemon saves captured images from Run tool responses as private files.
      let runToolImageFiles = false;
      let runToolCapturePoint = false;
      const hosts = hostRepositoryFromConfig(context.config);
      const frameSink: HostFrameSink = {
        send: (frame) => socket.send(JSON.stringify(frame)),
        close: (code, reason) => socket.close(code, reason),
      };
      if (!upgradeHostId) {
        socket.close(1008, "unauthorized");
        return;
      }
      const hostId = upgradeHostId;
      const reconcileBrowserBindings = (bindings: readonly { grant: string; task: string }[] = []) => {
        if (probeHostKind !== "remote") return;
        for (const binding of bindings) sharedHostConnectionRegistry.browserPages.track({ ...binding, host: hostId });
        void sharedHostConnectionRegistry.browserPages.reconcile(dbPool(context.config), hostId, async (binding, success) => {
          const reply = await sharedHostConnectionRegistry.browser({ ...binding, kind: success ? "finish" : "stop" });
          return reply.status === "released";
        }).catch(() => undefined);
      };
      const runTools = new HostRunToolChannel(
        context.config,
        (ref) => !socketGone() && sharedHostConnectionRegistry.acceptsRunToolRequest(hostId, frameSink, ref.run_id, ref.launch_id),
        (frame) => { if (socketGone()) throw new Error("Host socket closed"); frameSink.send(frame); },
        (error) => request.log.warn({ err: error, host_id: hostId }, "Host Run tool request failed"),
        () => ({ imageFiles: runToolImageFiles, capturePoint: runToolCapturePoint }),
      );

      socket.on("message", (raw: Buffer) => {
        // Every frame from every paired host lands here, and each one awaits
        // the database. An unhandled rejection terminates the process under
        // Node's default, so a pool exhausted or a failover mid-heartbeat
        // would take the whole control plane down with it: the connection is
        // closed instead, and the daemon reconnects.
        void runAsWork("callback", async () => {
          if (!hosts) {
            socket.close(1011, "database_unavailable");
            return;
          }
          let raw_frame: unknown;
          try {
            raw_frame = JSON.parse(raw.toString("utf8"));
          } catch {
            frameSink.send({ type: "error", detail: "invalid_json" });
            return;
          }
          // One parse against the shared contract; every branch below reads
          // the typed frame and rebuilds nothing. A frame that does not parse
          // is answered, not dropped: the daemon logs the detail, and a
          // heartbeat that keeps failing shows up as the host going offline
          // rather than as a field quietly missing from its row.
          const parsed = HostDaemonFrameSchema.safeParse(raw_frame);
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            const rawType = raw_frame && typeof raw_frame === "object" && typeof (raw_frame as { type?: unknown }).type === "string"
              ? (raw_frame as { type: string }).type
              : "unknown";
            frameSink.send({ type: "error", detail: `invalid_frame ${rawType}: ${issue ? `${issue.path.join(".") || "frame"}: ${issue.message}` : "malformed"}` });
            return;
          }
          const frame = parsed.data;
          if (frame.type === "hello") {
            if (helloCompleted || helloInProgress) {
              frameSink.send({ type: "error", detail: "hello_already_processed" });
              socket.close(1008, "hello_already_processed");
              return;
            }
            helloInProgress = true;
            const token = frame.token || (bearerToken(request) ?? "");
            try {
              const host = await asLiveness(() => hosts.authenticate(token));
              if (!host || host.id !== upgradeHostId) {
                frameSink.send({ type: "error", detail: "invalid_token" });
                socket.close(1008, "invalid_token");
                return;
              }
              // The wire is versioned by the daemon, not per frame: a daemon
              // older than the floor reads fields this release sends as
              // absent and fails each Run on its own, which reports the Run
              // broken rather than the host out of date. Refusing the hello
              // names the reason once and leaves the host offline.
              if (!hostDaemonMeetsMinimumVersion(frame.daemon_version)) {
                await hosts.recordIncompatibleDaemon(host.id, frame.daemon_version || null);
                frameSink.send({
                  type: "error",
                  detail: `daemon_outdated: rainver-host ${frame.daemon_version || "unknown"} is older than the required ${MIN_HOST_DAEMON_VERSION}; update this host before it can execute Runs`,
                });
                socket.close(1008, "daemon_outdated");
                return;
              }
              helloCompleted = true;
              probeHostKind = host.kind === "server" ? "server" : "remote";
              // Closed while authenticating: the host was never online on
              // this socket, so its row is not written online either.
              if (socketGone()) return;
              await asLiveness(() => hosts.recordHeartbeat(host.id, daemonHelloInfo(frame, "hello")));
              // Closed while the heartbeat was being recorded: the `close`
              // handler ran before the row went online, so it is taken back
              // here, and the dead sink is not registered.
              if (socketGone()) {
                await hosts.markOffline(host.id);
                return;
              }
              // Revoked while this hello was in flight: the registry has
              // closed the socket; no acknowledgement, no connection.
              acknowledgesRunCompletion = frame.capabilities_json.run_completion_ack === 1;
              runToolImageFiles = frame.capabilities_json[HOST_RUN_TOOL_IMAGE_FILES] === 1;
              runToolCapturePoint = runToolImageFiles && frame.capabilities_json[HOST_RUN_TOOL_CAPTURE_POINT] === 1;
              if (!sharedHostConnectionRegistry.registerConnection(host.id, frameSink, frame.capabilities_json.sources_execution === "isolated-v1", acknowledgesRunCompletion)) return;
              frameSink.send({ type: "hello_ack", host_liveness: true, host_id: host.id, runtime_probes: acpRuntimeProbes(probeHostKind),
                ...(acknowledgesRunCompletion ? { run_completion_ack: true as const } : {}) });
              if (acknowledgesRunCompletion) sharedHostConnectionRegistry.probeReconnectedRuns(host.id, frameSink);
              reconcileBrowserBindings(frame.browser_bindings);
              void reconcilePendingManagedWorkspaceArchives(getDbPool(context.config.databaseUrl!), host.id,context.config.workspaceRoot)
                .catch(() => undefined);
              void wakeTaskBranchJobs(getDbPool(context.config.databaseUrl!), host.id)
                .catch(() => undefined);
              void wakeTaskMergesForHost(getDbPool(context.config.databaseUrl!), host.id)
                .catch(() => undefined);
              void wakeHostCommandsForHost(getDbPool(context.config.databaseUrl!), host.id)
                .catch(() => undefined);
            } finally {
              helloInProgress = false;
            }
            return;
          }
          if (!helloCompleted) {
            frameSink.send({ type: "error", detail: "not_authenticated" });
            socket.close(1008, "not_authenticated");
            return;
          }
          switch (frame.type) {
            case "run_tool_request":
              runTools.request(frame);
              return;
            case "run_tool_cancel":
              runTools.cancel(frame);
              return;
            case "run_tool_result_ack":
              runTools.acknowledge(frame);
              return;
            case "host_liveness":
              if (!await asLiveness(() => hosts.recordLiveness(upgradeHostId))) cutOffRevokedHost(upgradeHostId);
              return;
            case "heartbeat": {
              // A revoke this process did not see (or whose immediate cut-off was lost) is
              // enforced here: the row is revoked, so the connection ends.
              if (!await asLiveness(() => hosts.recordHeartbeat(upgradeHostId, daemonHelloInfo(frame, "heartbeat")))) {
                cutOffRevokedHost(upgradeHostId);
                return;
              }
              frameSink.send({ type: "heartbeat_ack", runtime_probes: acpRuntimeProbes(probeHostKind) });
              reconcileBrowserBindings(frame.browser_bindings);
              void reconcilePendingManagedWorkspaceArchives(getDbPool(context.config.databaseUrl!), hostId,context.config.workspaceRoot)
                .catch(() => undefined);
              // Standing consent on a Location is what makes a new terminal
              // conversation arrive without anyone pressing a button, and a
              // heartbeat is when this host is known reachable. Deliberately not
              // awaited: an import replays sessions and takes minutes, while an
              // acknowledged heartbeat must not wait for anything.
              scheduleAmbientSyncs(dbPool(context.config), context.config, hostId);
              return;
            }
            case "waiting_for_workspace":
              sharedHostConnectionRegistry.receiveWaitingForWorkspace(hostId, frame.run_id, frame.launch_id);
              return;
            case "launched":
              sharedHostConnectionRegistry.receiveLaunched(hostId, frame.run_id, frame.launch_id);
              return;
            case "output":
              sharedHostConnectionRegistry.receiveOutput(hostId, frame.run_id, frame.chunk, frame.launch_id);
              return;
            // The full stderr stream, not just the failure tail the
            // `complete` frame already carries — diagnostic events for the UI.
            case "stderr":
              sharedHostConnectionRegistry.receiveStderr(hostId, frame.run_id, frame.chunk, frame.launch_id);
              return;
            case "run_reconnect_state":
              if (acknowledgesRunCompletion) sharedHostConnectionRegistry.receiveReconnectedRun(hostId, frameSink, frame);
              return;
            case "complete": {
              const {type: _type, run_id, launch_id, ...completion} = frame;
              sharedHostConnectionRegistry.receiveComplete(hostId, run_id, completion, launch_id);
              if (acknowledgesRunCompletion) frameSink.send({type: "run_completion_ack", run_id, launch_id});
              return;
            }
            case "task_run_settle_result":
            case "task_branch_delete_result":
            case "workspace_scope_result":
            case "workspace_integration_result":
      case "execution_workspace_result":
            case "task_merge_step_result":
            case "task_merge_abort_result":
            case "task_merge_finish_result": {
              const { type, request_id: requestId, ...reply } = frame;
              sharedHostConnectionRegistry.receiveTaskBranchResult(hostId, type, requestId, reply);
              return;
            }
            case "login_output":
              sharedHostConnectionRegistry.receiveLoginEvent(hostId, frame.session_id, { type: "output", data: frame.data });
              return;
            case "login_callback_wanted":
              sharedHostConnectionRegistry.receiveLoginEvent(hostId, frame.session_id, { type: "callback_wanted", port: frame.port, authorize_url: frame.authorize_url });
              return;
            case "login_exit":
              sharedHostConnectionRegistry.receiveLoginEvent(hostId, frame.session_id, {
                type: "exit", exit_code: frame.exit_code, logged_in: frame.logged_in,
                ...(frame.outcome ? { outcome: frame.outcome, detail: frame.detail ?? null } : {}),
              });
              return;
            case "login_prompt":
              sharedHostConnectionRegistry.receiveLoginEvent(hostId, frame.session_id, { type: "prompt", prompt: frame.prompt });
              return;
            case "ambient_import_session":
              sharedHostConnectionRegistry.receiveAmbientImportSession(hostId, frame.request_id, frame.session);
              return;
            case "ambient_import_result":
              sharedHostConnectionRegistry.receiveAmbientImportResult(hostId, frame.request_id, {
                ok: frame.ok,
                error: frame.error,
                session_count: frame.session_count,
                listed_session_ids: frame.listed_session_ids,
                candidates: frame.candidates,
                next_cursor: frame.next_cursor,
              });
              return;
            case "browser_reply":
              sharedHostConnectionRegistry.browserReply(hostId, frame.request_id, frame.reply);
              return;
            case "folder_read_result": {
              // The shape is the contract's; what the result *contains* is
              // checked against the folder-read limits and path policy here,
              // because that is policy, not wire shape. A result that fails
              // still settles its caller: leaving it pending would surface as
              // a timeout, hiding the real cause.
              const result = parseFolderReadResultFrame(frame)
                ?? { ok: false as const, error: "read_failed" as const, message: "The host returned a malformed folder_read_result frame." };
              sharedHostConnectionRegistry.receiveFolderReadResult(hostId, frame.request_id, result);
              return;
            }
            case "folder_write_result": {
              const result = parseFolderWriteResultFrame(frame)
                ?? { ok: false as const, error: "write_failed" as const, message: "The host returned a malformed folder_write_result frame." };
              sharedHostConnectionRegistry.receiveFolderWriteResult(hostId, frame.request_id, result);
              return;
            }
            case "usage_probe_result":
              sharedHostConnectionRegistry.receiveUsageProbeResult(hostId, frame.request_id, frame.quota);
              return;
            case "source_rejected": return;
            case "source_request":
              sharedHostConnectionRegistry.receiveSourceRequest(hostId, frame.execution_id, frame.request); return;
            case "source_result":
              sharedHostConnectionRegistry.receiveSourceResult(hostId, frame.execution_id, frame.result); return;
            case "command_result": {
              sharedHostConnectionRegistry.receiveCommandResult(hostId, frame.request_id, {
                exit_code: frame.exit_code,
                stdout: frame.stdout,
                stderr: frame.stderr,
                timed_out: frame.timed_out,
                error: frame.error,
                // The workspace listing, when the request asked for one.
                // Do not drop `entries`. The host is the only one that can see them.
                ...(frame.entries ? { entries: frame.entries } : {}),
                ...(frame.development_verification ? { development_verification: frame.development_verification } : {}),
              });
              return;
            }
            case "skill_scan_result":
            case "skill_read_result":
            case "list_dirs_result":
            case "workspace_register_result":
            case "workspace_forget_result": {
              const { type: _type, request_id, ...result } = frame;
              sharedHostConnectionRegistry.receiveHostActionResult(hostId, request_id, result);
              return;
            }
            case "managed_workspace_result":
              sharedHostConnectionRegistry.receiveManagedWorkspaceResult(hostId, frame.request_id, {
                ok: frame.ok,
                changed: frame.changed,
                error: frame.error,
                ...(frame.error_code ? { error_code: frame.error_code } : {}),
              });
              return;
            case "ordinary_account_result": {
              const { type: _type, request_id, ...result } = frame;
              sharedHostConnectionRegistry.receiveOrdinaryAccountResult(hostId, request_id, result);
              return;
            }
            case "ordinary_account_session_event":
              sharedHostConnectionRegistry.receiveOrdinaryAccountSessionEvent(hostId, frame.session_id, frame.event);
              return;
            case "ordinary_tool_result": {
              const { type: _type, request_id, ...result } = frame;
              sharedHostConnectionRegistry.receiveOrdinaryToolResult(hostId, request_id, result);
              return;
            }
            case "host_command_result":
              sharedHostConnectionRegistry.receiveHostCommandResult(hostId, frame);
              return;
            case "tool_result":
              sharedHostConnectionRegistry.receiveToolResult(hostId, frame.request_id, {
                ok: frame.ok,
                error: frame.error,
                installation: frame.installation,
                from_version: frame.from_version,
                to_version: frame.to_version,
              });
              return;
          }
        }).catch(() => {
          socket.close(1011, "host_frame_failed");
        });
      });

      socket.on("close", () => {
        socketClosed = true;
        runTools.close();
        if (!helloCompleted) return;
        const wasLive = sharedHostConnectionRegistry.unregisterConnection(hostId, frameSink);
        // Superseded by this host's newer connection, which is still live:
        // the host is online on that one, and marking it offline here would
        // undo the heartbeat the new hello just recorded.
        if (!wasLive && sharedHostConnectionRegistry.isOnline(hostId)) return;
        const hostsOnClose = hostRepositoryFromConfig(context.config);
        // Caught, not just fired: this is the last write of a connection that
        // is already gone, and an unhandled rejection terminates the process
        // under Node's default. A database that cannot take the write leaves
        // the Host looking online until the next heartbeat sweep.
        void hostsOnClose?.markOffline(hostId).catch(() => undefined);
      });
    });
  });
}
