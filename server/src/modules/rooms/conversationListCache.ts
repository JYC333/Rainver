import type { Queryable } from "../routeUtils/common.js";

interface ConversationListStamp {
  keys: string[];
  epoch: string;
  revision: string;
  total: number;
  expiresAt: string | null;
  readAt: string;
}

// The public revision describes only the viewer's visible contents. Database
// generations and cache entries never leave this process. A cache miss on a
// different server simply computes that same public revision again.
const byPool = new WeakMap<Queryable, Map<string, ConversationListStamp>>();
const capacity = 1024;

export async function probeConversationList(
  db: Queryable,
  pool: Queryable,
  spaceId: string,
  roomId: string,
  viewer: string,
  status: string,
  limit: number,
) {
  const key = JSON.stringify([spaceId, roomId, viewer, status, limit]);
  const entries = byPool.get(pool) ?? new Map<string, ConversationListStamp>();
  byPool.set(pool, entries);
  const previous = entries.get(key);
  const head = async (keys: string[], expiresAt: string | null, readAt?: string) => {
    const { rows: [row] } = await db.query<{ epoch: string; usable: boolean; read_at: string }>(
      `SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(scope_key,backend_slot,revision)
                           ORDER BY scope_key,backend_slot)::text,'[]')) AS epoch,
              transaction_timestamp()::text AS read_at,
              (($3::timestamptz IS NULL OR $3 <= now()) AND ($2::timestamptz IS NULL OR now() < $2)) AS usable
         FROM public.room_conversation_list_epochs WHERE scope_key=ANY($1::varchar[])`,
      [keys, expiresAt, readAt ?? null],
    );
    return row!;
  };
  const probe = previous ? await head(previous.keys, previous.expiresAt, previous.readAt) : null;
  const current = previous && probe?.epoch === previous.epoch && probe.usable ? previous : undefined;
  if (current) {
    entries.delete(key);
    entries.set(key, current);
  }
  return {
    current,
    async remember(revision: string, total: number, expiresAt: string | null) {
      // Include hidden sessions too: a newly admitted member must discover them.
      // The keyed probe is bounded by 128 activity buckets regardless of list size.
      const { rows } = await db.query<{ scope: string }>(
        `WITH room_sessions AS MATERIALIZED (
           SELECT id FROM sessions WHERE space_id=$1 AND room_id=$2 AND status=$3
         )
         SELECT public.rainver_conversation_activity_scope($1,s.id) AS scope FROM room_sessions s
         UNION
         SELECT public.rainver_conversation_activity_scope($1,g.id) FROM agent_run_groups g
           JOIN room_sessions s ON s.id=g.session_id WHERE g.space_id=$1`,
        [spaceId, roomId, status],
      );
      const keys = ["global", `space:${spaceId}`, `room:${roomId}`, ...rows.map(r => r.scope)];
      const { epoch, read_at: readAt } = await head(keys, expiresAt);
      entries.delete(key);
      if (entries.size >= capacity) entries.delete(entries.keys().next().value!);
      entries.set(key, { keys, epoch, revision, total, expiresAt, readAt });
    },
  };
}
