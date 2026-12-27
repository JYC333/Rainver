import { createHash } from "node:crypto";
import type { FollowedTurn, RunTurn, TurnPart } from "@rainver/protocol";

/** The first `count` parts, as a reader names them that has them. */
const mark = (parts: readonly TurnPart[], count: number) =>
  `${count}.${createHash("sha256").update(JSON.stringify(parts.slice(0, count))).digest("base64url")}`;

/** How many leading parts have come to rest: those before the first step under way, without the last part, which can still grow. */
function settledParts(parts: readonly TurnPart[]): number {
  const underWay = parts.findIndex((part) => part.type === "tool_call" && (part.status === "pending" || part.status === "running"));
  return Math.max(0, Math.min(underWay < 0 ? parts.length : underWay, parts.length - 1));
}

/**
 * The turn as its stream would show it, for a reader that asks again and again instead (`FollowedTurnSchema`).
 * `liveText` is a managed Run's prose so far, which no log holds; the reply the projection has replaces it.
 *
 * Nothing is remembered between two reads. The parts the reader says it has are compared with what they are now, and
 * sent again when they differ: a late change of an early step costs one whole turn.
 */
export function followedTurn(turn: RunTurn, held: string, liveText: string | null): FollowedTurn {
  const parts: TurnPart[] = liveText && !turn.parts.some((part) => part.type === "text")
    ? [...turn.parts, { type: "text", index: turn.parts.length, text: liveText, streamed: true }]
    : turn.parts;
  const count = Number.parseInt(held, 10);
  const from = count > 0 && count <= parts.length && held === mark(parts, count) ? count : 0;
  return { ...turn, parts: parts.slice(from), parts_from: from, held: mark(parts, settledParts(parts)) };
}
