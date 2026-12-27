import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import type { AgentAttentionNotice, AgentAttentionReadState, AgentWorkItem, ConversationStatus } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { firstWorkPage } from "./readModel.js";
import type { AttentionSnapshot } from "./snapshot.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const maxBytes = 8 * 1024 * 1024;
const revision = (key: string) => createHash("sha256").update("attention-work-v8\n").update(key).digest("hex");

/** A conversation's unread version: where its work lists it, or itself when that is past the work's stored page. */
type StoredState = [work: number, read: number] | AgentAttentionReadState;
interface WorkSummary {
  works: AgentWorkItem[];
  conversations: (Omit<ConversationStatus, "unread_states"> & { unread_states?: StoredState[] })[];
  running: (readonly [string, boolean])[];
  version: string;
  unread_count: number;
  signals: [string, AgentAttentionNotice["kind"], string, boolean][];
}

/** Only consulted inside the reader's pinned visibility snapshot. Neither a
 * matching account nor a recent timestamp alone establishes read authority. */
export async function loadWorkSummary(db: Queryable, userId: string, key: string, readAt: bigint) {
  const row = (await db.query<{ summary: Buffer; valid_until: string }>(
    `SELECT summary,valid_until::text FROM agent_attention_work_summaries
      WHERE user_id=$1 AND revision=$2 AND read_at_us<=$3 AND valid_until>transaction_timestamp()`,
    [userId, revision(key), readAt.toString()])).rows[0];
  if (!row) return;
  try {
    const json = await decompress(row.summary, { maxOutputLength: maxBytes }), data: WorkSummary = JSON.parse(json.toString());
    const signals: AttentionSnapshot["signals"] = new Map();
    for (const [key, kind, work_key, mine] of data.signals) signals.set(key, { notice: { key, kind, work_key }, mine });
    const conversations = data.conversations.map(({ unread_states, ...status }): ConversationStatus => unread_states
      ? { ...status, unread_states: unread_states.map(state => Array.isArray(state) ? data.works[state[0]]!.read_states[state[1]]! : state) } : status);
    return { works: data.works, conversations, running: data.running, validUntil: Date.parse(row.valid_until),
      signals, version: data.version, unread_count: data.unread_count, bytes: json.length };
  } catch {
    // A damaged compressed entry is disposable. Rebuild from authorized sources.
    return;
  }
}

/** One bounded display page per currently eligible work (including all_visible).
 * Never persist the unbounded Run facts, message bodies or history projection.
 * Write only after the source reader has released its transaction and connection. */
export async function saveWorkSummary(pool: Queryable, userId: string, input: {
  key: string; readAt: bigint; validUntil: number; works: AgentWorkItem[]; conversations: ConversationStatus[];
  running: WorkSummary["running"]; snapshot: AttentionSnapshot;
}) {
  const { version, unread_count, signals } = input.snapshot;
  // Skip oversized viewers rather than truncating a page or its notice set.
  if (input.works.length > 2000 || signals.size > 30000) return;
  const works = input.works.map(firstWorkPage);
  const places = new Map(works.flatMap((work, index) => work.read_states.map((state, read) => [state, [index, read] as [number, number]] as const)));
  const data: WorkSummary = {
    works, conversations: input.conversations.map(status => status.unread_states
      ? { ...status, unread_states: status.unread_states.map(state => places.get(state) ?? state) } : status), running: input.running, version, unread_count,
    signals: Array.from(signals, ([key, { notice, mine }]) => [key, notice.kind, notice.work_key, mine]),
  };
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > maxBytes) return;
  const bytes = await compress(json, { level: 1 });
  const until = Math.min(input.validUntil, Number(input.readAt / 1000n) + 86_400_000);
  await pool.query(`INSERT INTO agent_attention_work_summaries AS stored
    (user_id,revision,read_at_us,valid_until,summary) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (user_id) DO UPDATE SET revision=excluded.revision,read_at_us=excluded.read_at_us,
      valid_until=excluded.valid_until,summary=excluded.summary
    WHERE stored.read_at_us<=excluded.read_at_us`,
  [userId, revision(input.key), input.readAt.toString(), new Date(until).toISOString(), bytes]);
}
