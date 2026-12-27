import { listRunProposalSummaries } from "../proposals/runSummaries.js";
import { stateChangingReadAllowed } from "../../gateway/csrfOrigin.js";
import { readRunFilePreview } from "./filePreview.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { IdSchema, RUN_DETAILS_BATCH, type RunDetailsPage } from "@rainver/protocol";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { checkInternalToken } from "../../gateway/internalAuth.js";
import { PgActivityRepository } from "../activity/repository.js";
import { PgArtifactRepository } from "../artifacts/repository.js";
import { HttpError, params, parseBody, query, resolveIdentity as resolveRouteIdentity, dbPool, page, sendRouteError } from "../routeUtils/common.js";
import { PgRunRepository, type VisibleRunRecord } from "./repository.js";
import { bodyWithheld } from "../access/contentAccessTypes.js";
import { authorizeRunCommand } from "./runCommandAuthority.js";
import type { RunOrchestrationService } from "./orchestrationService.js";
import { buildRunOrchestration } from "./orchestrationFactory.js";
import { readAuthorizedRunTraceBundle } from "../runtimeContext/contextTrace.js";
import { currentTurnAccess } from "./turnAccess.js";
import { loadRunTurn } from "./turnReadModel.js";
import { followedTurn } from "./followedTurn.js";
import { bufferedChatText } from "../streaming/conversationDeltaBus.js";
import { liveInputChannel } from "./liveInput.js";
import { liveInputDeliveryState } from "./liveInputService.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { assembleRunInputEnvelope, logicalRunInput } from "./runInputEnvelope.js";
import {
  artifactSummaryToOut,
  proposalSummaryToOut,
  runEventToOut,
  runFinalizationToOut,
  runLineageToOut,
  runStepToOut,
  runToOut,
} from "./runReadModel.js";
import { readRunDetails, runDetailOf } from "./runDetails.js";
import { resolveRunRemoteness } from "./runRemoteness.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import {
  boundedInt, runArtifactsPersonRead, runAttemptsPersonRead, runDetailPersonRead, runEvaluationPersonRead, runEvaluationsPersonRead,
  runFinalizationPersonRead, runFinalizationsPersonRead, runListPersonRead, runProposalsPersonRead, runStatusPersonRead, runVerificationsPersonRead,
} from "./personReads.js";
import { nonBlankString, objectValue } from "../routeUtils/values.js";
import { bodyText } from "../routeUtils/common.js";

interface RunsCommandServices {
  orchestration: Pick<RunOrchestrationService, "executeRun" | "cancelRun">;
  repository: Pick<PgRunRepository, "getVisibleRun" | "getFollowedRun">;
}

/** `run_id=<id>`, repeated. */
const detailsQuery = z.object({
  run_id: z.preprocess(value => Array.isArray(value) ? value : [value], z.array(IdSchema).min(1).max(RUN_DETAILS_BATCH)),
}).strict();

type RunsCommandServicesFactory = (context: ModuleContext) => RunsCommandServices;
type RunsIdentity = { spaceId: string; userId: string };
type RunsIdentityOverride =
  | RunsIdentity
  | ((request: FastifyRequest) => Promise<RunsIdentity | null> | RunsIdentity | null);

let servicesFactoryOverride: RunsCommandServicesFactory | null = null;
let identityOverride: RunsIdentityOverride | null = null;

export function __setRunsCommandServicesFactoryForTests(
  factory: RunsCommandServicesFactory | null,
): void {
  servicesFactoryOverride = factory;
}

export function __setRunsIdentityForTests(identity: RunsIdentityOverride | null): void {
  identityOverride = identity;
}

function jsonBody(request: FastifyRequest): Record<string, unknown> {
  const text = bodyText(request);
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

async function resolveIdentity(
  context: ModuleContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<{ spaceId: string; userId: string } | null> {
  if (identityOverride) {
    return typeof identityOverride === "function"
      ? identityOverride(request)
      : identityOverride;
  }
  return resolveRouteIdentity(context.config, request, reply);
}

/** Exported for the hosts module's dispatch endpoint, which executes a Run through the same orchestration wiring as every other Run entrypoint. */
function commandServices(context: ModuleContext): RunsCommandServices {
  if (servicesFactoryOverride) return servicesFactoryOverride(context);
  return buildRunOrchestration(context.config);
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const run = { runId: "run_id" };
  registerOperationAdapters(app, context.config, [
    { method: "PATCH", url: "/api/v1/runs/:runId/stop", operation: "run.stop", params: run },
    { method: "POST", url: "/api/v1/runs/:runId/abandon", operation: "run.abandon", params: run },
    { method: "POST", url: "/api/v1/runs/:runId/resume", operation: "run.resume", params: run },
    // A `?runtime=` override was always refused; binding it makes the strict input refuse it still.
    { method: "POST", url: "/api/v1/runs/:runId/execute", operation: "run.execute", params: run, query: { runtime: "runtime" } },
    { method: "POST", url: "/api/v1/runs/:runId/finalize", operation: "run.finalize", params: run },
    { method: "PATCH", url: "/api/v1/runs/:runId/quota-recovery", operation: "run.quota_recovery.update", params: run },
    { method: "POST", url: "/api/v1/runs/:runId/live-input", operation: "run.live_input.submit", params: run },
  ]);
  app.get("/api/v1/runs/:runId/live-input", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      const runId = params(request).runId!;
      const run = await authorizeRunCommand(commandServices(context).repository, identity, runId, "steer");
      const channel = liveInputChannel(runId);
      reply.header("cache-control", "no-store");
      const available = run.status === "running" && Boolean(run.session_id) && channel?.available() === true;
      // After a `run.live_input.submit` command, the delivery outcome of that one message.
      const messageId = query(request).message_id;
      const delivery = messageId ? await liveInputDeliveryState(dbPool(context.config), identity.spaceId, run.id, messageId) : undefined;
      return reply.send({ available, binding_id: available ? channel!.delivery.id : null, ...(messageId ? { delivery_state: delivery ?? null } : {}) });
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.get("/api/v1/runs/:runId/file-preview", async (request, reply) => {
    if (!stateChangingReadAllowed(request, context.config.frontendUrl)) return reply.code(403).send({ detail: "Cross-site request refused" });
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      reply.header("cache-control", "no-store");
      return reply.send(await readRunFilePreview(dbPool(context.config), context.config, identity, params(request).runId!, query(request).path ?? "", query(request).output_ref ?? null));
    } catch (error) { return sendRouteError(reply, error); }
  });
  // Service-authenticated internal execute for synchronous server callers
  // (currently the agents chat turn). Same orchestration authority as the
  // public route; identity is the internal service token, and the caller
  // supplies the run/space ids it already validated.
  app.post("/internal/runs/execute", async (request, reply) => {
    if (!checkInternalToken(context.config, request)) {
      return reply.code(401).send({ detail: "Unauthorized" });
    }
    const body = jsonBody(request);
    const runId = nonBlankString(body.run_id);
    const spaceId = nonBlankString(body.space_id);
    if (!runId || !spaceId) {
      return reply.code(422).send({ detail: "run_id and space_id are required" });
    }
    const services = commandServices(context);
    const result = await services.orchestration.executeRun({
      run_id: runId,
      space_id: spaceId,
      worker_id: nonBlankString(body.worker_id) ?? "internal",
      command_source: "internal",
    });
    return reply.send(result);
  });


  registerPersonReadRoute(app, runListPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runListPersonRead.deps(dbPool(context.config), context.config));

  registerPersonReadRoute(app, runStatusPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runStatusPersonRead.deps(dbPool(context.config), context.config));

  app.get("/api/v1/runs/:runId/io", async (request, reply) => {
    const result = await visibleRun(context, request, reply);
    if (!result) return reply;
    const { repository, run } = result;
    const summaryOnly = bodyWithheld(run.effective_access_level);
    const [events, artifacts] = await Promise.all([
      summaryOnly ? [] : repository.listRunEvents(run.space_id, run.id, [...LOGICAL_RUNTIME_EVENT_TYPES]),
      PgArtifactRepository.fromConfig(context.config).listVisible(
        run.space_id,
        result.identity.userId,
        { runId: run.id, limit: 200, offset: 0 },
      ),
    ]);
    const output = objectValue(run.output_json);
    return reply.send({
      schema_version: "run_io.v1",
      run_id: run.id,
      input: summaryOnly ? null : logicalRunInput(assembleRunInputEnvelope(run)),
      output: summaryOnly || output.schema_version !== "run_output.v1" ? null : output,
      events: events.map((event) => runEventToOut(event, run.effective_access_level)),
      artifact_refs: artifacts.items.map((artifact) => ({
        id: artifact.id,
        artifact_type: artifact.artifact_type,
        title: artifact.title,
      })),
    });
  });

  app.get("/api/v1/runs/:runId/activities", async (request, reply) => {
    const result = await visibleRun(context, request, reply);
    if (!result) return reply;
    const q = query(request);
    const limit = boundedInt(q.limit, 100, 1, 200);
    const offset = boundedInt(q.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const items = await new PgActivityRepository(dbPool(context.config)).list(
      { spaceId: result.run.space_id, userId: result.identity.userId },
      {
        sourceRunId: result.run.id,
        limit,
        offset,
      },
    );
    return reply.send(page(items, items.length, limit, offset));
  });

  registerPersonReadRoute(app, runArtifactsPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runArtifactsPersonRead.deps(dbPool(context.config), context.config));

  registerPersonReadRoute(app, runProposalsPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runProposalsPersonRead.deps(dbPool(context.config), context.config));

  app.get("/api/v1/runs/:runId/trace", async (request, reply) => {
    const result = await visibleRun(context, request, reply);
    if (!result) return reply;
    const { repository, run, identity } = result;
    const [rawSteps, rawEvents, artifacts, proposals, children, finalization] = await Promise.all([
      repository.listRunSteps(run.space_id, run.id),
      repository.listRunEvents(run.space_id, run.id),
      traceArtifacts(context, run, identity.userId),
      listRunProposalSummaries(dbPool(context.config), run.space_id, run.id, identity.userId),
      repository.listChildRuns(run.space_id, run.id, identity.userId),
      repository.getLatestRunFinalization(run.space_id, run.id),
    ]);
    const { steps, events, invocationSnapshots, contextTrace } = await readAuthorizedRunTraceBundle(
      dbPool(context.config), identity, run, {
        steps: rawSteps,
        events: rawEvents,
        visibleArtifactIds: new Set(artifacts.map((item) => String(item.id))),
        visibleProposalIds: new Set(proposals.map((item) => item.id)),
      },
    );
    return reply.send({
      run: await runToOutWithProvider(repository, run),
      agent: null,
      agent_version: null,
      model_provider: null,
      invocation_snapshots: invocationSnapshots,
      context_trace: contextTrace,
      steps: steps.map((step) => runStepToOut(step, run.effective_access_level)),
      events: events.map((event) => runEventToOut(event, run.effective_access_level)),
      artifacts,
      proposals: proposals.map((proposal) => proposalSummaryToOut(proposal)),
      finalization: finalization ? runFinalizationToOut(finalization, run.effective_access_level) : null,
      parent: null,
      children: children.map(runLineageToOut),
    });
  });

  /**
   * The Run's turn, as ordered parts.
   *
   * One shape for every conversation surface, whichever event log this Run
   * wrote to. Always the whole turn: see `loadRunTurn` on why a partial read
   * is not something a client could use. Only a client that follows the live
   * turn without its stream (`held`) is spared the parts it says it has.
   */
  app.get("/api/v1/runs/:runId/turn", async (request, reply) => {
    const result = await visibleRun(context, request, reply, "followed");
    if (!result) return reply;
    if (bodyWithheld(result.run.effective_access_level)) {
      return reply.code(404).send({ detail: "Run not found" });
    }
    const { held } = request.query as { held?: unknown };
    const turn = await loadRunTurn(dbPool(context.config), {
      spaceId: result.run.space_id,
      runId: result.run.id,
      viewerUserId: result.identity.userId,
      includeReadingSubject: true,
    });
    if (!turn) return reply.code(404).send({ detail: "Run not found" });
    const answer = typeof held === "string"
      ? followedTurn(turn, held, turn.source === "run_events" ? bufferedChatText(turn.run_id) : null) : turn;
    // Access can end while the turn is read. As with its stream, nothing is awaited after this check.
    const access = await currentTurnAccess(context.config, request, result.repository, result.identity, result.run.id);
    if (!access.ok) return reply.code(access.status).send({ detail: access.status === 401 ? "Authentication required" : "Run not found" });
    return reply.send(answer);
  });

  registerPersonReadRoute(app, runAttemptsPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runAttemptsPersonRead.deps(dbPool(context.config), context.config));

  registerPersonReadRoute(app, runFinalizationPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runFinalizationPersonRead.deps(dbPool(context.config), context.config));

  registerPersonReadRoute(app, runFinalizationsPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runFinalizationsPersonRead.deps(dbPool(context.config), context.config));

  registerPersonReadRoute(app, runEvaluationPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runEvaluationPersonRead.deps(dbPool(context.config), context.config));

  registerPersonReadRoute(app, runEvaluationsPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runEvaluationsPersonRead.deps(dbPool(context.config), context.config));

  registerPersonReadRoute(app, runVerificationsPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runVerificationsPersonRead.deps(dbPool(context.config), context.config));

  registerPersonReadRoute(app, runDetailPersonRead, (request, reply) => resolveIdentity(context, request, reply),
    () => runDetailPersonRead.deps(dbPool(context.config), context.config));

  // Several `runs.get` answers in one response, for a page that shows many Runs. The set is bounded and read once.
  app.get("/api/v1/runs/details", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      const runIds = [...new Set(parseBody(detailsQuery, request.query).run_id)];
      const reads = await readRunDetails(runDetailPersonRead.deps(dbPool(context.config), context.config), identity, runIds);
      const answer: RunDetailsPage<Record<string, unknown>> = { items: runIds.map((run_id) => {
        try {
          return { run_id, run: runDetailOf(reads, run_id) };
        } catch (error) {
          if (error instanceof HttpError && error.statusCode < 500) return { run_id, error: { status: error.statusCode, detail: error.message } };
          request.log.error({ err: error, run_id }, "run detail read failed");
          return { run_id, error: { status: 500, detail: "This Run could not be read; the server log has the details." } };
        }
      }) };
      return reply.send(answer);
    } catch (error) { return sendRouteError(reply, error); }
  });


}


const LOGICAL_RUNTIME_EVENT_TYPES = new Set([
  "assistant_message_completed",
  "tool_call_started",
  "tool_call_completed",
  "tool_call_failed",
  "approval_requested",
  "approval_resolved",
  "artifact_produced",
  "output_validation_completed",
  "warning",
  "error",
  "state_transition",
]);

async function visibleRun(
  context: ModuleContext,
  request: FastifyRequest,
  reply: FastifyReply,
  as: "shown" | "followed" = "shown",
): Promise<{ repository: PgRunRepository; run: VisibleRunRecord; identity: RunsIdentity } | null> {
  const identity = await resolveIdentity(context, request, reply);
  if (!identity) return null;
  const repository = PgRunRepository.fromConfig(context.config);
  const runId = params(request).runId ?? "";
  const run = as === "followed" ? await repository.getFollowedRun(identity.spaceId, identity.userId, runId, { toRead: true })
    : await repository.getVisibleRun(identity.spaceId, identity.userId, runId);
  if (!run) {
    reply.code(404).send({ detail: "Run not found in this space" });
    return null;
  }
  return { repository, run, identity };
}

async function runToOutWithProvider(
  repository: PgRunRepository,
  run: VisibleRunRecord,
): Promise<Record<string, unknown>> {
  const [providers, remote] = await Promise.all([
    repository.getModelProviderSummaries(run.space_id, [run.model_provider_id]),
    // A remote run records a provider it never used, so the read model has to
    // know where this run actually executes before it claims the adapter used
    // one.
    resolveRunRemoteness(repository.queryable, [run]),
  ]);
  return runToOut(run, providers.get(run.model_provider_id ?? "") ?? null, { executes_remotely: remote.has(run.id) });
}


/**
 * The Run's Artifacts as the Artifact collection releases them to this
 * viewer: its content, Room and Source-derived row gates and its withheld
 * titles. System archives stay listed here, oldest first, as before.
 */
async function traceArtifacts(context: ModuleContext, run: { space_id: string; id: string }, userId: string): Promise<Record<string, unknown>[]> {
  const artifacts = PgArtifactRepository.fromConfig(context.config);
  const items = await artifacts.listVisibleForRun(run.space_id, userId, run.id);
  return items.map((item) => artifactSummaryToOut({
    id: item.id, space_id: item.space_id, run_id: item.run_id, proposal_id: item.proposal_id, artifact_type: item.artifact_type,
    title: item.title, mime_type: item.mime_type, visibility: item.visibility, created_at: item.created_at,
  }));
}
