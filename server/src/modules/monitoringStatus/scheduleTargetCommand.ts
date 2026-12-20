/**
 * Runs another domain's operation-core command inside a schedule control operation: its own `resolve`, `authorize`
 * (locks, owner and Project writer rules), `execute` and `authorizeResult`, in this operation's transaction, so nothing
 * about who may change what is decided here. A domain refusal (409/422) becomes a reason the Agent can relay; an
 * access refusal reads as not found, never naming what the person cannot reach.
 */
import { OperationError, OperationRefusal } from "../systemActions/operations/errors.js";
import { ZodError } from "zod";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { ScheduleTargetRefusal, type ScheduleDomainCommand, type ScheduleTargetContext } from "./scheduleTargetTypes.js";

export function translateDomainError(error: unknown, notFound: () => ScheduleTargetRefusal): unknown {
  if (error instanceof ScheduleTargetRefusal) return error;
  if (error instanceof OperationRefusal) {
    const { message, metadata } = error.body("").error as { message: string; metadata?: Record<string, unknown> };
    const named = [metadata?.reason, metadata?.code].find((value): value is string => typeof value === "string" && /^[a-z_]{3,80}$/.test(value));
    return new ScheduleTargetRefusal(error.httpStatus === 422 ? 422 : 409, named ?? "schedule_not_permitted", message);
  }
  const status = (error as { statusCode?: unknown }).statusCode ?? (error instanceof OperationError ? error.httpStatus : undefined);
  if (status === 404 || status === 403) return notFound();
  if (status === 409 || status === 422 || status === 400) {
    const body = (error as { responseBody?: { error?: unknown; code?: unknown } }).responseBody;
    const named = [body?.code, body?.error, (error as { metadata?: { code?: unknown; reason?: unknown } }).metadata?.code,
      (error as { metadata?: { reason?: unknown } }).metadata?.reason].find((value): value is string => typeof value === "string" && /^[a-z_]{3,80}$/.test(value));
    return new ScheduleTargetRefusal(status === 409 ? 409 : 422, named ?? "schedule_not_permitted", (error as Error).message.replaceAll("_", " "));
  }
  return error;
}

export async function domainStep<T>(work: () => Promise<T>, notFound: () => ScheduleTargetRefusal): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw translateDomainError(error, notFound);
  }
}

/** The domain's own error classification first (its validation and conflicts), then the relayable reason. */
async function classified<T>(steps: OperationRegistration, work: () => Promise<T>, notFound: () => ScheduleTargetRefusal): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const named = error instanceof ScheduleTargetRefusal ? undefined : steps.classifyError?.(error);
    // A classification that kept the domain's own message (a refusal) relays it; a bare code keeps the original text.
    throw translateDomainError(named instanceof OperationRefusal ? named : error instanceof ZodError ? new ScheduleTargetRefusal(422, "schedule_invalid", "The stored configuration of this item is not valid for that change; its owner repairs it in its own page.") : error, notFound);
  }
}

/** The command's own checks and locks, without writing (a schedule operation's `prepare`). */
export async function authorizeDomainCommand(ctx: ScheduleTargetContext, id: ScheduleDomainCommand, body: unknown, notFound: () => ScheduleTargetRefusal) {
  const steps = ctx.commands.get(id)!;
  await classified(steps, async () => {
    const scope = await steps.resolve(ctx.db, body, ctx.actor);
    await steps.authorize(ctx.db, body, ctx.actor, scope);
  }, notFound);
}

/** The whole command: checks and locks again (idempotent under the locks already held), the write, its result release. */
export async function runDomainCommand<T>(ctx: ScheduleTargetContext, id: ScheduleDomainCommand, body: unknown, notFound: () => ScheduleTargetRefusal): Promise<T> {
  const steps = ctx.commands.get(id)!;
  return classified(steps, async () => {
    const scope = await steps.resolve(ctx.db, body, ctx.actor);
    await steps.authorize(ctx.db, body, ctx.actor, scope);
    const output = await steps.execute(ctx.db, body, ctx.actor);
    await steps.authorizeResult?.(ctx.db, output, ctx.actor);
    return output as T;
  }, notFound);
}
