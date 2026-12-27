import type { FastifyInstance, FastifyRequest } from "fastify";
import { captureWork, runAsWork, type WorkClass } from "../db/admission.js";

/**
 * A person's sends, and everything that stops work already under way. Other
 * writes can be repeated a moment later; these are what someone does when the
 * server is busy. A route outside the operation core declares
 * `config: { work: "critical" }` instead.
 */
export const CRITICAL_OPERATIONS: ReadonlySet<string> = new Set([
  "room.message.send", "room.message.retry", "room.message.continue_after_proposal", "agent.chat.send", "agent.chat.retry", "agent_group.message.send",
  "session.message.add", "assistant.transfer.send", "run.live_input.submit",
  "run.stop", "run.abandon", "agent_group.status.set", "room.discussion.stop", "room.message.withdraw_queued",
  "job.cancel", "project.operation.cancel", "deployment.job.cancel", "research.cancel_acquisition",
  "briefing.personal.cancel", "briefing.project.cancel", "reading.deep_read.cancel", "reading_method.generation.cancel",
  "reading_method.trial.cancel", "source.goal.theme.cancel", "source.material.cancel",
]);

/** Decided from the matched route alone, before authentication: a class changes when work is served, never whether. */
export function requestWork(request: FastifyRequest): WorkClass {
  const { config, url } = request.routeOptions;
  if (config.work) return config.work;
  const operation = config.operationEntry ? (request.params as { opId?: string } | undefined)?.opId : config.operation;
  if (operation && CRITICAL_OPERATIONS.has(operation)) return "critical";
  // A Host's uploads and workspace reports for its Runs, under its own token.
  return url?.startsWith("/api/v1/hosts/me/") ? "callback" : "ordinary";
}

const units = new WeakMap<FastifyRequest, ReturnType<typeof captureWork>>();

/** One work unit per request, from its first hook to the end of its handler. */
export function registerWorkAdmission(app: FastifyInstance): void {
  app.addHook("onRequest", (request, _reply, done) => {
    runAsWork(requestWork(request), () => { units.set(request, captureWork()); done(); });
  });
  // Reading a body resumes in the socket's context, which has lost the unit.
  app.addHook("preValidation", (request, _reply, done) => {
    const unit = units.get(request);
    if (unit) unit(done); else done();
  });
}
