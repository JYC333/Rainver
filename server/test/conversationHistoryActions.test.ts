import { beforeEach, describe, expect, it } from "vitest";
import { outputRef } from "../src/modules/hosts/runOutputDelivery.js";
import { ConversationHistoryService } from "../src/modules/sessions/conversationHistorySystemActionExecutors.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedConversationMessages, seedRun, seedServerHost } from "./support/domainSeeds.js";

const db = useTestDatabase(import.meta.filename, { max: 2 });

describe("conversation.search / conversation.read (real PostgreSQL)", () => {
  beforeEach(async () => {
    if (!db.available) return;
    await resetTables(db.pool, ["spaces", "users"], { cascade: true });
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ('user-1', 'Owner', 'active', now(), now(), 'owner@test.invalid', 'system')`,
    );
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
       VALUES ('space-1', 'Space', 'personal', 'user-1', now(), now())`,
    );
    await db.pool.query(
      `INSERT INTO sessions (id, space_id, user_id, agent_id, title, status, created_at, updated_at)
       VALUES ('session-1', 'space-1', 'user-1', NULL, 'Thread', 'active', now(), now()),
              ('session-2', 'space-1', 'user-1', NULL, 'Other', 'active', now(), now())`,
    );
    await seedConversationMessages(db.pool, {
      space: "space-1",
      session: "session-1",
      messages: [
        { id: "m-1", role: "user", content: "Please rename the lexer module to tokenizer.", userId: "user-1", createdAt: "2026-10-01T10:00:00.000Z" },
        { id: "m-2", role: "assistant", content: "Renamed src/lexer.ts to src/tokenizer.ts and updated the imports.", createdAt: "2026-10-01T10:06:00.123400Z" },
        { id: "m-3", role: "user", content: "Now the tests.", userId: "user-1", createdAt: "2026-10-02T09:00:00.000Z" },
      ],
    });
    await seedConversationMessages(db.pool, {
      space: "space-1",
      session: "session-2",
      messages: [{ id: "m-other", role: "user", content: "The tokenizer in another conversation.", userId: "user-1" }],
    });
  });

  it("finds matches only in its own conversation, newest first, with bounded excerpts", async (ctx) => {
    if (!db.available) return ctx.skip();
    const service = new ConversationHistoryService(db.pool);
    const found = await service.search({ spaceId: "space-1", sessionId: "session-1", request: { query: "tokenizer", max_results: 20 } });
    expect(found.truncated).toBe(false);
    expect(found.hits.map((hit) => hit.id)).toEqual(["m-2", "m-1"]);
    expect(found.hits[0]).toMatchObject({ kind: "message", role: "assistant" });
    expect(found.hits[0]!.excerpt).toContain("src/tokenizer.ts");
    // A LIKE wildcard in the query is a character to find, not a pattern.
    const literal = await service.search({ spaceId: "space-1", sessionId: "session-1", request: { query: "%", max_results: 20 } });
    expect(literal.hits).toHaveLength(0);
    const windowed = await service.search({
      spaceId: "space-1", sessionId: "session-1",
      request: { query: "the", since: "2026-10-02", until: "2026-10-02", max_results: 20 },
    });
    expect(windowed.hits.map((hit) => hit.id)).toEqual(["m-3"]);
  });

  it("leaves withheld replies out before the limit, so newer withheld replies never hide an older visible match", async (ctx) => {
    if (!db.available) return ctx.skip();
    for (const index of [1, 2, 3]) {
      await seedRun(db.pool, { id: `run-w${index}`, space: "space-1", owner: "user-1", agent: "agent-1", version: "version-1", existingAgent: index > 1 });
    }
    await seedConversationMessages(db.pool, {
      space: "space-1", session: "session-1",
      // Each reply names its producing launch by digest (`output_ref`), as the finalizer saves it.
      messages: [1, 2, 3].map(index => ({ id: `m-w${index}`, role: "assistant", runId: `run-w${index}`, content: `Withheld tokenizer reply ${index}.`,
        createdAt: `2026-10-03T0${index}:00:00.000Z`, metadata: { output_ref: outputRef(`launch-w${index}`) } })),
    });
    const service = new ConversationHistoryService(db.pool);
    const search = (personal: Parameters<ConversationHistoryService["search"]>[0]["personal"], maxResults = 2) =>
      service.search({ spaceId: "space-1", sessionId: "session-1", request: { query: "tokenizer", max_results: maxResults }, personal });
    // Unfiltered, the three newer replies fill the page.
    expect((await search(null)).hits.map(hit => hit.id)).toEqual(["m-w3", "m-w2"]);
    // Withheld by Run: the older matches still fill the page; nothing hidden is reported as more.
    const byRun = await search({ runs: new Set(["run-w1", "run-w2", "run-w3"]), personalRuns: new Set(), unattributed: null, verified: null, personalSources: new Map(), destination: null });
    expect(byRun).toMatchObject({ hits: [{ id: "m-2" }, { id: "m-1" }], truncated: false, runIds: [null, null] });
    expect((await search({ runs: new Set(["run-w1", "run-w2", "run-w3"]), personalRuns: new Set(), unattributed: null, verified: null, personalSources: new Map(), destination: null }, 1))).toMatchObject({ hits: [{ id: "m-2" }], truncated: true });
    // Only verified launches' replies: the others, and a reply naming no launch, stay out whatever their time;
    // the person's own messages always stay.
    const verified = await search({ runs: new Set(), personalRuns: new Set(), unattributed: null, verified: new Set(["launch-w2", "launch-w3"]), personalSources: new Map(), destination: null }, 20);
    expect(verified.hits.map(hit => hit.id)).toEqual(["m-w3", "m-w2", "m-1"]);
    // A Run id is not a launch: verifying it releases nothing of its replies.
    expect((await search({ runs: new Set(), personalRuns: new Set(), unattributed: null, verified: new Set(["run-w2", "run-w3"]), personalSources: new Map(), destination: null }, 20)).hits.map(hit => hit.id)).toEqual(["m-1"]);
    const all = await search({ runs: new Set(), personalRuns: new Set(), unattributed: "all", verified: null, personalSources: new Map(), destination: null }, 20);
    expect(all.hits.map(hit => hit.id)).toEqual(["m-1"]);
  });

  it("finds tool results and returns an excerpt from the matching field", async (ctx) => {
    if (!db.available) return ctx.skip();
    await seedRun(db.pool, { id: "run-1", space: "space-1", owner: "user-1", agent: "agent-1", version: "version-1" });
    await seedServerHost(db.pool, { id: "host-1" });
    await db.pool.query(
      `INSERT INTO host_threads (id, space_id, execution_host_id, workspace_mode, session_id,
                                  agent_id, container_kind, runtime_key, created_by_user_id, created_at, updated_at)
       VALUES ('thread-1', 'space-1', 'host-1', 'managed', 'session-1',
               'agent-1', 'conversation', 'claude_code', 'user-1', now(), now())`,
    );
    await db.pool.query(
      `INSERT INTO host_thread_events (id, host_task_thread_id, run_id, event_index, event_type,
                                       tool_input_summary, tool_result_summary, created_at)
       VALUES ('event-1', 'thread-1', 'run-1', 0, 'tool_activity_finished',
               'Ran the tests', 'Result: tokenizer parser mismatch', '2026-10-01T10:06:00.123456Z')`,
    );
    const service = new ConversationHistoryService(db.pool);
    const search = (query: string, bounds: { since?: string; until?: string } = {}) =>
      service.search({ spaceId: "space-1", sessionId: "session-1", request: { query, ...bounds, max_results: 20 } });
    expect((await search("parser mismatch")).hits).toEqual([
      expect.objectContaining({ id: "event-1", kind: "agent_event", excerpt: "Result: tokenizer parser mismatch" }),
    ]);
    const combined = await search("tokenizer");
    expect(combined.hits.map((hit) => hit.id)).toEqual(["event-1", "m-2", "m-1"]);
    expect(combined.hits[1]!.at).toBe("2026-10-01T10:06:00.123400Z");
    const at = (await search("parser mismatch")).hits[0]!.at;
    expect(at).toBe("2026-10-01T10:06:00.123456Z");
    expect((await search("parser mismatch", { until: at })).hits.map((hit) => hit.id)).toEqual(["event-1"]);
    expect((await search("tokenizer", { until: combined.hits[1]!.at })).hits.map((hit) => hit.id))
      .toEqual(["m-2", "m-1"]);
    expect((await search("tokenizer", { since: at })).hits.map((hit) => hit.id)).toEqual(["event-1"]);
    expect((await search("Ran the tests")).hits).toEqual([
      expect.objectContaining({ id: "event-1", kind: "agent_event", excerpt: "Ran the tests" }),
    ]);
  });

  it("reads whole messages by id or window and says when it stopped", async (ctx) => {
    if (!db.available) return ctx.skip();
    const service = new ConversationHistoryService(db.pool);
    const byId = await service.read({ spaceId: "space-1", sessionId: "session-1", request: { message_ids: ["m-2", "m-other"], max_messages: 20 } });
    expect(byId.messages.map((message) => message.id)).toEqual(["m-2"]);
    expect(byId.messages[0]!.at).toBe("2026-10-01T10:06:00.123400Z");
    expect(byId.messages[0]!.content).toContain("updated the imports");
    const wholeDay = await service.read({
      spaceId: "space-1", sessionId: "session-1",
      request: { since: "2026-10-01", until: "2026-10-01", max_messages: 20 },
    });
    expect(wholeDay.messages.map((message) => message.id)).toEqual(["m-1", "m-2"]);
    const window = await service.read({
      spaceId: "space-1", sessionId: "session-1",
      request: { since: "2026-10-01T00:00:00.000Z", until: "2026-10-01T23:59:59.000Z", max_messages: 1 },
    });
    expect(window.messages.map((message) => message.id)).toEqual(["m-1"]);
    expect(window.truncated).toBe(true);
    await expect(service.read({ spaceId: "space-1", sessionId: "session-1", request: { max_messages: 20 } }))
      .rejects.toMatchObject({ statusCode: 422 });
  });
});
