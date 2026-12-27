import type { FastifyRequest } from "fastify";
import type { ServerConfig } from "../../config.js";
import { bodyWithheld } from "../access/contentAccessTypes.js";
import { introspectIdentity } from "../auth/identity.js";
import type { PgRunRepository } from "./repository.js";

export type TurnAccess = { ok: true } | { ok: false; status: 401 | 404 };

/**
 * Whether the person a Run's turn was read for may still read it in full.
 *
 * The same two gates the request came in through — the session (pinned to the
 * Space it resolved, so a changed default Space cannot move it) and the Run's
 * current full read — asked again, because access can end after the request was
 * authorized: logout, session revocation, removal from the Space or Project, a
 * Run made private or summary-only, all land while a turn is being read or its
 * stream is open. A different person behind the same request is a lost session
 * (401). A failed lookup throws; the caller sends nothing rather than guess.
 *
 * Whatever is sent of a turn, over its stream or in one answer, is read first,
 * then checked here, then written with no await in between. What leaves was
 * therefore read before a check that still let this person read the Run in full.
 */
export async function currentTurnAccess(
  config: ServerConfig,
  request: FastifyRequest,
  repository: PgRunRepository,
  identity: { spaceId: string; userId: string },
  runId: string,
): Promise<TurnAccess> {
  const current = await introspectIdentity(config, request, undefined, identity.spaceId);
  if (!current.ok) {
    if (current.reason !== "denied") throw new Error("Turn reader's identity unavailable");
    return { ok: false, status: current.statusCode === 401 ? 401 : 404 };
  }
  if (current.userId !== identity.userId) return { ok: false, status: 401 };
  const run = await repository.getFollowedRun(identity.spaceId, identity.userId, runId, { toRead: true });
  return run && !bodyWithheld(run.effective_access_level) ? { ok: true } : { ok: false, status: 404 };
}
