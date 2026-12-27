// Measurement harness for ⑥ Agent attention (not part of the canonical suite).
// Copy to server/test/zzAgentAttention.tmp.test.ts and run from server/ (delete the copy afterwards):
//   ATTENTION_SIZES=50,500 REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/zzAgentAttention.tmp.test.ts
//   ATTENTION_BROWSER=1 …the same: what a person waits for, in the built apps/web/dist of this checkout (Chromium) in front of this server.
// Real PostgreSQL (shared test container, own cloned database). One person's conversations in three Spaces.
// It uses only the HTTP routes and entry points a browser causes, so the same file measures an older checkout too.
// Times are printed and written to ATTENTION_OUT, never asserted.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import type { AgentAttentionPage } from "@rainver/protocol";
import { loadConfig } from "../src/config.js";
import { closeDbPool } from "../src/db/pool.js";
import { acquireAttentionSnapshotCache, agentAttentionModule, attentionBaseline, readAttentionSnapshot } from "../src/modules/agentAttention/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { dbPool } from "../src/modules/routeUtils/common.js";
import { attentionFrame } from "../src/modules/streaming/agentAttentionStream.js";
import { streamingModule } from "../src/modules/streaming/index.js";
import { seedAttentionRun } from "./support/agentAttentionSeeds.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { requireCurrentWebDist, webRoot } from "./support/webDist.js";

const db = useTestDatabase(import.meta.url, { max: 6 });
const SIZES = (process.env.ATTENTION_SIZES ?? "50,500,1500").split(",").map(Number);
const OUT = process.env.ATTENTION_OUT ?? "/tmp/agent-attention.json";
const BROWSER = process.env.ATTENTION_BROWSER === "1", SAMPLES = Number(process.env.SAMPLES ?? 5);
const user = randomUUID();
const spaces = [0, 1, 2].map(() => ({ space: randomUUID(), project: randomUUID(), template: "" }));
afterEach(() => __setAuthIdentityForTests(null));

/** Conversations `from`..`to`, each with three finished exchanges; one in 40 is still at work. */
async function seed(from: number, to: number) {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    for (const [index, { space, project, template }] of spaces.entries()) {
      await client.query(`CREATE TEMP TABLE added ON COMMIT DROP AS SELECT n, $1::varchar AS space_id, gen_random_uuid()::text AS session_id, n % 5 = 0 AS direct,
          now() - (n % 1300) * interval '1 minute' AS at
        FROM generate_series($2::int,$3::int) n WHERE (CASE WHEN n % 10 < 6 THEN 0 WHEN n % 10 < 9 THEN 1 ELSE 2 END)=$4::int`, [space, from + 1, to, index]);
      await client.query(`INSERT INTO sessions(id,space_id,user_id,project_id,room_id,title,status,created_at,updated_at)
        SELECT session_id,space_id,CASE WHEN direct THEN $1::varchar END,CASE WHEN NOT direct THEN $2::varchar END,
          CASE WHEN NOT direct THEN (SELECT id FROM rooms WHERE project_id=$2::varchar AND is_mainline) END,'Conversation '||n,'active',at - interval '3 hours',at FROM added`, [user, project]);
      await client.query(`CREATE TEMP TABLE turns ON COMMIT DROP AS SELECT gen_random_uuid()::text AS id, gen_random_uuid()::text AS message, space_id, session_id, n, turn,
          at - (3-turn) * interval '1 hour' AS at, CASE WHEN turn=3 AND n % 40=0 THEN 'running' WHEN turn=3 AND n % 40=1 THEN 'queued' ELSE 'succeeded' END AS status
        FROM added CROSS JOIN generate_series(1,3) turn`);
      await client.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,
          runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,visibility,created_at,updated_at,execution_kind,ended_at,session_id,prompt)
        SELECT t.id,r.space_id,r.agent_id,r.agent_version_id,r.run_type,r.trigger_origin,t.status,r.mode,r.runtime_profile_id,r.runtime_profile_selection_source,r.runtime_key,
          r.runtime_profile_snapshot_json,r.owner_user_id,r.instructed_by_user_id,r.visibility,t.at,t.at,r.execution_kind,CASE WHEN t.status='succeeded' THEN t.at END,t.session_id,repeat('Compare the two drafts. ',20)
        FROM turns t JOIN runs r ON r.id=$1`, [template]);
      await client.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
        SELECT gen_random_uuid()::text,space_id,id,1,status,CASE WHEN status='succeeded' THEN at END,at,at FROM turns`);
      await client.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
        SELECT t.message,t.space_id,t.session_id,r.agent_id,'assistant',repeat('A reply about the draft. ',40),'{}',t.turn,'/',t.id,t.at FROM turns t JOIN runs r ON r.id=t.id WHERE t.status='succeeded'`);
      await client.query(`UPDATE sessions s SET head_message_id=t.message FROM turns t WHERE t.session_id=s.id AND t.turn=(CASE WHEN t.n % 40 IN (0,1) THEN 2 ELSE 3 END)`);
      await client.query("DROP TABLE added; DROP TABLE turns");
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  for (const table of ["sessions", "runs", "run_attempts", "messages"]) await db.pool.query(`ANALYZE ${table}`);
}

/** The person's three Spaces, each with a Project they belong to, before any conversation. */
async function settle() {
  for (const each of spaces) await seedSpaceOwnerProject(db.pool, { space: each.space, project: each.project, owner: each === spaces[0] ? user : randomUUID() });
  for (const each of spaces) {
    if (each !== spaces[0]) await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'member','active',now(),now())`, [randomUUID(), each.space, user]);
    await db.pool.query(`INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at)
      SELECT gen_random_uuid()::text,space_id,id,$2::varchar,'member','active',now(),now() FROM rooms WHERE project_id=$1 AND is_mainline
        AND NOT EXISTS(SELECT 1 FROM room_user_members m WHERE m.room_id=rooms.id AND m.user_id=$2::varchar)`, [each.project, user]);
    each.template = await seedAttentionRun(db.pool, { space: each.space, owner: user });
    await db.pool.query("UPDATE runs SET instructed_by_user_id=$2 WHERE id=$1", [each.template, user]);
  }
  // A reply up to a day older than the reading baseline starts unread: here every one, the most a page can have to name.
  await db.pool.query("INSERT INTO agent_attention_baselines(user_id,enabled_at) VALUES($1,now()-interval '9 hours')", [user]);
  __setAuthIdentityForTests({ spaceId: spaces[0]!.space, userId: user });
}
const forget = () => db.pool.query("DELETE FROM agent_attention_work_summaries");
/** A Run at work, moved on without any reading or number changing. */
async function workingRun() {
  const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM runs WHERE status='running' ORDER BY created_at DESC LIMIT 1`);
  return (status: string) => db.pool.query("UPDATE runs SET status=$2 WHERE id=$1", [rows[0]!.id, status]);
}
function report(results: Record<string, unknown>[]) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(results, null, 2)}\n`);
}
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => Math.round(value * 10) / 10;

it.skipIf(BROWSER)("times the first frame, an unchanged and a changed one, 50 rows and the directory", async () => {
  await settle();
  const baseline = await attentionBaseline(db.pool, user);
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const app = buildModuleServer(config, [agentAttentionModule]);
  // The server's own pool: the stream and the HTTP reads share one projection per pool.
  const pool = dbPool(config);
  const results: Record<string, unknown>[] = [];
  let seeded = 0;
  const time = async <T,>(work: () => Promise<T>): Promise<[number, T]> => { const started = performance.now(), value = await work(); return [performance.now() - started, value]; };
  const get = async (url: string, headers: Record<string, string> = {}) => {
    const answer = await app.inject({ method: "GET", url, headers });
    return { status: answer.statusCode, bytes: Buffer.byteLength(answer.body), body: answer.statusCode === 200 ? answer.json() : null };
  };
  const frames = "/api/v1/me/agent-attention/snapshot?reading_receipts=1&activity=1&unread_prompt=1&conversations=1";
  try {
    for (const size of SIZES) {
      await seed(seeded, size);
      seeded = size;
      await readAttentionSnapshot(pool, user, baseline, {});
      const cold: number[] = [], stored: number[] = [];
      for (let round = 0; round < 3; round++) {
        await forget();
        cold.push((await time(() => readAttentionSnapshot(pool, user, baseline, {})))[0]);
        stored.push((await time(() => readAttentionSnapshot(pool, user, baseline, {})))[0]);
      }
      // One connected tab, as the Shell keeps one.
      const reader = acquireAttentionSnapshotCache(pool, user);
      const read = () => readAttentionSnapshot(pool, user, baseline, reader.cache);
      let previous = await read();
      const hot: number[] = [], progress: number[] = [], reply: number[] = [], frame: number[] = [];
      for (let round = 0; round < 10; round++) {
        const [took, next] = await time(read);
        hot.push(took);
        const started = performance.now();
        expect(attentionFrame(next, 2, previous).type).toBe("attention.heartbeat");
        frame.push(performance.now() - started);
        previous = next;
      }
      const move = await workingRun();
      for (let round = 0; round < 6; round++) {
        await move(round % 2 ? "running" : "waiting_for_dependency");
        progress.push((await time(read))[0]);
      }
      const { rows: replied } = await db.pool.query<{ id: string }>(`SELECT m.id FROM messages m JOIN runs r ON r.id=m.run_id WHERE m.role='assistant' ORDER BY m.created_at DESC LIMIT 6`);
      for (const message of replied) {
        await db.pool.query("UPDATE messages SET content=content || ' One more line.' WHERE id=$1", [message.id]);
        reply.push((await time(read))[0]);
      }
      const rows: number[] = [], visible: number[] = [], statuses: number[] = [], directory: number[] = [];
      let first!: AgentAttentionPage, requests = 0, directoryBytes = 0, works = 0, rowBytes = 0;
      for (let round = 0; round < 5; round++) {
        const [took, answer] = await time(() => get("/api/v1/me/agent-attention?limit=50"));
        rows.push(took); first = answer.body; rowBytes = answer.bytes;
        visible.push((await time(() => get("/api/v1/me/agent-attention?scope=all_visible&limit=50")))[0]);
        const named = first.items.filter(item => item.identity.kind === "session").map(item => `conversation=${item.space_id}:${item.identity.source_id}`);
        statuses.push((await time(() => get(`/api/v1/me/agent-attention/conversation-status?${named.join("&")}`)))[0]);
        // As the conversation directory reads it: outlines where the server has them (it ignores the header elsewhere), page after page.
        directory.push((await time(async () => {
          requests = directoryBytes = works = 0;
          let cursor: string | null = "";
          while (cursor !== null) {
            const page = await get(`/api/v1/me/agent-attention?scope=all_visible&view=current&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { "x-rainver-work-outline": "1" });
            requests++; directoryBytes += page.bytes; works += page.body.items.length;
            cursor = page.body.next_cursor;
          }
        }))[0]);
      }
      const frameBytes = (await get(frames)).bytes;
      // Everybody left for a moment and one Run moved meanwhile: the reload of a tab, a phone unlocked.
      const back: number[] = [], backOverHttp: number[] = [];
      reader.release();
      for (let round = 0; round < 4; round++) {
        await move(round % 2 ? "running" : "waiting_for_dependency");
        backOverHttp.push((await time(() => get(frames)))[0]);
        await move(round % 2 ? "queued" : "cancelling");
        const again = acquireAttentionSnapshotCache(pool, user);
        back.push((await time(() => readAttentionSnapshot(pool, user, baseline, again.cache)))[0]);
        again.release();
      }
      const result = {
        conversations: size, runs: size * 3, listed_works: works, unread: previous.unread_count,
        first_frame_cold_ms: ms(median(cold)), first_frame_stored_summary_ms: ms(median(stored)),
        reopened_after_one_change_ms: ms(median(back)), reopened_over_http_ms: ms(median(backOverHttp)),
        unchanged_ms: ms(median(hot)), heartbeat_compare_ms: ms(median(frame)),
        one_run_moved_ms: ms(median(progress)), one_reply_changed_ms: ms(median(reply)),
        for_me_50_rows_ms: ms(median(rows)), all_visible_50_rows_ms: ms(median(visible)), statuses_50_ms: ms(median(statuses)),
        directory_ms: ms(median(directory)), directory_requests: requests, directory_kb: ms(directoryBytes / 1024),
        for_me_50_rows_kb: ms(rowBytes / 1024), frame_kb: ms(frameBytes / 1024),
      };
      results.push(result);
      console.info("Agent attention", JSON.stringify(result));
    }
    report(results);
  } finally { await app.close(); }
});

/** How long each Space takes to answer Recent, and any answer at least takes to arrive. */
const RECENT_MS = [100, 300, 2000], LATENCY_MS = 40;
const NAMES = ["Atlas", "Lab", "Studio"];
/** In the page: what is on screen, looked at before every paint. */
const PROBE = `
  const visible = selector => [...document.querySelectorAll(selector)].filter(node => node.checkVisibility());
  const button = name => visible('button').find(node => (node.getAttribute('aria-label') ?? node.textContent).startsWith(name));
  const rows = () => visible('[data-work-row]').length > 0;
  const numbers = () => visible('[data-tree-nav][aria-expanded]').map(node => node.querySelector('.sr-only')?.textContent ?? '').join(' | ');
  const spacesInRecent = () => ${JSON.stringify(NAMES)}.filter(name => visible('[data-tree-row]').some(node => node.textContent.includes(name + ' conversation'))).length;
  /** When each look first held, in milliseconds since the page began to load or since the click. */
  const seen = (looks, clicked) => new Promise((resolve, reject) => {
    const at = looks.map(() => null), began = performance.now(), from = clicked ? began : 0;
    // A tab answers to the press itself.
    clicked?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    clicked?.click();
    const look = () => {
      looks.forEach((holds, index) => { if (at[index] === null && holds()) at[index] = performance.now() - from; });
      if (!at.includes(null)) resolve(at);
      else if (performance.now() - began > 30000) reject(new Error('Not seen in 30 s: ' + JSON.stringify(at) + ' in ' + document.body.innerText.slice(0, 600)));
      else requestAnimationFrame(look);
    };
    look();
  });
  /** The numbers once they have stood still for two seconds. */
  const settled = async () => {
    for (let last = '', since = performance.now(); ; await new Promise(requestAnimationFrame)) {
      if (numbers() !== last) { last = numbers(); since = performance.now(); }
      if (last && performance.now() - since > 2000) return last;
    }
  };`;

it.runIf(BROWSER)("times the first rows, the directory's numbers and Recent in the built app", async () => {
  await requireCurrentWebDist();
  await settle();
  const { preview } = await import(pathToFileURL(join(webRoot, "node_modules/vite/dist/node/index.js")).href);
  const { chromium } = await import(pathToFileURL(join(webRoot, "node_modules/playwright-core/index.mjs")).href);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  const paged = (items: unknown[]) => ({ items, total: items.length, limit: 50, offset: 0 });
  // Only the Shell and Recent are synthetic: every page, frame, status and outline is this server's own answer.
  const shell: Record<string, unknown> = {
    "/me": { id: user, display_name: "Avery", email: "avery@example.test", default_space_id: spaces[0]!.space },
    "/me/spaces": spaces.map(({ space }, index) => ({ id: space, name: NAMES[index], type: "team", role: "owner" })),
    "/auth/browser-accounts": { accounts: [], limit: 4 }, "/plugins/effective": { plugins: {} }, "/projects": paged([]), "/sessions": paged([]), "/proposals": paged([]),
  };
  const recent = (index: number) => ({ space_id: spaces[index]!.space, user_id: user, list_version: "v", total: 20, items: Array.from({ length: 20 }, (_, row) => ({ id: `${index}-${row}`,
    title: `${NAMES[index]} conversation ${row}`, room_id: null, project_id: null, project_name: null, agent_id: null, activity: new Date(Date.now() - (row * 3 + index) * 60_000).toISOString() })) });
  let servers = 0;
  /** A server with connections of its own, so that it holds nothing of an earlier sample, and a browser that has not been there. */
  const serve = async () => {
    const url = `${db.connectionUri}${db.connectionUri.includes("?") ? "&" : "?"}fallback_application_name=attention-${servers++}`;
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: url }), [agentAttentionModule, streamingModule]);
    const target = await app.listen({ host: "127.0.0.1", port: 0 });
    const web = await preview({ root: webRoot, configFile: false, preview: { host: "127.0.0.1", port: 0, proxy: { "/api": { target, changeOrigin: true } } } });
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, serviceWorkers: "block", locale: "en" });
    await context.route(/\/api\/v1\/(?!me\/agent-attention)/, async (route: any) => {
      const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
      if (path in shell) return route.fulfill({ json: shell[path] });
      if (path !== "/sessions/directory/recent") return route.fulfill({ status: 404, json: { detail: "Outside this fixture" } });
      const index = spaces.findIndex(({ space }) => space === route.request().headers()["x-rainver-space-id"]);
      await new Promise(resolve => setTimeout(resolve, RECENT_MS[index]));
      return route.fulfill({ json: recent(index) }).catch(() => undefined);
    });
    return {
      open: async () => {
        const page = await context.newPage(), session = await context.newCDPSession(page);
        await session.send("Network.enable");
        await session.send("Network.emulateNetworkConditions", { offline: false, latency: LATENCY_MS, downloadThroughput: -1, uploadThroughput: -1 });
        await page.goto(`http://127.0.0.1:${web.httpServer.address().port}/agent-work`, { waitUntil: "commit" });
        return { page, probe: (what: string): Promise<any> => page.evaluate(`(async () => { ${PROBE}\nreturn ${what} })()`) };
      },
      close: async () => { await context.close(); await new Promise(resolve => web.httpServer.close(resolve)); await app.close(); await closeDbPool(url); },
    };
  };
  const results: Record<string, unknown>[] = [];
  let seeded = 0;
  try {
    for (const size of SIZES) {
      await seed(seeded, size);
      seeded = size;
      const move = await workingRun();
      const samples = { first_rows_cold: [] as number[], first_rows_again: [] as number[], directory_first_number: [] as number[], directory_all_numbers: [] as number[],
        recent_first_rows: [] as number[], recent_every_space: [] as number[] };
      let numbers = "";
      // A round before the samples warms the database up and finds what the numbers come to.
      for (let round = 0; round <= SAMPLES; round++) {
        await forget();
        const server = await serve();
        try {
          const one = await server.open(), [cold] = await one.probe("seen([rows])");
          await one.page.close();
          // Nobody is connected, one Run moves, and the person opens it again.
          await new Promise(resolve => setTimeout(resolve, 300));
          await move(round % 2 ? "running" : "waiting_for_dependency");
          const two = await server.open(), [again] = await two.probe("seen([rows])");
          const all = "button('All conversations')", counted = "() => /[1-9]/.test(numbers())";
          if (!round) {
            await two.probe(`seen([${counted}], ${all})`);
            numbers = await two.probe("settled()");
          } else {
            const [some, every] = await two.probe(`seen([${counted}, () => numbers() === ${JSON.stringify(numbers)}], ${all})`);
            samples.first_rows_cold.push(cold); samples.first_rows_again.push(again); samples.directory_first_number.push(some); samples.directory_all_numbers.push(every);
            // Recent is one page of each Space, however much there is.
            if (size === SIZES[0]) {
              const [first, last] = await two.probe(`seen([() => spacesInRecent() > 0, () => spacesInRecent() === ${NAMES.length}], button('Recent conversations'))`);
              samples.recent_first_rows.push(first); samples.recent_every_space.push(last);
            }
          }
          await two.page.close();
        } finally { await server.close(); }
      }
      const taken = Object.entries(samples).filter(([, values]) => values.length);
      const result = { conversations: size, numbers, ...Object.fromEntries(taken.map(([name, values]) => [`${name}_ms`, ms(median(values))])), samples: Object.fromEntries(taken.map(([name, values]) => [name, values.map(ms)])) };
      results.push(result);
      console.info("Agent attention in the browser", JSON.stringify(result));
    }
    report(results);
  } finally { await browser.close(); }
}, 600_000);
