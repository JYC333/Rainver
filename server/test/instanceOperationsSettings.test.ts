import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { updateVoiceTranscriptionSettings } from "../src/modules/settings/voiceTranscription.js";
import { polishVoiceTranscript } from "../src/modules/sessions/voiceCleanup.js";
import { transcribeVoice } from "../src/modules/sessions/voiceInput.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { __setProviderHttpClientForTests } from "../src/modules/providers/invocation/invocation.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { sessionsModule } from "../src/modules/sessions/index.js";
import { systemModule } from "../src/modules/system/index.js";
import {
  __setAuthIdentityForTests,
  __setAuthRepositoryForTests,
  type AuthRepository,
  type CurrentUser,
} from "../src/modules/auth/identity.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { keyed, refused, succeeded } from "./support/systemCommandHarness.js";

const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEMBER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SPACE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const db = useTestDatabase(import.meta.filename);
let app: FastifyInstance | undefined;

function user(id: string, email: string): CurrentUser {
  return { id, email, display_name: id, avatar_url: null, is_instance_admin: false, created_at: new Date().toISOString(), default_space_id: null, last_login_at: null };
}

beforeAll(async () => {
  if (!db.available) return;
  app = buildModuleServer(loadConfig({
    SERVER_DATABASE_URL: db.connectionUri,
    // The keyed request fingerprint reads the instance key from here; never a real instance home.
    RAINVER_HOME: mkdtempSync(join(tmpdir(), "rainver-instance-settings-")),
    INSTANCE_ADMIN_EMAIL: "admin@example.test",
    BACKUP_ENABLED: "true",
  }), [systemModule, sessionsModule]);
});

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["operation_idempotency", "policy_decision_records", "settings", "space_memberships", "spaces", "users"], { cascade: true });
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO users (id,email,display_name,status,created_at,updated_at, registration_source) VALUES
      ($1,'admin@example.test','Admin','active',$3,$3, 'system'),
      ($2,'member@example.test','Member','active',$3,$3, 'system')`,
    [ADMIN, MEMBER, now],
  );
  // Settings commands are admitted for an active member of the request Space.
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Main','team',$2,$2)`, [SPACE, now]);
  await db.pool.query(
    `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES (gen_random_uuid(),$1,$2,'owner','active',$4,$4),(gen_random_uuid(),$1,$3,'member','active',$4,$4)`,
    [SPACE, ADMIN, MEMBER, now],
  );
  const users: Record<string, CurrentUser> = {
    [ADMIN]: user(ADMIN, "admin@example.test"),
    [MEMBER]: user(MEMBER, "member@example.test"),
  };
  __setAuthRepositoryForTests({
    async getCurrentUser() { return users[ADMIN]!; },
  } as unknown as AuthRepository);
});

afterEach(() => {
  __setAuthIdentityForTests(null);
  __setAuthRepositoryForTests(null);
});

afterAll(async () => {
  await app?.close();
});

describe("instance operations settings", () => {
  it("keeps the shared voice key write-only and gates availability for ordinary members", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    const settingsUrl = "/api/v1/system/instance-settings";
    const voiceUrl = "/api/v1/conversation-inputs/voice";
    const put = (payload: Record<string, unknown>, key: string) =>
      keyed(app!, { method: "PUT", url: settingsUrl, payload }, key);
    const available = async () => (await app!.inject({ method: "GET", url: voiceUrl })).json();
    const secret = "test-groq-api-key";
    __setAuthIdentityForTests({ userId: MEMBER, spaceId: SPACE } as never);
    expect(await available()).toEqual({ available: false });
    expect(refused(await put({ voice_transcription_api_key: secret }, "voice-member"), 404)).toBe("operation_not_found");

    __setAuthIdentityForTests({ userId: ADMIN, spaceId: SPACE } as never);
    expect((await put({ voice_transcription_enabled: true }, "voice-no-key")).statusCode).toBe(422);
    const payload = { voice_transcription_enabled: true, voice_transcription_api_key: secret };
    const saved = await put(payload, "voice-enable");
    expect(succeeded(saved)).toMatchObject({ voice_transcription: { enabled: true, has_api_key: true } });
    expect(saved.body).not.toContain(secret);
    expect((await put(payload, "voice-enable")).body).not.toContain(secret);
    const { rows } = await db.pool.query("SELECT settings_json FROM settings WHERE settings_key = 'system.voice_transcription'");
    expect(rows).toHaveLength(1);
    expect(rows[0].settings_json.secret_ref).toMatch(/^model_provider_api_key:v1:/);
    expect(JSON.stringify(rows)).not.toContain(secret);

    expect(succeeded(saved)).toMatchObject({
      voice_transcription: { provider: "groq", model: "whisper-large-v3" },
    });
    await db.pool.query("UPDATE settings SET settings_json = settings_json - 'provider' - 'model' WHERE settings_key = 'system.voice_transcription'");
    expect((await app.inject({ method: "GET", url: settingsUrl })).json()).toMatchObject({
      voice_transcription: { enabled: true, provider: "groq", model: "whisper-large-v3", has_api_key: true },
    });
    expect((await put({ voice_transcription_provider: "unregistered" }, "voice-unknown-provider")).statusCode).toBe(422);
    expect((await put({ voice_transcription_model: "not-supported" }, "voice-unknown-model")).statusCode).toBe(422);
    expect(succeeded(await put({ voice_transcription_model: "whisper-large-v3-turbo" }, "voice-switch-model"))).toMatchObject({
      voice_transcription: { enabled: true, provider: "groq", model: "whisper-large-v3-turbo", has_api_key: true },
    });
    expect((await put({ voice_transcription_cleanup_enabled: true }, "voice-cleanup-no-model")).statusCode).toBe(422);
    const switched = await db.pool.query("SELECT settings_json FROM settings WHERE settings_key = 'system.voice_transcription'");
    expect(switched.rows[0].settings_json.secret_ref).toBe(rows[0].settings_json.secret_ref);

    __setAuthIdentityForTests({ userId: MEMBER, spaceId: SPACE } as never);
    expect(await available()).toEqual({ available: true });
    __setAuthIdentityForTests({ userId: ADMIN, spaceId: SPACE } as never);
    expect(succeeded(await put({ voice_transcription_enabled: false }, "voice-disable"))).toMatchObject({
      voice_transcription: { enabled: false, has_api_key: true },
    });
    __setAuthIdentityForTests({ userId: MEMBER, spaceId: SPACE } as never);
    expect(await available()).toEqual({ available: false });
  });

  it("shares only JSON-delimited transcript data with an allowed text provider", async ctx => {
    if (!db.available) return ctx.skip();
    const config = loadConfig({
      SERVER_DATABASE_URL: db.connectionUri,
      INSTANCE_ADMIN_EMAIL: "admin@example.test",
      RAINVER_HOME: mkdtempSync(join(tmpdir(), "rainver-voice-cleanup-")),
    });
    await syncBuiltinPrompts(db.pool, config.catalogRoot, ["system.voice.transcript_cleanup"]);
    const home = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    await db.pool.query("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Personal', 'personal', now(), now())", [home]);
    await db.pool.query("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES (gen_random_uuid(), $1, $2, 'owner', 'active', now(), now())", [home, ADMIN]);
    const store = resolveProviderCommandStore(config);
    const provider = await store.createProvider(home, ADMIN, {
      name: "Voice cleanup test", provider_type: "openai", base_url: "https://api.openai.com/v1",
      default_model: "gpt-4o-mini", api_key: "test-key",
    }) as { id: string };
    const selection = { provider_id: provider.id, model: "gpt-4o-mini" };
    const save = (userId: string, patch: Parameters<typeof updateVoiceTranscriptionSettings>[3]) =>
      updateVoiceTranscriptionSettings(db.pool, config, userId, patch);
    await expect(save(MEMBER, { cleanupSelection: selection })).rejects.toMatchObject({ statusCode: 422 });
    await expect(save(ADMIN, { cleanupSelection: { ...selection, model: "unknown" } })).rejects.toMatchObject({ statusCode: 422 });
    await save(ADMIN, { enabled: true, apiKey: "asr-key", cleanupEnabled: true, cleanupSelection: selection });
    await expect(store.getInvocationTarget(SPACE, provider.id, MEMBER)).rejects.toThrow();

    const sent: unknown[] = [];
    __setProviderHttpClientForTests({ fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response("unavailable", { status: 503 });
    } });
    const raw = '我说的是运行时，不是 ACP。 "保留引号"';
    const polish = (text: string) => polishVoiceTranscript(config, { spaceId: SPACE, userId: MEMBER }, text, new AbortController().signal);
    try {
      const long = raw.repeat(100);
      expect(await polish(long)).toEqual({ text: long, outcome: "skipped" });
      await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: false });
      expect(await polish(raw)).toEqual({ text: raw, outcome: "unavailable" });
      expect(sent).toHaveLength(0);
      await updateSpaceRetrievalSettings(db.pool, SPACE, { external_egress_enabled: true });
      expect(await polish(raw)).toEqual({ text: raw, outcome: "failed" });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ messages: [
        { role: "system", content: expect.stringContaining("Lightly edit the speech transcript") },
        { role: "user", content: JSON.stringify({ transcript: raw }) },
      ] });
      const { messages } = sent[0] as { messages: Array<{ content: string }> };
      expect(messages[0]?.content).not.toContain(raw);

      // Preparation overlaps the stubbed Groq request; the cleanup model is called once, with the full transcript.
      const groq: Array<(value: Response) => void> = [];
      vi.stubGlobal("fetch", async () => new Promise<Response>(resolve => groq.push(resolve)));
      const transcribe = () => transcribeVoice(config, { spaceId: SPACE, userId: MEMBER }, new Blob(["audio"]), "webm", new AbortController().signal);
      const transcribed = transcribe();
      await vi.waitFor(() => expect(groq).toHaveLength(1));
      expect(sent).toHaveLength(1);
      groq[0]!(Response.json({ text: raw }));
      expect(await transcribed).toMatchObject({ text: raw, outcome: "failed", transcriptLength: raw.length });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ messages: [expect.anything(), { role: "user", content: JSON.stringify({ transcript: raw }) }] });
      // A failed transcription never reaches the cleanup model.
      const failed = transcribe();
      await vi.waitFor(() => expect(groq).toHaveLength(2));
      groq[1]!(new Response("upstream", { status: 500 }));
      await expect(failed).rejects.toMatchObject({ statusCode: 502, message: "voice_failed" });
      // Disabling cleanup while the transcript is pending is honoured before sending.
      const changed = transcribe();
      await vi.waitFor(() => expect(groq).toHaveLength(3));
      await save(ADMIN, { cleanupEnabled: false });
      groq[2]!(Response.json({ text: raw }));
      expect((await changed).text).toBe(raw);
      expect(sent).toHaveLength(2);
      vi.unstubAllGlobals();
      await save(ADMIN, { cleanupEnabled: true });
      await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1", [provider.id]);
      expect(await polish(raw)).toEqual({ text: raw, outcome: "unavailable" });
      expect(sent).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      __setProviderHttpClientForTests(null);
    }
  });

  it("allows only the instance admin to read and update persisted runtime policy", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthIdentityForTests({ userId: MEMBER, spaceId: SPACE } as never);
    expect((await app.inject({ method: "GET", url: "/api/v1/system/instance-settings" })).statusCode).toBe(403);

    __setAuthIdentityForTests({ userId: ADMIN, spaceId: SPACE } as never);
    const initial = await app.inject({ method: "GET", url: "/api/v1/system/instance-settings" });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      backup_service_enabled: true,
      backup_interval_hours: 24,
      backup_retention_count: 7,
      content_access_log_retention_enabled: true,
      content_access_log_retention_days: 90,
      managed_host_egress_mode: "direct",
      managed_host_proxy_url: null,
      managed_host_no_proxy: null,
      updated_at: null,
    });

    // `system.instance_settings.update`: the member is not told it exists.
    __setAuthIdentityForTests({ userId: MEMBER, spaceId: SPACE } as never);
    expect(refused(await keyed(app, { method: "PUT", url: "/api/v1/system/instance-settings", payload: { backup_interval_hours: 12 } }), 404)).toBe("operation_not_found");
    __setAuthIdentityForTests({ userId: ADMIN, spaceId: SPACE } as never);
    const key = "instance-settings-1";
    const savedResponse = await keyed(app, {
      method: "PUT",
      url: "/api/v1/system/instance-settings",
      payload: {
        backup_interval_hours: 12,
        backup_retention_count: 14,
        backup_include_logs: true,
        backup_on_startup: false,
        content_access_log_retention_enabled: false,
        content_access_log_retention_days: 365,
        managed_host_egress_mode: "system_tun",
      },
    }, key);
    const saved = succeeded<Record<string, unknown>>(savedResponse);
    expect(saved).toMatchObject({
      backup_interval_hours: 12,
      backup_retention_count: 14,
      backup_include_logs: true,
      backup_on_startup: false,
      content_access_log_retention_enabled: false,
      content_access_log_retention_days: 365,
      managed_host_egress_mode: "system_tun",
      managed_host_proxy_url: null,
    });
    expect(saved.updated_at).toBeTruthy();
    // The same key replays the recorded result; a different body under it is refused.
    const replay = await keyed(app, { method: "PUT", url: "/api/v1/system/instance-settings", payload: {
      backup_interval_hours: 12, backup_retention_count: 14, backup_include_logs: true, backup_on_startup: false,
      content_access_log_retention_enabled: false, content_access_log_retention_days: 365, managed_host_egress_mode: "system_tun",
    } }, key);
    expect(succeeded(replay)).toEqual(saved);
    expect(refused(await keyed(app, { method: "PUT", url: "/api/v1/system/instance-settings", payload: { backup_interval_hours: 6 } }, key), 422)).toBe("idempotency_key_reused");
    // Demoted, the admin no longer receives the recorded result.
    await db.pool.query(`UPDATE users SET email='former-admin@example.test' WHERE id=$1`, [ADMIN]);
    expect(refused(await keyed(app, { method: "PUT", url: "/api/v1/system/instance-settings", payload: {
      backup_interval_hours: 12, backup_retention_count: 14, backup_include_logs: true, backup_on_startup: false,
      content_access_log_retention_enabled: false, content_access_log_retention_days: 365, managed_host_egress_mode: "system_tun",
    } }, key), 404)).toBe("operation_not_found");

    const row = await db.pool.query<{ settings_key: string; updated_by_user_id: string }>(
      `SELECT settings_key,updated_by_user_id FROM settings WHERE scope_type='instance' AND scope_id='instance'`,
    );
    expect(row.rows).toEqual([{ settings_key: "system.instance_operations", updated_by_user_id: ADMIN }]);
  });

  it("rejects invalid retention and schedule values", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthIdentityForTests({ userId: ADMIN, spaceId: SPACE } as never);
    const response = await keyed(app, { method: "PUT", url: "/api/v1/system/instance-settings", payload: { backup_interval_hours: 0 } });
    expect(refused(response, 422)).toBe("operation_invalid_input");
  });

  it("validates and normalizes the built-in Host route", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthIdentityForTests({ userId: ADMIN, spaceId: SPACE } as never);

    const missing = await keyed(app, {
      method: "PUT",
      url: "/api/v1/system/instance-settings",
      payload: { managed_host_egress_mode: "http_proxy" },
    });
    expect(missing.statusCode).toBe(422);

    const credentials = await keyed(app, {
      method: "PUT",
      url: "/api/v1/system/instance-settings",
      payload: {
        managed_host_egress_mode: "http_proxy",
        managed_host_proxy_url: "http://user:secret@proxy.example:7890",
      },
    });
    expect(credentials.statusCode).toBe(422);
    expect(credentials.body).not.toContain("secret");
    // A refused proxy URL with credentials leaves nothing derived from it alone: the stored
    // fingerprint covers a keyed digest, and the refusal body does not echo it.
    const stored = await db.pool.query(`SELECT fingerprint, result_json::text AS body FROM operation_idempotency WHERE operation_id='system.instance_settings.update'`);
    expect(JSON.stringify(stored.rows)).not.toContain("user:secret");

    const saved = await keyed(app, {
      method: "PUT",
      url: "/api/v1/system/instance-settings",
      payload: {
        managed_host_egress_mode: "http_proxy",
        managed_host_proxy_url: "http://proxy.example:7890",
        managed_host_no_proxy: " .internal.example ",
      },
    });
    expect(succeeded(saved)).toMatchObject({
      managed_host_egress_mode: "http_proxy",
      managed_host_proxy_url: "http://proxy.example:7890",
      managed_host_no_proxy: ".internal.example",
    });
  });
});
