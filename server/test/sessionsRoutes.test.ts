import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildModuleServer } from "./support/moduleServer.js";
import { sessionsModule } from "../src/modules/sessions/index.js";
import { loadConfig } from "../src/config.js";
import {
  __setExecutionContextServiceFactoryForTests,
  __setSessionIdentityForTests,
  __setSessionServicesFactoryForTests,
} from "../src/modules/sessions/routes.js";
import { requestGroqTranscription } from "../src/modules/providers/voiceTranscription.js";
import type { PgSessionRepository } from "../src/modules/sessions/repository.js";
import type {
  MessageOut,
  SessionOut,
  SessionPage,
} from "@rainver/protocol";
import { __setContentCreationContextResolverForTests } from "../src/modules/access/creationContext.js";
import { __setAuthRepositoryForTests } from "../src/modules/auth/identity.js";
import { deniedAuthRepository } from "./support/routeFakes.js";

let app: FastifyInstance;

beforeEach(() => {
  __setContentCreationContextResolverForTests(async (_db, input) => ({
    spaceId: input.requestSpaceId,
    projectId: input.projectId ?? null,
    visibility: input.projectId ? "space_shared" : "private",
  }));
});

afterEach(async () => {
  __setSessionIdentityForTests(null);
  __setSessionServicesFactoryForTests(null);
  __setExecutionContextServiceFactoryForTests(null);
  __setContentCreationContextResolverForTests(null);
  await app?.close();
});

function sessionsConfig() {
  return loadConfig({
    SERVER_DATABASE_URL: "postgresql://server@db:5432/rainver",
    SERVER_INTERNAL_TOKEN: "internal-token",
  });
}

type Repo = Pick<
  PgSessionRepository,
  | "listSessions"
  | "getSession"
  | "listMessages"
  | "messageById"
  | "createSession"
  | "addMessage"
  | "reflectSession"
>;

const notCalled = (name: string) => () => {
  throw new Error(`${name} should not run`);
};

/** A repository fake that throws for every method unless overridden. */
function repo(overrides: Partial<Repo>): Repo {
  return {
    listSessions: notCalled("listSessions"),
    getSession: notCalled("getSession"),
    listMessages: notCalled("listMessages"),
    messageById: notCalled("messageById"),
    createSession: notCalled("createSession"),
    addMessage: notCalled("addMessage"),
    reflectSession: notCalled("reflectSession"),
    ...overrides,
  } as Repo;
}

function withRepo(overrides: Partial<Repo>) {
  __setSessionServicesFactoryForTests(() => ({ repository: repo(overrides) }));
}

function session(overrides: Partial<SessionOut> = {}): SessionOut {
  return {
    id: "session-1",
    space_id: "space-1",
    user_id: "user-1",
    project_folder_id: null,
    title: "chat",
    status: "active",
    created_at: "2026-06-14T10:00:00.000Z",
    updated_at: "2026-06-14T10:05:00.000Z",
    ...overrides,
  };
}

function message(overrides: Partial<MessageOut> = {}): MessageOut {
  return {
    id: "message-1",
    session_id: "session-1",
    space_id: "space-1",
    user_id: "user-1",
    role: "user",
    content: "hello",
    metadata_json: null,
    created_at: "2026-06-14T10:01:00.000Z",
    ...overrides,
  };
}

describe("session read routes", () => {
  it("serves the session list from the server read model with space/user scope", async () => {
    __setSessionIdentityForTests({ spaceId: "space-1", userId: "user-1" });
    withRepo({
      async listSessions(_spaceId, _userId, limit, offset) {
        return {
          items: [session({ id: `session-${limit}-${offset}` })],
          total: 1,
          limit,
          offset,
        } satisfies SessionPage;
      },
    });
    app = buildModuleServer(sessionsConfig(), [sessionsModule]);

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/sessions?limit=25&offset=10",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      items: [{ id: "session-25-10" }],
      total: 1,
      limit: 25,
      offset: 10,
    });
  });

  it("serves a visible session detail and 404s an invisible one", async () => {
    __setSessionIdentityForTests({ spaceId: "space-1", userId: "user-1" });
    withRepo({
      async getSession(_spaceId, _userId, sessionId) {
        return sessionId === "session-1" ? session({ id: sessionId }) : null;
      },
    });
    app = buildModuleServer(sessionsConfig(), [sessionsModule]);

    const ok = await app.inject({ method: "GET", url: "/api/v1/sessions/session-1" });
    const missing = await app.inject({ method: "GET", url: "/api/v1/sessions/other" });

    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: "session-1", status: "active" });
    expect(missing.statusCode).toBe(404);
  });

  it("serves messages for a visible session and 404s when not visible", async () => {
    __setSessionIdentityForTests({ spaceId: "space-1", userId: "user-1" });
    withRepo({
      async listMessages(_spaceId, _userId, sessionId, limit, offset) {
        return sessionId === "session-1"
          ? [message({ id: `message-${limit}-${offset}` })]
          : null;
      },
    });
    app = buildModuleServer(sessionsConfig(), [sessionsModule]);

    const ok = await app.inject({
      method: "GET",
      url: "/api/v1/sessions/session-1/messages",
    });
    const missing = await app.inject({
      method: "GET",
      url: "/api/v1/sessions/other/messages",
    });

    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual([message({ id: "message-100-0" })]);
    expect(missing.statusCode).toBe(404);
  });

  it("rejects an out-of-range limit with 422", async () => {
    __setSessionIdentityForTests({ spaceId: "space-1", userId: "user-1" });
    withRepo({});
    app = buildModuleServer(sessionsConfig(), [sessionsModule]);

    const res = await app.inject({ method: "GET", url: "/api/v1/sessions?limit=999" });

    expect(res.statusCode).toBe(422);
  });
});

describe("conversation voice input", () => {
  it("refuses voice availability without a signed-in identity, before reading the setting", async () => {
    __setAuthRepositoryForTests(deniedAuthRepository());
    try {
      app = buildModuleServer(sessionsConfig(), [sessionsModule]);
      const response = await app.inject({ method: "GET", url: "/api/v1/conversation-inputs/voice" });
      expect(response.statusCode).toBe(401);
      expect(response.body).not.toContain("available");
    } finally {
      __setAuthRepositoryForTests(null);
    }
  });

  it("rejects a non-audio upload before lookup or egress", async () => {
    __setSessionIdentityForTests({ spaceId: "space-1", userId: "user-1" });
    app = buildModuleServer(sessionsConfig(), [sessionsModule]);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/conversation-inputs/voice",
      headers: { "content-type": "multipart/form-data; boundary=audio-boundary" },
      payload: "--audio-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.txt\"\r\nContent-Type: text/plain\r\n\r\nsample\r\n--audio-boundary--\r\n",
    });
    expect(response.statusCode).toBe(415);
    expect(response.json()).toEqual({ code: "voice_invalid" });
  });

  it("uses the fixed Groq endpoint and selected model and returns the transcription", async () => {
    const audio = new Blob(["sample"], { type: "audio/webm" });
    const text = await requestGroqTranscription(audio, "webm", "whisper-large-v3-turbo", "test-key", new AbortController().signal, async (url, init) => {
      expect(url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
      expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer test-key" } });
      const form = init?.body as FormData;
      expect(form.get("model")).toBe("whisper-large-v3-turbo");
      expect(form.get("response_format")).toBe("json");
      const file = form.get("file") as File;
      expect(file.name).toBe("recording.webm");
      expect(await file.text()).toBe("sample");
      return Response.json({ text: "  接入 Groq API。 " });
    });
    expect(text).toBe("接入 Groq API。");
  });

  it("does not expose an upstream credential failure body or sign the user out", async () => {
    await expect(requestGroqTranscription(new Blob(["sample"]), "ogg", "whisper-large-v3", "test-key", new AbortController().signal,
      async () => new Response("private upstream details", { status: 401 }),
    )).rejects.toMatchObject({ statusCode: 502, message: "voice_key_rejected" });
  });
});

describe("voice admission", () => {
  it("limits concurrent and recent requests across Spaces", async () => {
    const { createVoiceAdmission } = await import("../src/modules/sessions/voiceAdmission.js");
    let now = 0;
    const admit = createVoiceAdmission(() => now);
    const active = ["a", "b", "c", "d"].map(user => admit(user)!);
    expect(active.every(Boolean)).toBe(true);
    expect(admit("a")).toBeNull();
    expect(admit("e")).toBeNull();
    active.forEach(release => release());
    for (let i = 0; i < 5; i += 1) admit("a")!();
    expect(admit("a")).toBeNull();
    for (let i = 0; i < 7; i += 1) admit(`other-${i}`)!();
    expect(admit("e")).toBeNull();
    now = 60_000;
    expect(admit("a")).toBeTypeOf("function");
  });
});

describe("voice cleanup overlapping transcription", () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };

  it("prepares before the transcript exists and calls the model once with the full transcript", async () => {
    const { overlapVoiceCleanup } = await import("../src/modules/sessions/voiceCleanup.js");
    const prepared = deferred<null | ((text: string, signal: AbortSignal) => Promise<string>)>();
    const prepare = vi.fn((_signal: AbortSignal) => prepared.promise);
    const call = vi.fn(async (text: string) => `${text}。`);
    const cleanup = overlapVoiceCleanup(prepare, new AbortController().signal);
    expect(prepare).toHaveBeenCalledTimes(1);
    prepared.resolve(call);
    expect(await cleanup.polish("完整原文")).toEqual({ text: "完整原文。", outcome: "cleaned" });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0]).toBe("完整原文");
    expect(cleanup.prepareMs).toBeTypeOf("number");
  });

  it("starts the four-second budget with the transcript and spends it on remaining preparation", async () => {
    const { overlapVoiceCleanup } = await import("../src/modules/sessions/voiceCleanup.js");
    vi.useFakeTimers();
    try {
      let prepareSignal: AbortSignal | undefined;
      const prepared = deferred<null | ((text: string, signal: AbortSignal) => Promise<string>)>();
      const cleanup = overlapVoiceCleanup(signal => { prepareSignal = signal; return prepared.promise; }, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(10_000); // a slow transcription does not consume the budget
      expect(prepareSignal?.aborted).toBe(false);
      const result = cleanup.polish("原文");
      await vi.advanceTimersByTimeAsync(3_000);
      let callSignal: AbortSignal | undefined;
      prepared.resolve((_text, signal) => { callSignal = signal; return new Promise(() => {}); });
      await vi.advanceTimersByTimeAsync(999);
      expect(callSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual({ text: "原文", outcome: "timeout_or_cancelled" });
      expect(callSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out unfinished preparation without calling the model", async () => {
    const { overlapVoiceCleanup } = await import("../src/modules/sessions/voiceCleanup.js");
    let prepareSignal: AbortSignal | undefined;
    const call = vi.fn(async () => "整理后");
    const prepared = deferred<typeof call>();
    const cleanup = overlapVoiceCleanup(signal => { prepareSignal = signal; return prepared.promise; }, new AbortController().signal);
    expect(await cleanup.polish("原文", 5)).toEqual({ text: "原文", outcome: "timeout_or_cancelled" });
    expect(prepareSignal?.aborted).toBe(true);
    prepared.resolve(call);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(call).not.toHaveBeenCalled();
  });

  it("cancels preparation after a failed transcription without an unhandled rejection", async () => {
    const { overlapVoiceCleanup } = await import("../src/modules/sessions/voiceCleanup.js");
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      let prepareSignal: AbortSignal | undefined;
      const prepared = deferred<null>();
      const cleanup = overlapVoiceCleanup(signal => { prepareSignal = signal; return prepared.promise; }, new AbortController().signal);
      cleanup.cancel();
      expect(prepareSignal?.aborted).toBe(true);
      prepared.reject(new Error("prepare failed"));
      overlapVoiceCleanup(() => { throw new Error("sync prepare failure"); }, new AbortController().signal).cancel();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("falls back to the transcript for failed, unavailable, skipped and cancelled cleanup", async () => {
    const { overlapVoiceCleanup } = await import("../src/modules/sessions/voiceCleanup.js");
    const live = new AbortController().signal;
    expect(await overlapVoiceCleanup(async () => { throw new Error("db"); }, live).polish("原文"))
      .toEqual({ text: "原文", outcome: "failed" });
    expect(await overlapVoiceCleanup(async () => null, live).polish("原文")).toEqual({ text: "原文", outcome: "unavailable" });
    for (const text of [" ", "字".repeat(1_201)]) {
      let prepareSignal: AbortSignal | undefined;
      const call = vi.fn(async () => "整理后");
      const cleanup = overlapVoiceCleanup(async signal => { prepareSignal = signal; return call; }, live);
      expect(await cleanup.polish(text)).toEqual({ text, outcome: "skipped" });
      expect(prepareSignal?.aborted).toBe(true);
      expect(call).not.toHaveBeenCalled();
    }
    const caller = new AbortController();
    const call = vi.fn(async () => "整理后");
    const cleanup = overlapVoiceCleanup(async () => call, caller.signal);
    caller.abort();
    expect(await cleanup.polish("原文")).toEqual({ text: "原文", outcome: "skipped" });
    expect(call).not.toHaveBeenCalled();
  });
});

describe("voice transcript cleanup deadline", () => {
  it("returns one cleaned result, or the raw transcript for errors and invalid output", async () => {
    const { withVoiceCleanupDeadline } = await import("../src/modules/sessions/voiceCleanup.js");
    const signal = new AbortController().signal;
    expect(await withVoiceCleanupDeadline("原文", signal, async () => " 整理后 ")).toEqual({
      text: "整理后", outcome: "cleaned",
    });
    expect((await withVoiceCleanupDeadline("原文", signal, async () => " ")).text).toBe("原文");
    expect((await withVoiceCleanupDeadline("原文", signal, async () => { throw new Error("provider"); })).text).toBe("原文");
  });

  it("keeps the raw transcript when cleanup loses most of the text, expands it or returns JSON", async () => {
    const { withVoiceCleanupDeadline } = await import("../src/modules/sessions/voiceCleanup.js");
    const transcript = "保留部署顺序、否定和所有数值细节。".repeat(4);
    for (const output of ["好", transcript.repeat(2), JSON.stringify({ transcript }),
      JSON.stringify([transcript]), JSON.stringify(transcript), `整理结果：${JSON.stringify({ transcript })}`, `\`\`\`\n${transcript}\n\`\`\``]) {
      expect(await withVoiceCleanupDeadline(transcript, new AbortController().signal, async () => output))
        .toEqual({ text: transcript, outcome: "unavailable" });
    }
  });

  it.each([100, 1_200])("uses the four-second deadline for %s characters", async length => {
    const { withVoiceCleanupDeadline } = await import("../src/modules/sessions/voiceCleanup.js");
    vi.useFakeTimers();
    try {
      const text = "字".repeat(length);
      const source = new AbortController();
      let signal: AbortSignal | undefined;
      const result = withVoiceCleanupDeadline(text, source.signal, attempt => {
        signal = attempt;
        return new Promise(() => {});
      });
      await vi.advanceTimersByTimeAsync(3_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual({ text, outcome: "timeout_or_cancelled" });
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a delayed cleanup and returns raw text without waiting for late results", async () => {
    const { withVoiceCleanupDeadline } = await import("../src/modules/sessions/voiceCleanup.js");
    const signal = new AbortController().signal;
    let attemptSignal: AbortSignal | undefined;
    let complete!: (value: string) => void;
    const result = await withVoiceCleanupDeadline("原文", signal, attempt => {
      attemptSignal = attempt;
      return new Promise(resolve => { complete = resolve; });
    }, 5);
    expect(result).toEqual({ text: "原文", outcome: "timeout_or_cancelled" });
    expect(attemptSignal?.aborted).toBe(true);
    complete("迟到的整理结果");
    expect(result.text).toBe("原文");
  });
});
