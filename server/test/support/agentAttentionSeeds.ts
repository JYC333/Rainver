import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { seedConversationMessages, seedRun } from "./domainSeeds.js";

/** A real Agent Run/Attempt, using the canonical Agent/Profile fixture. */
export async function seedAttentionRun(pool: Pool, input: {
  space: string;
  owner: string;
  status?: string;
  now?: string;
}): Promise<string> {
  const id = randomUUID();
  const status = input.status ?? "succeeded";
  const now = input.now ?? new Date().toISOString();
  await seedRun(pool, {
    id,
    space: input.space,
    owner: input.owner,
    agent: randomUUID(),
    version: randomUUID(),
    now
  });
  await pool.query(`UPDATE runs SET status=$2::text,
    ended_at=CASE WHEN $2='succeeded' THEN $3::timestamptz END WHERE id=$1`, [id, status, now]);
  await pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
    VALUES($1,$2,$3,1,$4::text,CASE WHEN $4='succeeded' THEN $5::timestamptz END,$5,$5)`, [randomUUID(), input.space, id, status, now]);
  return id;
}

/**
 * These Runs as turns `user` asked for that failed without a reply: their
 * conversation shows each of them under the message that asked for it. A result
 * in a conversation that nobody asked for there, and no message answers, is
 * background work, which its transcript never shows.
 */
export async function seedFailedTurns(pool: Pool, input: {
  space: string;
  session: string;
  user: string;
  runs: readonly string[];
}): Promise<string> {
  const message = randomUUID();
  await pool.query(`UPDATE runs SET session_id=$2,status='failed',ended_at=COALESCE(ended_at,created_at),
      model_override_json=COALESCE(model_override_json,'{}')||jsonb_build_object('chat_turn',COALESCE(model_override_json->'chat_turn','{}')
        ||jsonb_build_object('schema_version','chat_turn.v1','user_message_id',$3::text))
    WHERE id=ANY($1::varchar[])`, [input.runs, input.session, message]);
  await pool.query(`UPDATE run_attempts SET status='failed',ended_at=COALESCE(ended_at,created_at) WHERE run_id=ANY($1::varchar[])`, [input.runs]);
  // Asked before any of them ended: a person's own message reads all that came before it.
  const { rows: [first] } = await pool.query<{ asked_at: string }>(`SELECT (min(ended_at)-interval '1 minute')::text AS asked_at
    FROM runs WHERE id=ANY($1::varchar[])`, [input.runs]);
  await seedConversationMessages(pool, { space: input.space, session: input.session, messages: [
    { id: message, role: "user", userId: input.user, content: "Please do this.", metadata: { run_ids: input.runs }, createdAt: first!.asked_at },
  ] });
  return message;
}

/** A reply of each of these ended Runs in its conversation, in the order they ended. */
export async function seedReplies(pool: Pool, runs: readonly string[]): Promise<void> {
  await pool.query(`WITH reply AS MATERIALIZED (
      SELECT gen_random_uuid()::text AS id,r.id AS run_id,r.space_id,r.session_id,r.agent_id,r.ended_at,head.id AS head_id,
        COALESCE(head.path_depth,-1)+row_number() OVER (PARTITION BY r.session_id ORDER BY r.ended_at,r.id) AS path_depth
      FROM runs r JOIN sessions s ON s.id=r.session_id LEFT JOIN messages head ON head.id=s.head_message_id
      WHERE r.id=ANY($1::varchar[])
    ), added AS (
      INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,parent_message_id,path_depth,branch_path,run_id,created_at)
      SELECT id,space_id,session_id,agent_id,'assistant','Reply','{}',
        COALESCE(lag(id) OVER (PARTITION BY session_id ORDER BY path_depth),head_id),path_depth,'/',run_id,ended_at FROM reply
    )
    UPDATE sessions s SET head_message_id=last.id
    FROM (SELECT DISTINCT ON (session_id) session_id,id FROM reply ORDER BY session_id,path_depth DESC) last
    WHERE s.id=last.session_id`, [runs]);
}
