/** Resolve and attach thread references inside the Room transaction. */

import { RoomMutationError } from "./roomMutationError.js";
import type { ThreadReferencePick } from "@rainver/protocol";
import { resolveBriefingHighlightReference } from "../informationDigest/briefing/followUp.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { PgSessionRepository } from "../sessions/repository.js";
import type { RoomRecord } from "./repository.js";
import {
  REFERENCE_BATCH_TOKEN_BUDGET,
  assertDisclosureConfirmed,
  disclosureGainedBy,
  resolveThreadReference,
} from "./threadReferences.js";

type RoomIdentity = { spaceId: string; userId: string };

export class RoomReferenceService {
  /**
   * Copy picked content into a conversation, as `reference` messages.
   *
   * Each pick is resolved under the attacher's identity — a person can only
   * copy what they can read, and not by oversight — and then it is the
   * target's own content. Crossing an audience boundary is refused until the
   * person confirms it, with the people who would gain access named.
   */
  async attach(
    client: Queryable,
    room: RoomRecord,
    identity: RoomIdentity,
    conversationId: string,
    input: { references: ThreadReferencePick[]; confirm_disclosure?: boolean | readonly string[] },
  ): Promise<number> {
    // Split across the batch so the whole attach costs one budget, however
    // many pieces it was picked as.
    const budget = Math.max(1, Math.floor(REFERENCE_BATCH_TOKEN_BUDGET / input.references.length));
    const resolved = [];
    for (const pick of input.references) {
      resolved.push(pick.kind === "briefing_highlight"
        ? await resolveBriefingHighlightReference(client, identity, pick, room, budget)
        : await resolveThreadReference(client, identity, pick, room.project_id, budget));
    }
    // Content whose audience may never grow is refused, not confirmed, when the target reaches further.
    // Another person's private data (their Gmail, carried by a conversation pick) is refused the same way.
    const fixed = resolved.filter((reference) => reference.disclosable === false);
    if ((await disclosureGainedBy(client, identity.spaceId, room, identity.userId, fixed)).length > 0) {
      if (fixed.some((reference) => reference.nonDisclosableCode === "reference_sensitive_scope_mismatch")) {
        throw new RoomMutationError(409, "This conversation holds another person's private data, which can only be copied where its own audience already reads it", { code: "reference_sensitive_scope_mismatch" });
      }
      throw new RoomMutationError(409, "This content can only be discussed where its own audience already reads it", { code: "briefing_reference_scope_mismatch" });
    }
    // One check over the whole batch: attaching three references where two
    // disclose should ask once, naming everyone who gains access.
    const gained = await disclosureGainedBy(client, identity.spaceId, room, identity.userId, resolved);
    assertDisclosureConfirmed(gained, input.confirm_disclosure);

    // Stamped explicitly and increasing. Millisecond timestamps collide inside
    // one transaction, and the tiebreak is a random UUID — which would order
    // references among themselves at random, let one land after the message
    // that carried it, and at worst push it outside the replay window of the
    // very turn it was attached for.
    const latest = await client.query<{ created_at: unknown }>(
      `SELECT max(created_at) AS created_at FROM messages
        WHERE space_id = $1 AND session_id = $2`,
      [identity.spaceId, conversationId],
    );
    // Floored at what the conversation already holds: two attaches inside the
    // same few milliseconds would otherwise pick overlapping bases and the
    // later one would sort first.
    //
    // `new Date(...)`, not `Date.parse(...)`: pg decodes `timestamptz` to a
    // JS Date, and `Date.parse` on one round-trips through `toString()` and
    // drops the milliseconds. Do not floor the value to the whole second.
    // The guard would never engage.
    const raw = latest.rows[0]?.created_at;
    const existing = raw ? new Date(raw as string | Date).getTime() : 0;
    const base = Math.max(Date.now(), existing + 1);
    const sessions = new PgSessionRepository(client);
    for (const [index, reference] of resolved.entries()) {
      const written = await sessions.addRoomReference(
        identity.spaceId,
        identity.userId,
        room.id,
        conversationId,
        {
          content: reference.content,
          provenance: reference.provenance,
          created_at: new Date(base + index).toISOString(),
        },
      );
      // `addRoomReference` returns null when the conversation is not readable
      // as this person. Answering 201 with nothing attached would be a lie.
      if (!written) throw new HttpError(404, "Conversation not found in this Room");
    }
    return resolved.length;
  }
}
