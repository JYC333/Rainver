import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  adoptLaunchContext, clearRetainedContext, historyRecordWithheld, PERSONAL_CONTEXT_MARKED_SQL, personalContextHoldsOtherSpaces, personalHistoryWithheld,
  personalResumeStale, recordHistoryRelease, recordModelContextSources,
} from "../src/modules/agents/personalModelSources.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { releasableModelOutputRuns } from "../src/modules/agents/modelOutputRelease.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { emptySourceDependencies, serializeSourceDependencies } from "../src/modules/agents/personalSourceRelease.js";
import { outputRef } from "../src/modules/hosts/runOutputDelivery.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedRun } from "./support/domainSeeds.js";
import { PERSONAL_ACCOUNT_READ_ACTION } from "@rainver/protocol";
import { resetTables } from "./support/resetTables.js";

// The personal Assistant's history rules on the Session record (real
// PostgreSQL): which replies may be given back to its model, and what giving
// one back records. The end-to-end turns are in roomsDb.suite.ts.
const db = useTestDatabase(import.meta.filename, { max: 2 });
const PERSONAL = "personal-space";
const TEAM = "team-space";
const SESSION = "personal-session";

const meta = async () => (await db.pool.query<{ m: Record<string, any> }>("SELECT metadata_json AS m FROM sessions WHERE id=$1", [SESSION])).rows[0]!.m;
const setMeta = (value: Record<string, unknown>) => db.pool.query("UPDATE sessions SET metadata_json=$2::jsonb WHERE id=$1", [SESSION, JSON.stringify(value)]);
const personalRun = (id: string) => ({ id, space_id: PERSONAL, session_id: SESSION, model_override_json: { wechat_personal_reply: true } });
/** The launch nonce a Run's (first) launch is bound with in these cases. */
const launchOf = (runId: string, attempt = 1) => `launch-${attempt}-${runId}`;
/** A record of `runId` written by its launch `launchId` (null: a record that names none). */
const written = (runId: string, launchId: string | null = launchOf(runId)) => ({ runId, launchId });
/** Recorded under the current attribution version: every launch that continued a retained context has its entry. */
const CURRENT = { personal_model_context_version: 3 };
/**
 * The current Notes search isolation: the JSON number the build before judges isolated, with the earlier-build receipts
 * it processed beside it, by Run (`run_events.event_index`).
 */
const isolated = (through: Record<string, number>) => ({
  personal_model_context_notes_search_isolated: 2, personal_model_context_notes_search_processed: through,
});
/** The Session's isolation mark and range exactly (`toMatchObject` would take a range for any range it is part of). */
const mark = async () => {
  const m = await meta();
  return { personal_model_context_notes_search_isolated: m.personal_model_context_notes_search_isolated,
    personal_model_context_notes_search_processed: m.personal_model_context_notes_search_processed };
};
/** Each Run's Personal Space record of Source dependencies, as a release writes it (here: no Source content). */
const NO_SOURCES = (...runs: string[]) => ({
  personal_model_context_run_source_dependencies: Object.fromEntries(runs.map(run => [run, { [PERSONAL]: serializeSourceDependencies(emptySourceDependencies()) }])),
});

/** A real Run of the Personal Space with a Relations source link read receipt from before the current projection. */
async function legacySourceLinkRun(id: string = randomUUID(), receipt = true) {
  await seedRun(db.pool, { id, space: PERSONAL, owner: "owner", agent: randomUUID(), version: randomUUID() });
  if (!receipt) return id;
  await db.pool.query(
    `INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
     VALUES ($1,$2,$3,1,'action_completed','succeeded',$4::jsonb,now())`, [randomUUID(), PERSONAL, id, JSON.stringify({
      action_id: PERSONAL_ACCOUNT_READ_ACTION, instructed_by_user_id: "owner",
      account_read: { read: "relations.source_links", space_id: PERSONAL }, model_delivery: { delivered: true, count: 1 },
    })]);
  return id;
}

describe("personal Assistant history sources (real PostgreSQL)", () => {
  beforeEach(async () => {
    if (!db.available) return;
    await resetTables(db.pool, ["spaces", "users"], { cascade: true });
    await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
      VALUES ('owner','Owner','active',now(),now(),'owner@test.invalid','system')`);
    await db.pool.query(`INSERT INTO spaces (id,name,type,created_by_user_id,created_at,updated_at)
      VALUES ($1,'Personal','personal','owner',now(),now()),($2,'Team','team','owner',now(),now())`, [PERSONAL, TEAM]);
    for (const space of [PERSONAL, TEAM]) {
      await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
        VALUES ($1,$2,'owner','owner','active',now(),now())`, [randomUUID(), space]);
      await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });
    }
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,agent_id,title,status,metadata_json,created_at,updated_at)
      VALUES ($1,$2,'owner',NULL,'Assistant','active','{"wechat_personal":true}'::jsonb,now(),now())`, [SESSION, PERSONAL]);
  });

  it("rechecks whether a personal Run can be released as a derivative", async (ctx) => {
    if (!db.available) return ctx.skip();
    const id = randomUUID();
    await seedRun(db.pool, { id, space: PERSONAL, owner: "owner", agent: randomUUID(), version: randomUUID() });
    await db.pool.query(
      "UPDATE runs SET session_id=$2, model_override_json=$3::jsonb WHERE id=$1",
      [id, SESSION, JSON.stringify({ wechat_personal_reply: true })],
    );
    const releasable = () => releasableModelOutputRuns(db.pool, PERSONAL, [id, id]);
    expect(await releasable()).toEqual(new Set([id]));
    expect(await releasableModelOutputRuns(db.pool, TEAM, [id])).toEqual(new Set());

    await db.pool.query("UPDATE runs SET has_context_taint=true WHERE id=$1", [id]);
    expect(await releasable()).toEqual(new Set());
    await db.pool.query("UPDATE runs SET has_context_taint=false WHERE id=$1", [id]);

    await setMeta({ wechat_personal: true, personal_model_context_runs: { [id]: [TEAM] } });
    expect(await releasable()).toEqual(new Set());
    await setMeta({ wechat_personal: true, scoped_note_runs: { [id]: {} } });
    expect(await releasable()).toEqual(new Set());
    await setMeta({ wechat_personal: true });
    expect(await releasable()).toEqual(new Set([id]));

    await db.pool.query(
      `INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
       VALUES ($1,$2,$3,1,'action_completed','succeeded',$4::jsonb,now())`,
      [randomUUID(), PERSONAL, id, JSON.stringify({
        action_id: PERSONAL_ACCOUNT_READ_ACTION,
        account_read: { kind: "notes_search" },
        model_delivery: { delivered: true },
      })],
    );
    expect(await releasable()).toEqual(new Set());
  });

  it("never gives back a Team-sourced reply, and gives back a Personal-sourced one only while it passes, recording it as the receiving Run's source", async (ctx) => {
    if (!db.available) return ctx.skip();
    await setMeta({ wechat_personal: true, personal_web_retrieval: true, personal_model_context_sources: [], ...CURRENT,
      personal_model_context_runs: { "run-team": [PERSONAL, TEAM], "run-home": [PERSONAL], "run-none": [] } });
    // A Personal-sourced Run recorded without its Source dependencies (before they were kept) stays out.
    expect([...(await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!.runs].sort()).toEqual(["run-home", "run-team"]);
    await setMeta({ wechat_personal: true, personal_web_retrieval: true, personal_model_context_sources: [], ...CURRENT,
      personal_model_context_runs: { "run-team": [PERSONAL, TEAM], "run-home": [PERSONAL], "run-none": [] }, ...NO_SOURCES("run-home") });
    const open = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    // The Team still passes for this turn, yet its reply is withheld: Team content leaves only through a read.
    expect([...open.runs]).toEqual(["run-team"]);
    expect([...open.personalRuns]).toEqual(["run-home"]);
    expect(open).toMatchObject({ unattributed: null, verified: null });
    // A history call that released the Personal-sourced reply records that Space for the receiving Run and the retained context.
    await recordHistoryRelease(db.pool, open, personalRun("run-now"), [null, "run-none", "run-home"]);
    expect(await meta()).toMatchObject({
      personal_model_context_sources: [PERSONAL],
      personal_model_context_runs: { "run-now": [PERSONAL], "run-home": [PERSONAL], "run-team": [PERSONAL, TEAM] },
      // The receiving Run inherits what the given-back reply carried, so it is judged by the same Sources.
      personal_model_context_run_source_dependencies: { "run-now": { [PERSONAL]: serializeSourceDependencies(emptySourceDependencies()) } },
    });
    // A release of nothing Personal-sourced records nothing.
    await recordHistoryRelease(db.pool, open, personalRun("run-other"), ["run-none", null]);
    expect((await meta()).personal_model_context_runs).not.toHaveProperty("run-other");
    // The Personal Space's egress turned off: its replies are withheld too.
    await updateSpaceRetrievalSettings(db.pool, PERSONAL, { external_egress_enabled: false });
    const closed = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    expect([...closed.runs].sort()).toEqual(["run-home", "run-now", "run-team"]);
    expect([...closed.personalRuns]).toEqual([]);
  });

  it("attributes a bound launch what its model is given: a resumed session's retained sources; for a fresh one nothing", async (ctx) => {
    if (!db.available) return ctx.skip();
    await setMeta({ wechat_personal: true, personal_web_retrieval: true, ...CURRENT, personal_model_context_sources: [TEAM, PERSONAL], personal_model_context_runs: { "run-read": [TEAM] } });
    await adoptLaunchContext(db.pool, personalRun("run-restate"), { launchId: launchOf("run-restate"), resumed: true, retainedSession: true });
    expect((await meta()).personal_model_context_runs).toEqual({ "run-read": [TEAM], "run-restate": [PERSONAL, TEAM].sort() });
    // Another kind of Run is not the personal Assistant's.
    await adoptLaunchContext(db.pool, { ...personalRun("run-room"), model_override_json: {} }, { launchId: launchOf("run-room"), resumed: true, retainedSession: true });
    expect((await meta()).personal_model_context_runs).not.toHaveProperty("run-room");
    // A fresh session is not given the retained one: nothing is attributed. While its thread still holds a vendor
    // session the list describes, the list stays; when none, it starts empty with this session.
    await adoptLaunchContext(db.pool, personalRun("run-fresh"), { launchId: launchOf("run-fresh"), resumed: false, retainedSession: true });
    expect(await meta()).toMatchObject({ personal_model_context_sources: [TEAM, PERSONAL] });
    expect((await meta()).personal_model_context_runs).not.toHaveProperty("run-fresh");
    await adoptLaunchContext(db.pool, personalRun("run-fresh"), { launchId: launchOf("run-fresh"), resumed: false, retainedSession: false });
    expect(await meta()).toMatchObject({ personal_model_context_sources: [], personal_model_context_runs: { "run-restate": [PERSONAL, TEAM].sort() } });
    expect((await meta()).personal_model_context_runs).not.toHaveProperty("run-fresh");
    expect(await meta()).not.toHaveProperty("personal_model_context_legacy");
    // With nothing retained, a resumed launch is attributed nothing.
    await adoptLaunchContext(db.pool, personalRun("run-empty"), { launchId: launchOf("run-empty"), resumed: true, retainedSession: true });
    expect((await meta()).personal_model_context_runs).not.toHaveProperty("run-empty");
    await clearRetainedContext(db.pool, SESSION);
    expect(await meta()).toMatchObject({ personal_model_context_sources: [], personal_model_context_runs: { "run-restate": [PERSONAL, TEAM].sort() } });
  });

  it("withholds every reply of a Session recorded before the current attribution version, per-Run record or not; afterwards only launches verified at their bind", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Recorded with per-Run entries, but before a launch was attributed its retained list: the reply of
    // "run-restate" restated the Team's rows and has no entry, so no reply so far can be shown free of a Space.
    // Kept (as the retained list after a clear) or not, nothing is given back. An earlier version's time boundary
    // (application and database clocks compared) is evidence of content only, never a boundary.
    for (const [received, extra] of [[[TEAM], {}], [[], {}], [[], { personal_model_context_version: 2, personal_model_context_unattributed_until: "2000-01-01T00:00:00Z" }]] as const) {
      await setMeta({ wechat_personal: true, personal_web_retrieval: true, personal_model_context_sources: received,
        personal_model_context_runs: { "run-read": [TEAM], "run-home": [PERSONAL] }, ...extra });
      const legacy = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
      expect(legacy.unattributed, JSON.stringify(received)).toBe("all");
      // The first launch under the current version marks the Session and is itself verified, before it can reply.
      const next = `run-next-${received.length}-${Object.keys(extra).length}`;
      await adoptLaunchContext(db.pool, personalRun(next), { launchId: launchOf(next), resumed: true, retainedSession: true });
      const marked = await meta();
      expect(marked).toMatchObject({ personal_model_context_version: 3, personal_model_context_legacy: true, personal_model_context_verified_launches: [launchOf(next)] });
      expect(marked).not.toHaveProperty("personal_model_context_unattributed_until");
      const filter = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
      expect(filter.unattributed).toBeNull();
      expect([...filter.verified!]).toEqual([launchOf(next)]);
      // The earlier replies, of launches never verified, stay out; the restating one included.
      for (const old of ["run-read", "run-home", "run-restate"]) expect(historyRecordWithheld(filter, written(old))).toBe(true);
      // The resumed launch continues the retained list: it is attributed, so its own reply is rechecked.
      if (received.length) {
        expect(marked.personal_model_context_runs[next]).toEqual([TEAM]);
        expect(historyRecordWithheld(filter, written(next))).toBe(true);
      } else {
        expect(historyRecordWithheld(filter, written(next))).toBe(false);
        // A record of the same Run naming no launch (written before launches were recorded) stays out.
        expect(historyRecordWithheld(filter, written(next, null))).toBe(true);
      }
      // A later launch is verified too; the mark stays.
      await adoptLaunchContext(db.pool, personalRun("run-later"), { launchId: launchOf("run-later"), resumed: false, retainedSession: true });
      expect(await meta()).toMatchObject({ personal_model_context_legacy: true, personal_model_context_verified_launches: [launchOf(next), launchOf("run-later")].sort() });
    }
    // A Run launched before the version, writing under it, also takes the retained list it continued — but its
    // launch was never verified, so its reply stays out.
    await setMeta({ wechat_personal: true, personal_web_retrieval: true, personal_model_context_sources: [TEAM], personal_model_context_runs: {} });
    await recordModelContextSources(db.pool, { sessionId: SESSION, runId: "run-old-launch" }, [PERSONAL]);
    expect((await meta()).personal_model_context_runs).toEqual({ "run-old-launch": [PERSONAL, TEAM].sort() });
    expect(await meta()).toMatchObject({ personal_model_context_legacy: true, personal_model_context_verified_launches: [] });
    // Written under the version, the retained list is not taken again.
    await recordModelContextSources(db.pool, { sessionId: SESSION, runId: "run-new" }, [PERSONAL]);
    expect((await meta()).personal_model_context_runs["run-new"]).toEqual([PERSONAL]);
  });

  it("verifies a launch, not a Run: a retry of the same Run bound under the version leaves the earlier launch's records out", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Run "run-retried" wrote text under its first launch before the version (restating the Team's rows, with no
    // entry); the Supervisor retried it under the same id, and the retry's launch is bound under the version.
    await setMeta({ wechat_personal: true, personal_web_retrieval: true, personal_model_context_sources: [], personal_model_context_runs: { "run-read": [TEAM] } });
    await adoptLaunchContext(db.pool, personalRun("run-retried"), { launchId: launchOf("run-retried", 2), resumed: false, retainedSession: false });
    const filter = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    expect([...filter.verified!]).toEqual([launchOf("run-retried", 2)]);
    // The first launch's text stays out though its Run is now verified-by-launch; the retry's own text is history.
    expect(historyRecordWithheld(filter, written("run-retried", launchOf("run-retried", 1)))).toBe(true);
    expect(historyRecordWithheld(filter, written("run-retried", launchOf("run-retried", 2)))).toBe(false);
    // A reply names its producing launch by the opaque digest (`output_ref`): judged the same way.
    expect(historyRecordWithheld(filter, { runId: "run-retried", outputRef: outputRef(launchOf("run-retried", 1)) })).toBe(true);
    expect(historyRecordWithheld(filter, { runId: "run-retried", outputRef: outputRef(launchOf("run-retried", 2)) })).toBe(false);
    // A record of that Run naming no launch is not shown to be the retry's.
    expect(historyRecordWithheld(filter, written("run-retried", null))).toBe(true);
    expect(historyRecordWithheld(filter, { runId: "run-retried", outputRef: null })).toBe(true);
    // An earlier revision verified Runs by id: that list verifies nothing and is dropped at the next write.
    await setMeta({ wechat_personal: true, personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_legacy: true,
      personal_model_context_verified_runs: ["run-retried"], personal_model_context_sources: [], personal_model_context_runs: {} });
    const byRunOnly = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    expect([...byRunOnly.verified!]).toEqual([]);
    expect(historyRecordWithheld(byRunOnly, written("run-retried", launchOf("run-retried", 1)))).toBe(true);
    await adoptLaunchContext(db.pool, personalRun("run-next"), { launchId: launchOf("run-next"), resumed: false, retainedSession: false });
    expect(await meta()).not.toHaveProperty("personal_model_context_verified_runs");
    expect(await meta()).toMatchObject({ personal_model_context_verified_launches: [launchOf("run-next")] });
  });

  it("treats a Session without a per-Run record as unattributed history, and marks it on its first write", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Session-level sources from before Runs were recorded.
    await setMeta({ wechat_personal: true, personal_web_retrieval: true, personal_model_context_sources: [TEAM] });
    expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!.unattributed).toBe("all");
    await clearRetainedContext(db.pool, SESSION);
    const marked = await meta();
    expect(marked).toMatchObject({ personal_model_context_sources: [], personal_model_context_runs: {}, personal_model_context_legacy: true, personal_model_context_verified_launches: [], personal_model_context_version: 3 });
    const filter = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    expect(filter).toMatchObject({ unattributed: null, verified: new Set() });
    // A list that is not an array was never recorded: the context is unattributed, as `personal_web_retrieval` without a list.
    await setMeta({ wechat_personal: true, personal_web_retrieval: true, personal_model_context_sources: { broken: true } });
    await clearRetainedContext(db.pool, SESSION);
    expect(await meta()).toMatchObject({ personal_model_context_legacy: true, personal_model_context_sources: [] });
    expect(await meta()).not.toHaveProperty("personal_model_context_unattributed");
    // A Session never given content has no history rule to apply, before or after a launch.
    await setMeta({ wechat_personal: true });
    expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!).toMatchObject({ unattributed: null, verified: null });
    await adoptLaunchContext(db.pool, personalRun("run-clean"), { launchId: launchOf("run-clean"), resumed: true, retainedSession: true });
    expect(await meta()).toEqual({ wechat_personal: true, personal_model_context_version: 3 });
    expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!).toMatchObject({ unattributed: null, verified: null });
  });

  it("judges a malformed container as content in WeChat's marker and in history alike", async (ctx) => {
    if (!db.available) return ctx.skip();
    // A list or record key present with anything but its empty form: not the reset's empty containers, so the
    // Session is not shown free of content, by the SQL WeChat uses or by the history rule.
    for (const shape of [
      { personal_model_context_sources: { broken: true } }, { personal_model_context_sources: null }, { personal_model_context_sources: "team" },
      { personal_model_context_runs: [] }, { personal_model_context_runs: ["run"] }, { personal_model_context_runs: null },
    ]) {
      await setMeta({ wechat_personal: true, ...shape });
      expect((await db.pool.query(`SELECT ${PERSONAL_CONTEXT_MARKED_SQL} AS marked FROM sessions WHERE id=$1`, [SESSION])).rows[0].marked, JSON.stringify(shape)).toBe(true);
      expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!.unattributed, JSON.stringify(shape)).toBe("all");
    }
  });

  it("judges a malformed container as unattributed under the current version too, and a malformed Run record withholds that Run", async (ctx) => {
    if (!db.available) return ctx.skip();
    for (const shape of [
      { personal_model_context_sources: { broken: true } }, { personal_model_context_sources: [123] }, { personal_model_context_sources: [{ id: TEAM }] },
      { personal_model_context_sources: null }, { personal_model_context_runs: ["run"] }, { personal_model_context_runs: null },
    ]) {
      await setMeta({ wechat_personal: true, ...CURRENT, ...shape });
      expect((await db.pool.query(`SELECT ${PERSONAL_CONTEXT_MARKED_SQL} AS marked FROM sessions WHERE id=$1`, [SESSION])).rows[0].marked, JSON.stringify(shape)).toBe(true);
      expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!.unattributed, JSON.stringify(shape)).toBe("all");
      // The next bind keeps it unattributed: a malformed record never becomes "no Space".
      await adoptLaunchContext(db.pool, personalRun("run-after"), { launchId: launchOf("run-after"), resumed: true, retainedSession: true });
      expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!.unattributed, `after bind ${JSON.stringify(shape)}`).toBe("all");
    }
    // One Run's record in another form: that Run's replies stay out; a well-formed Personal-only Run's do not.
    for (const record of ["team", [1], [{ id: TEAM }], null]) {
      await setMeta({ wechat_personal: true, ...CURRENT, personal_model_context_sources: [], personal_model_context_runs: { "run-bad": record, "run-good": [PERSONAL] },
        ...NO_SOURCES("run-good", "run-bad") });
      const filter = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
      expect(filter.runs.has("run-bad"), JSON.stringify(record)).toBe(true);
      expect(filter.personalRuns.has("run-good"), JSON.stringify(record)).toBe(true);
      expect(historyRecordWithheld(filter, written("run-bad")), JSON.stringify(record)).toBe(true);
    }
  });

  it("keeps a malformed container's replies out after the retained list is cleared, and never folds a malformed Run record into a clean one", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Under the current version, a retained list in a form this module never writes (or rows received with no list):
    // clearing it — a fresh launch, a reset — drops the unattributed flag with the list, but the replies so far stay out.
    for (const shape of [
      { personal_model_context_sources: { broken: true } }, { personal_model_context_sources: [123] }, { personal_model_context_sources: null },
      { personal_web_retrieval: true },
    ]) {
      for (const clear of ["fresh launch", "reset"] as const) {
        await setMeta({ wechat_personal: true, ...CURRENT, personal_model_context_runs: { "run-before": [PERSONAL] }, ...shape });
        if (clear === "fresh launch") {
          await adoptLaunchContext(db.pool, personalRun("run-fresh"), { launchId: launchOf("run-fresh"), resumed: false, retainedSession: false });
        } else {
          await clearRetainedContext(db.pool, SESSION);
        }
        const label = `${clear} ${JSON.stringify(shape)}`;
        const after = await meta();
        expect(after.personal_model_context_sources, label).toEqual([]);
        expect(after.personal_model_context_legacy, label).toBe(true);
        const filter = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
        // The Run that replied before the clear names no verified launch: its reply stays out.
        expect(historyRecordWithheld(filter, written("run-before")), label).toBe(true);
        // WeChat still does not continue it.
        expect((await db.pool.query(`SELECT ${PERSONAL_CONTEXT_MARKED_SQL} AS marked FROM sessions WHERE id=$1`, [SESSION])).rows[0].marked, label).toBe(true);
      }
    }
    // One Run's record in another form is kept as it is when that Run reads again or its launch is bound resumed.
    for (const record of ["team", [1], null]) {
      await setMeta({ wechat_personal: true, ...CURRENT, personal_model_context_sources: [PERSONAL], personal_model_context_runs: { "run-bad": record } });
      await recordModelContextSources(db.pool, { sessionId: SESSION, runId: "run-bad" }, [PERSONAL]);
      await adoptLaunchContext(db.pool, personalRun("run-bad"), { launchId: launchOf("run-bad"), resumed: true, retainedSession: true });
      expect((await meta()).personal_model_context_runs["run-bad"], JSON.stringify(record)).toEqual(record);
      const filter = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
      expect(filter.runs.has("run-bad"), JSON.stringify(record)).toBe(true);
      expect(historyRecordWithheld(filter, written("run-bad")), JSON.stringify(record)).toBe(true);
    }
  });

  it("keeps the history of a Session an earlier version only reset: empty containers are no evidence of content", async (ctx) => {
    if (!db.available) return ctx.skip();
    // What an earlier `clearRetainedContext` left on a Session that never read anything (a runtime or model switch).
    for (const shape of [{ personal_model_context_sources: [], personal_model_context_runs: {} }, { personal_model_context_sources: [] }, { personal_model_context_version: 2 }]) {
      await setMeta({ wechat_personal: true, ...shape });
      expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!, JSON.stringify(shape)).toMatchObject({ unattributed: null, verified: null });
      expect((await db.pool.query(`SELECT ${PERSONAL_CONTEXT_MARKED_SQL} AS marked FROM sessions WHERE id=$1`, [SESSION])).rows[0].marked).toBe(false);
      await adoptLaunchContext(db.pool, personalRun("run-after-reset"), { launchId: launchOf("run-after-reset"), resumed: false, retainedSession: false });
      const after = await meta();
      expect(after).not.toHaveProperty("personal_model_context_legacy");
      expect(after.personal_model_context_version).toBe(3);
      expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!).toMatchObject({ unattributed: null, verified: null });
      // WeChat still continues it.
      expect((await db.pool.query(`SELECT ${PERSONAL_CONTEXT_MARKED_SQL} AS marked FROM sessions WHERE id=$1`, [SESSION])).rows[0].marked).toBe(false);
    }
  });

  it("keeps each Run's lineage to its direct inheritance and judges every reply's lineage in a fixed number of queries: a long Session's record grows with its Runs and edges, not a closure per Run, through a resumed vendor session, history given back, a formal reset and an older record", async (ctx) => {
    if (!db.available) return ctx.skip();
    // A real Run whose Relations source link read receipt predates the current projection: every reply whose lineage
    // carries it stays out of history.
    const older = await legacySourceLinkRun();
    const edges = async () => Object.values((await meta()).personal_model_context_run_lineage as Record<string, string[]>)
      .reduce((sum, entry) => sum + entry.length, 0);
    // Every statement the history judgement sends.
    const judged = async () => {
      let statements = 0;
      const counted = { query: (...args: unknown[]) => { statements += 1; return (db.pool.query as (...a: unknown[]) => unknown)(...args); } };
      const filter = (await personalHistoryWithheld(counted as never, { spaceId: PERSONAL, sessionId: SESSION }))!;
      return { filter, statements };
    };
    // `count` turns of one vendor session, each bound resuming the one before (the first fresh) and reading the
    // Personal Space; with `history`, the first also given back `history`'s reply.
    const session = async (prefix: string, count: number, first: string = `${prefix}-0`, history: string[] = []) => {
      const ids = [first, ...Array.from({ length: count - 1 }, (_, index) => `${prefix}-${index + 1}`)];
      for (const [index, id] of ids.entries()) {
        await adoptLaunchContext(db.pool, personalRun(id), { launchId: launchOf(id), resumed: index > 0, retainedSession: true });
        await recordModelContextSources(db.pool, { sessionId: SESSION, runId: id }, [PERSONAL], new Map(),
          new Map([[PERSONAL, emptySourceDependencies()]]), index === 0 ? history : []);
      }
      return ids;
    };
    const measure = async (count: number) => {
      await setMeta({ wechat_personal: true, ...CURRENT });
      const ids = await session(`long${count}`, count, older);
      const { filter, statements } = await judged();
      // Each reply resumed the vendor session the older read fed: all out.
      expect([...filter.runs].sort()).toEqual([...ids].sort());
      return { edges: await edges(), statements };
    };
    const short = await measure(12), long = await measure(48);
    // Edges: a bound Run names the retained list's node, and the list's node names the previous one and the Run — a
    // few per Run (a closure per Run would be count²/2: 1152 at 48).
    expect(long.edges).toBeLessThanOrEqual(4 * 48);
    expect(long.edges / short.edges).toBeLessThan(5);
    // The judgement's statements do not grow with the Runs (two per reply before: 96 more at 48).
    expect(long.statements).toBe(short.statements);

    // A formal reset: the next vendor session's replies are given back, the older ones still out.
    const before = (await meta()).personal_model_context_runs;
    await clearRetainedContext(db.pool, SESSION);
    const fresh = await session("fresh", 6);
    let { filter } = await judged();
    expect([...filter.personalRuns].sort()).toEqual([...fresh].sort());
    expect([...filter.runs].sort()).toEqual(Object.keys(before).sort());
    // History given back: a reply of the older session reaches a new one, and through it each reply resuming it.
    await clearRetainedContext(db.pool, SESSION);
    const told = await session("told", 4, "told-0", [older]);
    ({ filter } = await judged());
    for (const id of told) expect(filter.runs.has(id)).toBe(true);
    for (const id of fresh) expect(filter.personalRuns.has(id)).toBe(true);

    // An older record: each Run's lineage kept as the whole list it inherited and no retained node. The next bound
    // Run takes that list once as the first node; later ones grow by their own edges again.
    await clearRetainedContext(db.pool, SESSION);
    const kept = await session("kept", 5);
    const record = await meta();
    const lineage = { ...record.personal_model_context_run_lineage as Record<string, string[]> };
    for (const [index, id] of kept.entries()) lineage[id] = kept.slice(0, index);
    delete record.personal_model_context_retained_head;
    await setMeta({ ...record, personal_model_context_run_lineage: lineage });
    expect([...(await judged()).filter.personalRuns].sort()).toEqual([...fresh, ...kept].sort());
    const grown = await edges();
    const more = await session("more", 4, "kept-5");
    expect(more[0]).toBe("kept-5");
    // The list of five taken once, then a few edges per Run.
    expect(await edges() - grown).toBeLessThanOrEqual(5 + 1 + 4 * 4);
    ({ filter } = await judged());
    for (const id of [...fresh, ...kept, ...more]) expect(filter.personalRuns.has(id)).toBe(true);
    // Recorded before the lineage was kept at all: every Run the Session records stands for each reply's.
    const { personal_model_context_run_lineage: _lineage, personal_model_context_retained_runs: _retained, ...bare } = await meta();
    await setMeta(bare);
    expect([...(await judged()).filter.personalRuns]).toEqual([]);
  });

  it("trusts the retained list's node only while it stands for exactly the list: after an earlier version's reset kept the node and another Run entered, the next bound Run inherits the Run now retained, not the one reset away — either one's legacy read judged both ways", async (ctx) => {
    if (!db.available) return ctx.skip();
    const lineage = async () => (await meta()).personal_model_context_run_lineage as Record<string, string[]>;
    // The Runs a lineage entry reaches through retained nodes only (what the node stands for).
    const throughNodes = (entries: Record<string, string[]>, id: string): string[] => entries[id]!
      .flatMap(next => next.startsWith("retained:") ? throughNodes(entries, next) : [next]).sort();
    const bind = async (id: string, resumed: boolean) => {
      await adoptLaunchContext(db.pool, personalRun(id), { launchId: launchOf(id), resumed, retainedSession: true });
      await recordModelContextSources(db.pool, { sessionId: SESSION, runId: id }, [PERSONAL], new Map(),
        new Map([[PERSONAL, emptySourceDependencies()]]), []);
    };
    // As an earlier server version writes: everything this version writes but the retained node, which it neither
    // takes nor moves nor removes.
    const earlierVersion = async (write: () => Promise<unknown>) => {
      const { personal_model_context_retained_head: head, personal_model_context_run_lineage: entries } = await meta();
      await write();
      const after = await meta();
      const kept = Object.fromEntries(Object.entries(after.personal_model_context_run_lineage as Record<string, string[]>)
        .filter(([id]) => !id.startsWith("retained:") || id in entries));
      await setMeta({ ...after, personal_model_context_run_lineage: kept, personal_model_context_retained_head: head });
    };
    for (const legacy of ["A", "B"] as const) {
      await setMeta({ wechat_personal: true, ...CURRENT });
      // A's vendor session under this version: A, then A2 resuming it. The retained node stands for both.
      const a = await legacySourceLinkRun(randomUUID(), legacy === "A");
      const a2 = `${a}-2`;
      await bind(a, false);
      await bind(a2, true);
      const head = (await meta()).personal_model_context_retained_head as string;
      expect(throughNodes(await lineage(), head)).toEqual([a, a2].sort());
      // The earlier version resets it (its vendor session retired) and B enters a fresh one: the list is B, the head
      // still the node that stood for A and A2.
      await earlierVersion(() => clearRetainedContext(db.pool, SESSION));
      const b = await legacySourceLinkRun(randomUUID(), legacy === "B");
      await earlierVersion(() => bind(b, false));
      expect(await meta()).toMatchObject({ personal_model_context_retained_runs: [b], personal_model_context_retained_head: head });
      // Upgraded, C resumes B's vendor session: it inherits B through a node standing for B alone.
      const c = randomUUID();
      await bind(c, true);
      const entries = await lineage();
      expect(throughNodes(entries, c)).toEqual([b]);
      expect(throughNodes(entries, (await meta()).personal_model_context_retained_head)).toEqual([b, c].sort());
      // History: A's legacy read keeps A's session out and not C (no false hold); B's keeps C out with B (none missed).
      const filter = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
      const out = legacy === "A" ? [a, a2] : [b, c];
      expect([...filter.runs].sort(), legacy).toEqual(out.sort());
      expect([...filter.personalRuns].sort(), legacy).toEqual([a, a2, b, c].filter(id => !out.includes(id)).sort());
    }
  });

  it("drops the launches verified before once an earlier build's Notes search is first seen in a Session already LEGACY: a retirement gives none of their replies back, and a clean launch bound afterwards is verified again", async (ctx) => {
    if (!db.available) return ctx.skip();
    const verifiedBefore = { wechat_personal: true, personal_web_retrieval: true, ...CURRENT, personal_model_context_legacy: true,
      personal_model_context_verified_launches: [launchOf("run-verified")], personal_model_context_sources: [], personal_model_context_runs: {} };
    const filter = async () => (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    // Already LEGACY, with a launch verified at its bind: its reply is history.
    await setMeta(verifiedBefore);
    expect(historyRecordWithheld(await filter(), written("run-verified"))).toBe(false);
    // A Run of this Session holds an earlier build's delivered Notes search receipt (no projection): it may have told
    // the model a count of disclosed Spaces under no Space, reaching that verified launch's context untracked.
    const id = randomUUID();
    await seedRun(db.pool, { id, space: PERSONAL, owner: "owner", agent: randomUUID(), version: randomUUID() });
    await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [id, SESSION]);
    await db.pool.query(
      `INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
       VALUES ($1,$2,$3,1,'action_completed','succeeded',$4::jsonb,now())`, [randomUUID(), PERSONAL, id, JSON.stringify({
        action_id: PERSONAL_ACCOUNT_READ_ACTION, instructed_by_user_id: "owner",
        account_read: { kind: "notes_search", q: "Venue" }, model_delivery: { delivered: true, count: 0, withheld: 0 },
      })]);
    // Seen before any write: unattributed, nothing given back.
    expect((await filter()).unattributed).toBe("all");
    // The retirement marks it once: no launch stays verified, so the reply verified before stays out though the
    // unattributed flag is cleared with the retained list.
    await clearRetainedContext(db.pool, SESSION);
    expect(await meta()).toMatchObject({ personal_model_context_legacy: true, ...isolated({ [id]: 1 }), personal_model_context_verified_launches: [] });
    expect(await meta()).not.toHaveProperty("personal_model_context_unattributed");
    let judged = await filter();
    expect(judged.unattributed).toBeNull();
    expect([...judged.verified!]).toEqual([]);
    expect(historyRecordWithheld(judged, written("run-verified"))).toBe(true);
    // A clean launch bound afterwards (a fresh vendor session, given only the history that passes) is verified: its
    // reply is history again; the earlier one stays out, and a later write does not mark it again.
    await adoptLaunchContext(db.pool, personalRun("run-clean"), { launchId: launchOf("run-clean"), resumed: false, retainedSession: false });
    await clearRetainedContext(db.pool, SESSION);
    judged = await filter();
    expect([...judged.verified!]).toEqual([launchOf("run-clean")]);
    expect(historyRecordWithheld(judged, written("run-clean"))).toBe(false);
    expect(historyRecordWithheld(judged, written("run-verified"))).toBe(true);
    expect(await db.pool.query(`SELECT 1 FROM sessions WHERE id=$1 AND ${PERSONAL_CONTEXT_MARKED_SQL}`, [SESSION])).toMatchObject({ rowCount: 1 });

    // Seen first at a launch's bind instead: that launch alone is verified, never one verified before.
    await setMeta(verifiedBefore);
    await adoptLaunchContext(db.pool, personalRun("run-bound"), { launchId: launchOf("run-bound"), resumed: false, retainedSession: false });
    judged = await filter();
    expect([...judged.verified!]).toEqual([launchOf("run-bound")]);
    expect(historyRecordWithheld(judged, written("run-verified"))).toBe(true);
    expect(historyRecordWithheld(judged, written("run-bound"))).toBe(false);
  });

  it("isolates once more a Session an earlier isolation marked and retired keeping its verified launches: queue, bind and history find it at once, the retirement or bind drops those launches, and a clean launch bound afterwards is verified again", async (ctx) => {
    if (!db.available) return ctx.skip();
    // What the earlier isolation left after its retirement: marked `true`, `LEGACY`, the unattributed flag cleared with
    // the retained list, and the launch verified before it still verified — its reply would be history again.
    const retired = { wechat_personal: true, personal_web_retrieval: true, ...CURRENT, personal_model_context_legacy: true,
      personal_model_context_notes_search_isolated: true, personal_model_context_verified_launches: [launchOf("run-verified")],
      personal_model_context_sources: [], personal_model_context_runs: {} };
    const filter = async () => (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    const run = { ...personalRun("run-next"), instructed_by_user_id: "owner" };
    await setMeta(retired);
    // Before any write, the earlier mark alone (no receipt is needed) makes it unattributed: nothing is history, and
    // neither the queue's check nor the bind's continues it.
    expect((await filter()).unattributed).toBe("all");
    expect(historyRecordWithheld(await filter(), written("run-verified"))).toBe(true);
    expect(await personalContextHoldsOtherSpaces(db.pool, run)).toBe(true);
    expect(await personalResumeStale(db.pool, run, { lock: false })).toBe(true);
    expect(await withQueryableTransaction(db.pool, tx => personalResumeStale(tx, run, { lock: true }))).toBe(true);
    // Judging wrote nothing.
    expect(await meta()).toEqual(retired);
    // The retirement marks it under the current isolation: no launch stays verified, the earlier reply stays out.
    await clearRetainedContext(db.pool, SESSION);
    expect(await meta()).toMatchObject({ personal_model_context_legacy: true, ...isolated({}), personal_model_context_verified_launches: [] });
    expect(await meta()).not.toHaveProperty("personal_model_context_unattributed");
    let judged = await filter();
    expect(judged.unattributed).toBeNull();
    expect(historyRecordWithheld(judged, written("run-verified"))).toBe(true);
    expect(await personalContextHoldsOtherSpaces(db.pool, run)).toBe(false);
    // A clean launch is verified again and stays so: a later write does not isolate the Session again.
    await adoptLaunchContext(db.pool, personalRun("run-clean"), { launchId: launchOf("run-clean"), resumed: false, retainedSession: false });
    await clearRetainedContext(db.pool, SESSION);
    judged = await filter();
    expect([...judged.verified!]).toEqual([launchOf("run-clean")]);
    expect(historyRecordWithheld(judged, written("run-clean"))).toBe(false);
    expect(historyRecordWithheld(judged, written("run-verified"))).toBe(true);

    // Found first at a launch's bind instead: that launch alone is verified, never the one verified before.
    await setMeta(retired);
    await adoptLaunchContext(db.pool, personalRun("run-bound"), { launchId: launchOf("run-bound"), resumed: false, retainedSession: false });
    judged = await filter();
    expect(await meta()).toMatchObject(isolated({}));
    expect([...judged.verified!]).toEqual([launchOf("run-bound")]);
    expect(historyRecordWithheld(judged, written("run-verified"))).toBe(true);
    expect(historyRecordWithheld(judged, written("run-bound"))).toBe(false);
  });

  it("counts a Notes search delivered without the current projection's JSON number, a count of 0 included, or withheld as too large without the withholding's attribution as an earlier build's, with or without a projection or a limit; a current delivery or withholding, another reason and a failed call keep their contract", async (ctx) => {
    if (!db.available) return ctx.skip();
    const clean = { wechat_personal: true, ...CURRENT };
    const receipt = async (status: string, extra: Record<string, unknown>, delivery: Record<string, unknown>) => {
      const id = randomUUID();
      await seedRun(db.pool, { id, space: PERSONAL, owner: "owner", agent: randomUUID(), version: randomUUID() });
      await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [id, SESSION]);
      await db.pool.query(
        `INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
         VALUES ($1,$2,$3,1,'action_completed',$4,$5::jsonb,now())`, [randomUUID(), PERSONAL, id, status, JSON.stringify({
          action_id: PERSONAL_ACCOUNT_READ_ACTION, instructed_by_user_id: "owner",
          account_read: { kind: "notes_search", q: "Venue" }, ...extra, model_delivery: delivery,
        })]);
      return id;
    };
    const projected = { notes_search_projection: 1, notes_search_spaces: [PERSONAL, TEAM], model_spaces: [], notes_search_not_searched: 0 };
    const tooLarge = { delivered: false, reason: "too_large" };
    const cases: Array<[string, string, Record<string, unknown>, Record<string, unknown>, boolean]> = [
      ["projected, with a limit", "succeeded", projected, { ...tooLarge, retry_limit: 3 }, true],
      ["projected, no limit", "succeeded", projected, tooLarge, true],
      ["unprojected, with a limit", "succeeded", {}, { ...tooLarge, retry_limit: 3 }, true],
      ["unprojected, no limit", "succeeded", {}, tooLarge, true],
      ["current withholding", "succeeded", { ...projected, notes_search_withholding: 1 }, { ...tooLarge, retry_limit: 3 }, false],
      // Only the JSON number of the current version attributes it: any other form of the mark is an earlier build's.
      ...([["null", null], ["the string \"1\"", "1"], ["true", true], ["false", false], ["an unknown version", 2]] as const).map(
        ([form, mark]): [string, string, Record<string, unknown>, Record<string, unknown>, boolean] =>
          [`withholding marked ${form}`, "succeeded", { ...projected, notes_search_withholding: mark }, { ...tooLarge, retry_limit: 3 }, true]),
      ["another reason", "succeeded", projected, { delivered: false, reason: "source_not_released" }, false],
      ["an earlier reason, unprojected", "succeeded", {}, { delivered: false, reason: "source_not_released" }, false],
      ["a current delivery", "succeeded", projected, { delivered: true, count: 0, withheld: 0 }, false],
      ["a current delivery with rows", "succeeded", projected, { delivered: true, count: 2, withheld: 1 }, false],
      ["a current refusal", "succeeded", projected, { delivered: true, count: 0, withheld: 0, refused: true }, false],
      // An earlier build's delivery told the model how many Spaces it left unsearched, even when it gave none.
      ["an earlier delivery of nothing", "succeeded", {}, { delivered: true, count: 0, withheld: 0 }, true],
      ["an earlier delivery with rows", "succeeded", {}, { delivered: true, count: 2, withheld: 0 }, true],
      // Only the JSON number of the current projection attributes a delivery, a count of 0 included.
      ...([["null", null], ["the string \"1\"", "1"], ["true", true], ["false", false], ["an unknown version", 2]] as const).flatMap(
        ([form, mark]): Array<[string, string, Record<string, unknown>, Record<string, unknown>, boolean]> => [0, 2].map(count =>
          [`delivery of ${count} projected ${form}`, "succeeded", { ...projected, notes_search_projection: mark }, { delivered: true, count, withheld: 0 }, true])),
      // A delivery in a form no build writes, unprojected: not known to be withheld, so an earlier build's.
      ["unprojected, delivered as the string \"true\"", "succeeded", {}, { delivered: "true", count: 0, withheld: 0 }, true],
      ["unprojected, no delivered flag", "succeeded", {}, { count: 0, withheld: 0 }, true],
      ["a failed call", "failed", projected, tooLarge, false],
      ["a failed earlier delivery", "failed", {}, { delivered: true, count: 0, withheld: 0 }, false],
    ];
    for (const [label, status, extra, delivery, legacy] of cases) {
      await db.pool.query("UPDATE runs SET session_id=NULL WHERE session_id=$1", [SESSION]);
      await setMeta(clean);
      const receiptRun = await receipt(status, extra, delivery);
      const marked = (await db.pool.query(`SELECT 1 FROM sessions WHERE id=$1 AND ${PERSONAL_CONTEXT_MARKED_SQL}`, [SESSION])).rowCount;
      expect(marked, label).toBe(legacy ? 1 : 0);
      expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!.unattributed, label).toBe(legacy ? "all" : null);
      expect(await personalContextHoldsOtherSpaces(db.pool, personalRun("run-next")), label).toBe(legacy);
      const next = { ...personalRun("run-next"), instructed_by_user_id: "owner" };
      expect(await withQueryableTransaction(db.pool, tx => personalResumeStale(tx, next, { lock: true })), label).toBe(legacy);
      await clearRetainedContext(db.pool, SESSION);
      const after = await meta();
      if (legacy) expect(after, label).toMatchObject({ personal_model_context_legacy: true, ...isolated({ [receiptRun]: 1 }), personal_model_context_verified_launches: [] });
      else expect(after, label).not.toHaveProperty("personal_model_context_notes_search_isolated");
    }
  });

  it("counts a delivered page of an account read that scans the open Spaces (tasks.mine, agents.mine) without the scan projection's JSON number as an earlier build's, rows or none: queue, bind and history stop its Session and it is isolated once; a current page — attributed rows or an empty probe — a refusal, a withholding, a failed call and another read keep their contract", async (ctx) => {
    if (!db.available) return ctx.skip();
    const clean = { wechat_personal: true, ...CURRENT };
    const receipt = async (status: string, read: string, extra: Record<string, unknown>, delivery: Record<string, unknown>) => {
      const id = randomUUID();
      await seedRun(db.pool, { id, space: PERSONAL, owner: "owner", agent: randomUUID(), version: randomUUID() });
      await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [id, SESSION]);
      await db.pool.query(
        `INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
         VALUES ($1,$2,$3,1,'action_completed',$4,$5::jsonb,now())`, [randomUUID(), PERSONAL, id, status, JSON.stringify({
          action_id: PERSONAL_ACCOUNT_READ_ACTION, instructed_by_user_id: "owner",
          account_read: { kind: "entry", read, space_id: PERSONAL, query: { limit: "5" } }, ...extra, model_delivery: delivery,
        })]);
      return id;
    };
    const scanned = { account_scan_projection: 1 };
    const empty = { delivered: true, count: 0, withheld: 0, empty: true };
    const rows = { delivered: true, count: 2, withheld: 1, withheld_reason: "model_egress_disabled" };
    type Case = [string, string, string, Record<string, unknown>, Record<string, unknown>, boolean];
    const cases: Case[] = [
      // What an earlier build's page scanned cannot be restored: the Spaces it read past a closed one, rows or none.
      ["an earlier empty page of tasks.mine", "succeeded", "tasks.mine", {}, empty, true],
      ["an earlier page with rows of tasks.mine", "succeeded", "tasks.mine", {}, rows, true],
      ["an earlier empty page of agents.mine", "succeeded", "agents.mine", {}, empty, true],
      // Only the JSON number of the current projection attributes it.
      ...([["null", null], ["the string \"1\"", "1"], ["true", true], ["an unknown version", 2]] as const).map(
        ([form, value]): Case => [`an empty page marked ${form}`, "succeeded", "tasks.mine", { account_scan_projection: value }, empty, true]),
      // A current page records every Space it scanned: an empty probe and attributed rows alike keep their contract.
      ["a current empty probe", "succeeded", "tasks.mine", scanned, empty, false],
      ["a current page with rows", "succeeded", "agents.mine", scanned, rows, false],
      // Nothing of a page was given.
      ["an earlier refusal", "succeeded", "tasks.mine", {}, { delivered: true, count: 0, withheld: 0, refused: true }, false],
      ["an earlier withholding", "succeeded", "tasks.mine", {}, { delivered: false, reason: "too_large", retry_limit: 2 }, false],
      ["a failed earlier call", "failed", "tasks.mine", {}, empty, false],
      // Another read's page is attributed by its own rows.
      ["an earlier page of another read", "succeeded", "tasks.list", {}, empty, false],
    ];
    for (const [label, status, read, extra, delivery, legacy] of cases) {
      await db.pool.query("UPDATE runs SET session_id=NULL WHERE session_id=$1", [SESSION]);
      await setMeta(clean);
      const receiptRun = await receipt(status, read, extra, delivery);
      const marked = (await db.pool.query(`SELECT 1 FROM sessions WHERE id=$1 AND ${PERSONAL_CONTEXT_MARKED_SQL}`, [SESSION])).rowCount;
      expect(marked, label).toBe(legacy ? 1 : 0);
      expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!.unattributed, label).toBe(legacy ? "all" : null);
      expect(await personalContextHoldsOtherSpaces(db.pool, personalRun("run-next")), label).toBe(legacy);
      const next = { ...personalRun("run-next"), instructed_by_user_id: "owner" };
      expect(await personalResumeStale(db.pool, next, { lock: false }), label).toBe(legacy);
      expect(await withQueryableTransaction(db.pool, tx => personalResumeStale(tx, next, { lock: true })), label).toBe(legacy);
      await clearRetainedContext(db.pool, SESSION);
      const after = await meta();
      if (legacy) {
        // Isolated once, its receipt processed: the Session then continues, the replies so far staying out.
        expect(after, label).toMatchObject({ personal_model_context_legacy: true, ...isolated({ [receiptRun]: 1 }), personal_model_context_verified_launches: [] });
        expect(await withQueryableTransaction(db.pool, tx => personalResumeStale(tx, next, { lock: true })), label).toBe(false);
        expect((await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!.unattributed, label).toBeNull();
      } else expect(after, label).not.toHaveProperty("personal_model_context_notes_search_isolated");
    }
  });

  it("isolates once more for an earlier build's Notes search receipt appended after an isolation by a writer sharing the database — too large on a new Run or delivered later on a processed Run: queue, bind and history stop it, the retirement or bind processes it once, the replies so far stay out and a clean launch bound afterwards is verified again", async (ctx) => {
    if (!db.available) return ctx.skip();
    const filter = async () => (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    const next = { ...personalRun("run-next"), instructed_by_user_id: "owner" };
    const stopped = async () => ({
      history: (await filter()).unattributed === "all",
      queued: await personalContextHoldsOtherSpaces(db.pool, next),
      resumed: await personalResumeStale(db.pool, next, { lock: false }),
      bound: await withQueryableTransaction(db.pool, tx => personalResumeStale(tx, next, { lock: true })),
    });
    const run = async (id = randomUUID()) => {
      await seedRun(db.pool, { id, space: PERSONAL, owner: "owner", agent: randomUUID(), version: randomUUID() });
      await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [id, SESSION]);
      return id;
    };
    // As an earlier build's account read appends its receipt: one past the Run's last event.
    const append = (runId: string, delivery: Record<string, unknown>) => db.pool.query(
      `INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
       SELECT $1,$2,$3::varchar,COALESCE(MAX(event_index)+1,0),'action_completed','succeeded',$4::jsonb,now() FROM run_events WHERE run_id=$3::varchar`,
      [randomUUID(), PERSONAL, runId, JSON.stringify({
        action_id: PERSONAL_ACCOUNT_READ_ACTION, instructed_by_user_id: "owner",
        account_read: { kind: "notes_search", q: "Venue" }, model_delivery: delivery,
      })]);
    const earlierDelivery = { delivered: true, count: 0, withheld: 0 };
    const earlierTooLarge = { delivered: false, reason: "too_large", retry_limit: 3 };
    for (const [label, process] of [["retirement", "retire"], ["bind", "bind"]] as const) {
      for (const appended of ["too large on a new Run", "delivered later on a processed Run"] as const) {
        const tag = `${label}: ${appended}`;
        await db.pool.query("UPDATE runs SET session_id=NULL WHERE session_id=$1", [SESSION]);
        await setMeta({ wechat_personal: true, ...CURRENT });
        // Isolated once for the first receipt, then a clean launch is verified: its reply is history and queue and
        // bind continue the Session.
        const first = await run();
        await append(first, earlierDelivery);
        await clearRetainedContext(db.pool, SESSION);
        expect(await meta(), tag).toMatchObject({ personal_model_context_legacy: true, personal_model_context_verified_launches: [] });
        expect(await mark(), tag).toEqual(isolated({ [first]: 0 }));
        await adoptLaunchContext(db.pool, personalRun("run-clean"), { launchId: launchOf("run-clean"), resumed: false, retainedSession: false });
        expect(historyRecordWithheld(await filter(), written("run-clean")), tag).toBe(false);
        expect(await stopped(), tag).toEqual({ history: false, queued: false, resumed: false, bound: false });
        // A writer of the build before, sharing the database, appends an unattributed receipt it judges marked.
        let later = first;
        if (appended === "too large on a new Run") await append(later = await run(), earlierTooLarge);
        else await append(first, earlierDelivery);
        const before = await meta();
        expect(await stopped(), tag).toEqual({ history: true, queued: true, resumed: true, bound: true });
        expect(historyRecordWithheld(await filter(), written("run-clean")), tag).toBe(true);
        expect(await db.pool.query(`SELECT 1 FROM sessions WHERE id=$1 AND ${PERSONAL_CONTEXT_MARKED_SQL}`, [SESSION]), tag).toMatchObject({ rowCount: 1 });
        // Judging wrote nothing.
        expect(await meta(), tag).toEqual(before);
        // Processed once, with the range it covers: the replies so far stay out, the receipt is not isolated again.
        const through = later === first ? { [first]: 1 } : { [first]: 0, [later]: 0 };
        if (process === "retire") await clearRetainedContext(db.pool, SESSION);
        else await adoptLaunchContext(db.pool, personalRun("run-bound"), { launchId: launchOf("run-bound"), resumed: false, retainedSession: false });
        expect(await meta(), tag).toMatchObject({ personal_model_context_legacy: true,
          personal_model_context_verified_launches: process === "bind" ? [launchOf("run-bound")] : [] });
        expect(await mark(), tag).toEqual(isolated(through));
        let judged = await filter();
        expect(judged.unattributed, tag).toBeNull();
        expect(historyRecordWithheld(judged, written("run-clean")), tag).toBe(true);
        expect(await stopped(), tag).toEqual({ history: false, queued: false, resumed: false, bound: false });
        // A clean launch bound afterwards is verified, and later writes leave the mark and that launch as they are.
        await adoptLaunchContext(db.pool, personalRun("run-after"), { launchId: launchOf("run-after"), resumed: false, retainedSession: false });
        await clearRetainedContext(db.pool, SESSION);
        expect(await mark(), tag).toEqual(isolated(through));
        judged = await filter();
        expect([...judged.verified!].sort(), tag).toEqual([...(process === "bind" ? [launchOf("run-bound")] : []), launchOf("run-after")].sort());
        expect(historyRecordWithheld(judged, written("run-after")), tag).toBe(false);
        expect(historyRecordWithheld(judged, written("run-clean")), tag).toBe(true);
      }
    }
  });

  it("keeps its isolation mark the JSON number the build before judges isolated, the range beside it: alternating with a server of that build on the same Session, nothing is isolated again while no receipt is appended, and one appended since is isolated here once", async (ctx) => {
    if (!db.available) return ctx.skip();
    const filter = async () => (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    const next = { ...personalRun("run-next"), instructed_by_user_id: "owner" };
    const stopped = async () => ({
      history: (await filter()).unattributed === "all",
      queued: await personalContextHoldsOtherSpaces(db.pool, next),
      bound: await withQueryableTransaction(db.pool, tx => personalResumeStale(tx, next, { lock: true })),
    });
    // The build before (simulated: its rule, not its code): under the person's lock, a Session with an earlier-build
    // receipt whose mark is anything but the JSON number 2 is isolated at the next change, the record spread and the
    // mark written as 2; a mark at 2 is never isolated again, a receipt appended since included.
    const buildBefore = async () => {
      const m = await meta();
      if (m.personal_model_context_notes_search_isolated === 2) return false;
      await setMeta({ ...m, personal_model_context_unattributed: true, personal_model_context_notes_search_isolated: 2,
        personal_model_context_legacy: true, personal_model_context_verified_launches: [] });
      return true;
    };
    const receipt = async (delivery: Record<string, unknown>) => {
      const id = randomUUID();
      await seedRun(db.pool, { id, space: PERSONAL, owner: "owner", agent: randomUUID(), version: randomUUID() });
      await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [id, SESSION]);
      await db.pool.query(
        `INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
         VALUES ($1,$2,$3,0,'action_completed','succeeded',$4::jsonb,now())`, [randomUUID(), PERSONAL, id, JSON.stringify({
          action_id: PERSONAL_ACCOUNT_READ_ACTION, instructed_by_user_id: "owner",
          account_read: { kind: "notes_search", q: "Venue" }, model_delivery: delivery,
        })]);
      return id;
    };
    await setMeta({ wechat_personal: true, ...CURRENT });
    const first = await receipt({ delivered: true, count: 0, withheld: 0 });
    // This build isolates it once, then a clean launch is verified.
    await clearRetainedContext(db.pool, SESSION);
    expect(await mark()).toEqual(isolated({ [first]: 0 }));
    expect((await db.pool.query(
      "SELECT jsonb_typeof(metadata_json->'personal_model_context_notes_search_isolated') AS t FROM sessions WHERE id=$1", [SESSION])).rows[0].t).toBe("number");
    await adoptLaunchContext(db.pool, personalRun("run-clean"), { launchId: launchOf("run-clean"), resumed: false, retainedSession: false });
    // Alternating turns, each build's changes in turn: neither isolates it again, the range and the clean launch stay.
    for (let turn = 0; turn < 3; turn += 1) {
      expect(await buildBefore(), `turn ${turn}`).toBe(false);
      expect(await stopped(), `turn ${turn}`).toEqual({ history: false, queued: false, bound: false });
      await clearRetainedContext(db.pool, SESSION);
      expect(await mark(), `turn ${turn}`).toEqual(isolated({ [first]: 0 }));
      expect(historyRecordWithheld(await filter(), written("run-clean")), `turn ${turn}`).toBe(false);
    }
    // An earlier build's writer appends a receipt since: the build before does not see it (its own limit), this build
    // stops the Session at once and isolates it once, keeping the range; then the alternation is quiet again.
    const later = await receipt({ delivered: false, reason: "too_large", retry_limit: 3 });
    expect(await buildBefore()).toBe(false);
    expect(await stopped()).toEqual({ history: true, queued: true, bound: true });
    await adoptLaunchContext(db.pool, personalRun("run-bound"), { launchId: launchOf("run-bound"), resumed: false, retainedSession: false });
    expect(await mark()).toEqual(isolated({ [first]: 0, [later]: 0 }));
    expect([...(await filter()).verified!]).toEqual([launchOf("run-bound")]);
    for (let turn = 0; turn < 3; turn += 1) {
      expect(await buildBefore(), `after, turn ${turn}`).toBe(false);
      expect(await stopped(), `after, turn ${turn}`).toEqual({ history: false, queued: false, bound: false });
      await clearRetainedContext(db.pool, SESSION);
      expect(await mark(), `after, turn ${turn}`).toEqual(isolated({ [first]: 0, [later]: 0 }));
    }
    const judged = await filter();
    expect([...judged.verified!]).toEqual([launchOf("run-bound")]);
    expect(historyRecordWithheld(judged, written("run-bound"))).toBe(false);
    expect(historyRecordWithheld(judged, written("run-clean"))).toBe(true);
  });

  it("migrates an isolation mark with no processed range, or in a form it never writes, by isolating once and recording the range; the current mark covering the receipts continues, one falling short of them isolates; the interim form's range is kept and moved to the current form", async (ctx) => {
    if (!db.available) return ctx.skip();
    const filter = async () => (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: SESSION }))!;
    const next = { ...personalRun("run-next"), instructed_by_user_id: "owner" };
    await db.pool.query("UPDATE runs SET session_id=NULL WHERE session_id=$1", [SESSION]);
    const id = randomUUID();
    await seedRun(db.pool, { id, space: PERSONAL, owner: "owner", agent: randomUUID(), version: randomUUID() });
    await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [id, SESSION]);
    await db.pool.query(
      `INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
       VALUES ($1,$2,$3,4,'action_completed','succeeded',$4::jsonb,now())`, [randomUUID(), PERSONAL, id, JSON.stringify({
        action_id: PERSONAL_ACCOUNT_READ_ACTION, instructed_by_user_id: "owner",
        account_read: { kind: "notes_search", q: "Venue" }, model_delivery: { delivered: true, count: 0, withheld: 0 },
      })]);
    const at = (value: unknown, processed?: unknown) => ({ personal_model_context_notes_search_isolated: value,
      ...(processed !== undefined && { personal_model_context_notes_search_processed: processed }) });
    // Each start, whether it isolates, and the range the Session holds once a change processed it.
    const marks: Array<[string, Record<string, unknown>, boolean, Record<string, number>]> = [
      ["the first isolation's true", at(true), true, { [id]: 4 }],
      ["the build before's 2, keeping no range", at(2), true, { [id]: 4 }],
      ["a bare interim version", at(3), true, { [id]: 4 }],
      ["the interim form with no range", at({ version: 3 }), true, { [id]: 4 }],
      ["a string version", at({ version: "3", through: { [id]: 4 } }), true, { [id]: 4 }],
      ["an earlier version with a range", at({ version: 2, through: { [id]: 4 } }), true, { [id]: 4 }],
      ["the interim form with a range in another form", at({ version: 3, through: [[id, 4]] }), true, { [id]: 4 }],
      ["the interim form short of the receipt", at({ version: 3, through: { [id]: 3 } }), true, { [id]: 4 }],
      // A range counts only beside the JSON number 2.
      ["a range beside true", at(true, { [id]: 4 }), true, { [id]: 4 }],
      ["a range beside the string \"2\"", at("2", { [id]: 4 }), true, { [id]: 4 }],
      ["a range with no mark", { personal_model_context_notes_search_processed: { [id]: 4 } }, true, { [id]: 4 }],
      ["a range in another form", at(2, [[id, 4]]), true, { [id]: 4 }],
      ["a string index", at(2, { [id]: "4" }), true, { [id]: 4 }],
      ["a negative index", at(2, { [id]: -1 }), true, { [id]: 4 }],
      ["a fractional index", at(2, { [id]: 4.5 }), true, { [id]: 4 }],
      ["a range short of the receipt", at(2, { [id]: 3 }), true, { [id]: 4 }],
      ["a range naming another Run", at(2, { other: 9 }), true, { other: 9, [id]: 4 }],
      ["the current mark covering it", at(2, { [id]: 4 }), false, { [id]: 4 }],
      ["the current mark past it", at(2, { [id]: 7, other: 2 }), false, { [id]: 7, other: 2 }],
      // The interim form's range was written with an isolation covering it: kept, and moved to the current form.
      ["the interim form covering it", at({ version: 3, through: { [id]: 4 } }), false, { [id]: 4 }],
      ["the interim form beside a current range", at({ version: 3, through: { [id]: 4 } }, { other: 2 }), false, { [id]: 4, other: 2 }],
    ];
    for (const [label, start, isolates, range] of marks) {
      const before = { wechat_personal: true, personal_web_retrieval: true, ...CURRENT, personal_model_context_legacy: true,
        ...start, personal_model_context_verified_launches: [launchOf("run-verified")],
        personal_model_context_sources: [], personal_model_context_runs: {} };
      await setMeta(before);
      expect((await filter()).unattributed, label).toBe(isolates ? "all" : null);
      expect(await personalContextHoldsOtherSpaces(db.pool, next), label).toBe(isolates);
      expect(await withQueryableTransaction(db.pool, tx => personalResumeStale(tx, next, { lock: true })), label).toBe(isolates);
      expect(await meta(), label).toEqual(before);
      await clearRetainedContext(db.pool, SESSION);
      expect(await mark(), label).toEqual(isolated(range));
      expect((await meta()).personal_model_context_verified_launches, label).toEqual(isolates ? [] : [launchOf("run-verified")]);
      expect(historyRecordWithheld(await filter(), written("run-verified")), label).toBe(isolates);
      // Processed: a later write does not isolate it again.
      await adoptLaunchContext(db.pool, personalRun("run-clean"), { launchId: launchOf("run-clean"), resumed: false, retainedSession: false });
      await clearRetainedContext(db.pool, SESSION);
      expect(await mark(), label).toEqual(isolated(range));
      expect(historyRecordWithheld(await filter(), written("run-clean")), label).toBe(false);
    }
  });
});
