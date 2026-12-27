import { sessionsModule } from "../src/modules/sessions/index.js";
import { RecentConversationPageSchema } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentAttentionConversationSchema, AgentAttentionResultPageSchema } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedAttentionRun } from "./support/agentAttentionSeeds.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { recordViews } from "../src/modules/agentAttention/readStateService.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { agentAttentionModule } from "../src/modules/agentAttention/index.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests, setAuthRuntimeForComposition } from "../src/modules/auth/identity.js";
import { authModule } from "../src/modules/auth/index.js";
import { signedInSession } from "./support/adminSession.js";

afterEach(() => __setAuthIdentityForTests(null));
const db = useTestDatabase(import.meta.url);
const user = randomUUID(), space = randomUUID(), project = randomUUID();
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project });
});

async function runIn(session: string, at: string, status = "succeeded") {
  const id = await seedAttentionRun(db.pool, { space, owner: user, status, now: at });
  await db.pool.query(`UPDATE runs SET session_id=$2, created_at=$3 WHERE id=$1`, [id, session, at]);
  return id;
}
async function directSession(title: string) {
  const id = randomUUID();
  await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,title,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())`, [id, space, user, title]);
  return id;
}
async function ask(session: string, run: string) {
  const message = randomUUID();
  const { agent_id } = (await db.pool.query(`SELECT agent_id FROM runs WHERE id=$1`, [run])).rows[0]!;
  await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
    VALUES($1,$2,$3,$4,'assistant','Which input should I use?','{"awaiting_answer":true}',1,'/',$5,now())`, [message, space, session, agent_id, run]);
  await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`, [session, message]);
  return message;
}
async function taskOwning(...runs: string[]) {
  const task = randomUUID();
  await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,created_at,updated_at)
    VALUES($1,$2,$3,'Shared task','in_progress',$4,$4,now(),now())`, [task, space, project, user]);
  for (const run of runs) {
    await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())`, [randomUUID(), space, task, run]);
  }
  return task;
}

describe("Agent attention conversation and results reads", () => {
  it("pages Recent through one scoped read and never restores a private direct session", async (ctx) => {
    if (!db.available) return ctx.skip();
    const first = await directSession("First"), second = await directSession("Second"), hidden = await directSession("Private");
    await db.pool.query("UPDATE sessions SET updated_at=now() - interval '1 day' WHERE id=$1", [first]);
    await db.pool.query(`UPDATE sessions SET metadata_json='{"private_participant":true}' WHERE id=$1`, [hidden]);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [sessionsModule]);
    try {
      const get = (query: string) => app.inject({ method: "GET", url: "/api/v1/sessions/directory/recent?" + query });
      const read = async (query: string) => RecentConversationPageSchema.parse((await get(query)).json());
      const head = await read("limit=1"), tail = await read("limit=1&offset=1");
      expect(head).toMatchObject({ total: 2, items: [{ id: second }], user_id: user, space_id: space });
      expect(tail).toMatchObject({ list_version: head.list_version, items: [{ id: first }] });
      expect((await read("session_id=" + hidden)).items).toEqual([]);
      expect((await get("limit=0")).statusCode).toBe(422);
      expect((await get("session_id=a&session_id=b")).statusCode).toBe(422);
      await db.pool.query("UPDATE sessions SET updated_at=now() WHERE id=$1", [first]);
      expect((await read("limit=1")).list_version).not.toBe(head.list_version);
    } finally { await app.close(); }
  });

  it("returns only a Task conversation's own questions and Runs, newest first on stable server pages", async (ctx) => {
    if (!db.available) return ctx.skip();
    const here = await directSession("Here"), elsewhere = await directSession("Elsewhere");
    const older = await runIn(here, minutesAgo(30));
    const other = await runIn(elsewhere, minutesAgo(20));
    const newer = await runIn(here, minutesAgo(10));
    const question = await ask(here, older);
    const otherQuestion = await ask(elsewhere, other);
    const task = await taskOwning(older, other, newer);

    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const get = (url: string) => app.inject({ method: "GET", url });
      const conversation = (query = "") => get(`/api/v1/me/agent-attention/conversation?space_id=${space}&session_id=${here}${query}`);
      const first = await conversation("&limit=1");
      expect(first.statusCode, first.body).toBe(200);
      const body = AgentAttentionConversationSchema.parse(first.json());
      // The other conversation's question and the Task's Run there are not mixed in.
      expect(body.reasons).toEqual([expect.objectContaining({ kind: "awaiting_answer", session_id: here, message_id: question })]);
      expect(JSON.stringify(body)).not.toContain(otherQuestion);
      expect(body.task_ids).toEqual([task]);
      expect(body.runs.map(run => run.run_id)).toEqual([newer]);

      // A Run arriving between pages never shifts the next page.
      const arrived = await runIn(here, new Date().toISOString(), "running");
      await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())`, [randomUUID(), space, task, arrived]);
      const second = AgentAttentionConversationSchema.parse((await conversation(`&limit=1&cursor=${body.next_cursor}`)).json());
      expect(second.runs.map(run => run.run_id)).toEqual([older]);
      expect(second.next_cursor).toBeNull();
      expect((await conversation("&limit=10")).json().runs.map((run: { run_id: string }) => run.run_id)).toEqual([arrived, newer, older]);

      // Viewing the question reads the reply; it does not answer it.
      await recordViews(db.pool, user, { space_id: space, session_id: here, message_ids: [question] });
      expect((await conversation()).json().reasons).toEqual([expect.objectContaining({ kind: "awaiting_answer", message_id: question })]);

      // A work's results page on the server too: the Task's Runs in every conversation, newest first, disjoint pages.
      const results = (cursor?: string) => get(`/api/v1/me/agent-attention/item/results?space_id=${space}&kind=task&source_id=${task}&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      const page1 = AgentAttentionResultPageSchema.parse((await results()).json());
      const page2 = AgentAttentionResultPageSchema.parse((await results(page1.next_cursor!)).json());
      expect([...page1.runs, ...page2.runs].map(run => run.run_id)).toEqual([arrived, newer, other, older]);
      expect(page2.next_cursor).toBeNull();

      // Cursors are bound to their subject and validated.
      expect((await results(body.next_cursor!)).statusCode).toBe(422);
      expect((await conversation("&cursor=bad")).statusCode).toBe(422);
      expect((await conversation("&limit=51")).statusCode).toBe(422);
      // Another Space, an unknown conversation, and one that was archived are all simply not found.
      expect((await get(`/api/v1/me/agent-attention/conversation?space_id=${randomUUID()}&session_id=${here}`)).statusCode).toBe(404);
      expect((await get(`/api/v1/me/agent-attention/conversation?space_id=${space}&session_id=${randomUUID()}`)).statusCode).toBe(404);
      await db.pool.query(`UPDATE sessions SET status='archived' WHERE id=$1`, [here]);
      expect((await conversation()).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("reads without recording a baseline, whether access is granted or refused, and keeps an existing one", async (ctx) => {
    if (!db.available) return ctx.skip();
    const here = await directSession("Here");
    const run = await runIn(here, minutesAgo(5));
    const task = await taskOwning(run);
    const baselines = async () => (await db.pool.query<{ enabled_at: string }>(`SELECT enabled_at::text FROM agent_attention_baselines WHERE user_id=$1`, [user])).rows;
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const get = (url: string) => app.inject({ method: "GET", url });
      // Granted: both reads answer from the unchanged state, as if enabled now, and write nothing.
      const granted = await get(`/api/v1/me/agent-attention/conversation?space_id=${space}&session_id=${here}`);
      expect(granted.statusCode, granted.body).toBe(200);
      expect(granted.json().runs.map((row: { run_id: string }) => row.run_id)).toEqual([run]);
      const results = await get(`/api/v1/me/agent-attention/item/results?space_id=${space}&kind=task&source_id=${task}`);
      expect(results.statusCode, results.body).toBe(200);
      expect(results.json().runs.map((row: { run_id: string }) => row.run_id)).toEqual([run]);
      // Refused: an unknown conversation and an unknown work are not found, and still nothing is written.
      expect((await get(`/api/v1/me/agent-attention/conversation?space_id=${space}&session_id=${randomUUID()}`)).statusCode).toBe(404);
      expect((await get(`/api/v1/me/agent-attention/item/results?space_id=${space}&kind=task&source_id=${randomUUID()}`)).statusCode).toBe(404);
      expect(await baselines()).toEqual([]);

      // The list enables reading as before; later pure reads use that baseline and never move it.
      expect((await get(`/api/v1/me/agent-attention?scope=all_visible`)).statusCode).toBe(200);
      const enabled = await baselines();
      expect(enabled).toHaveLength(1);
      expect((await get(`/api/v1/me/agent-attention/conversation?space_id=${space}&session_id=${here}`)).statusCode).toBe(200);
      expect((await get(`/api/v1/me/agent-attention/item/results?space_id=${space}&kind=task&source_id=${task}`)).statusCode).toBe(200);
      expect(await baselines()).toEqual(enabled);
    } finally {
      await app.close();
    }
  });

  it("checks the source Space membership and the conversation channel before reading anything", async (ctx) => {
    if (!db.available) return ctx.skip();
    const mine = await directSession("Mine");
    await runIn(mine, minutesAgo(5));
    // A person's WeChat conversation is theirs, yet no Session page lists or opens it.
    const wechat = await directSession("WeChat");
    await db.pool.query(`UPDATE sessions SET metadata_json='{"wechat_personal":true}'::jsonb WHERE id=$1`, [wechat]);
    await runIn(wechat, minutesAgo(5));
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const conversation = (session: string, query = "") => app.inject({ method: "GET", url: `/api/v1/me/agent-attention/conversation?space_id=${space}&session_id=${session}${query}` });
      expect((await conversation(mine)).statusCode).toBe(200);
      expect((await conversation(wechat)).statusCode).toBe(404);
      // The gate answers before the cursor is even looked at: a refused conversation is 404, never 422.
      expect((await conversation(mine, "&cursor=bad")).statusCode).toBe(422);
      expect((await conversation(wechat, "&cursor=bad")).statusCode).toBe(404);

      // Leaving the Space withdraws one's own direct conversation too, and refusal looks like absence.
      await db.pool.query(`UPDATE space_memberships SET status='revoked' WHERE space_id=$1 AND user_id=$2`, [space, user]);
      const revoked = await conversation(mine, "&cursor=bad");
      expect(revoked.statusCode).toBe(404);
      expect(revoked.json()).toEqual((await conversation(randomUUID())).json());
      // Membership restored: the same read is allowed again.
      await db.pool.query(`UPDATE space_memberships SET status='active' WHERE space_id=$1 AND user_id=$2`, [space, user]);
      expect((await conversation(mine)).statusCode).toBe(200);
      expect((await db.pool.query(`SELECT 1 FROM agent_attention_baselines WHERE user_id=$1`, [user])).rows).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("signed in for real, a revoked source Space reads as absent — 404, never the browsed-Space 403", async (ctx) => {
    if (!db.available) return ctx.skip();
    const mine = await directSession("Mine");
    const run = await runIn(mine, minutesAgo(5));
    // No identity or repository override: `authModule` binds the production
    // Better Auth runtime, which alone judges the signed cookie (no raw-token fallback).
    const session = await signedInSession(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), user);
    const app = buildModuleServer(session.config, [authModule, agentAttentionModule]);
    try {
      const conversation = (id: string, headers: Record<string, string> = { cookie: session.cookie }) =>
        app.inject({ method: "GET", url: `/api/v1/me/agent-attention/conversation?space_id=${space}&session_id=${id}`, headers });
      expect((await conversation(mine, {})).statusCode).toBe(401);
      // The same raw token under a forged signature is no session: only Better Auth's check refuses it.
      const [name, value] = session.cookie.split("=") as [string, string];
      const forged = `${name}=${encodeURIComponent(`${decodeURIComponent(value).split(".")[0]}.${Buffer.alloc(32).toString("base64")}`)}`;
      expect((await conversation(mine, { cookie: forged })).statusCode).toBe(401);
      const granted = await conversation(mine);
      expect(granted.statusCode, granted.body).toBe(200);
      expect(AgentAttentionConversationSchema.parse(granted.json()).runs.map(row => row.run_id)).toEqual([run]);

      await db.pool.query(`UPDATE space_memberships SET status='revoked' WHERE space_id=$1 AND user_id=$2`, [space, user]);
      const absent = await conversation(randomUUID());
      expect(absent.statusCode).toBe(404);
      for (const headers of [{ cookie: session.cookie }, { cookie: session.cookie, "x-rainver-space-id": space }] as Record<string, string>[]) {
        // Whether or not the revoked Space is also the browsed one, the answer is the unknown conversation's.
        const revoked = await conversation(mine, headers);
        expect(revoked.statusCode, revoked.body).toBe(404);
        expect(revoked.json()).toEqual(absent.json());
      }
      await db.pool.query(`UPDATE space_memberships SET status='active' WHERE space_id=$1 AND user_id=$2`, [space, user]);
      expect((await conversation(mine)).statusCode).toBe(200);
    } finally {
      await app.close();
      setAuthRuntimeForComposition(null);
    }
  });

  it("refuses another person's direct conversation even when its Run is visible", async (ctx) => {
    if (!db.available) return ctx.skip();
    const theirs = await directSession("Theirs");
    await runIn(theirs, minutesAgo(5));
    const other = randomUUID();
    await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at)
      VALUES($1,'Other','active',$2,'system',now(),now())`, [other, `${other}@test.invalid`]);
    await db.pool.query(`UPDATE sessions SET user_id=$2 WHERE id=$1`, [theirs, other]);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const response = await app.inject({ method: "GET", url: `/api/v1/me/agent-attention/conversation?space_id=${space}&session_id=${theirs}` });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
