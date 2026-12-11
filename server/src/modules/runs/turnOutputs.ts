import { RUN_OUTPUT_LINK_PREFIX, type TurnOutputs, type TurnPart } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { listReadableHostOutputs } from "../artifacts/repository.js";
import { currentOutputLaunch, outputRef, readOutputDelivery } from "../hosts/runOutputDelivery.js";

/** Run statuses whose current launch may still upload its output directory. */
export const OUTPUT_OPEN_RUN_STATUSES = new Set(["queued", "running", "cancelling", "waiting_for_dependency", "waiting_for_review"]);

/** The launches whose text in this turn links a Run output file. */
export function linkedOutputRefs(parts: readonly TurnPart[]): string[] {
  const refs = new Set<string>();
  for (const part of parts) {
    if (part.type === "text" && part.output_ref && part.text.includes(RUN_OUTPUT_LINK_PREFIX)) refs.add(part.output_ref);
  }
  return [...refs];
}

/**
 * What each launch named by a text part's `output_ref` delivered that this
 * reader can open, decided before anything is clicked: a link is offered only
 * for a file its own launch uploaded and the reader may read, never for a
 * same-named file of another launch. `pending` is the Run's current launch
 * before its upload lands; any other launch without a readable delivery is
 * `unavailable`. Without a viewer nothing is listed (callers fall back to
 * resolving on click).
 */
export async function loadTurnOutputs(
  db: Queryable,
  input: { spaceId: string; runId: string; viewerUserId: string; refs: readonly string[] },
): Promise<TurnOutputs> {
  if (input.refs.length === 0) return [];
  const { rows: [run] } = await db.query<{ status: string; output_json: unknown }>(
    `SELECT r.status, r.output_json FROM runs r WHERE r.space_id = $1 AND r.id = $2`,
    [input.spaceId, input.runId],
  );
  if (!run) return [];
  const readable = await listReadableHostOutputs(db, input.spaceId, input.viewerUserId, input.runId);
  const delivery = readOutputDelivery(run.output_json);
  const deliveredRef = delivery ? outputRef(delivery.launch_id) : null;
  const current = await currentOutputLaunch(db, input.spaceId, input.runId);
  const currentRef = current?.launch_id ? outputRef(current.launch_id) : null;
  // `pending` only while that launch can still upload. A supervisor review
  // parks the Run in `waiting_for_review` over an attempt that already ended
  // (`attemptAcceptsOutputs`): its undelivered files are missing, not coming.
  const open = OUTPUT_OPEN_RUN_STATUSES.has(run.status) && current?.open === true;
  return input.refs.map((ref) => {
    const files = [...new Set(readable.filter((file) => outputRef(file.launch_id) === ref).map((file) => file.name))].sort();
    const delivered = files.length > 0 || deliveredRef === ref;
    const state = delivered ? "delivered" as const : open && currentRef === ref ? "pending" as const : "unavailable" as const;
    return { ref, state, files };
  });
}
