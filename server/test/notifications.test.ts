import { describe, it, expect, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildModuleServer } from "./support/moduleServer.js";
import { ILinkClient, ILINK_ORIGIN } from "../src/modules/notifications/ilink.js";
import { notificationsModule } from "../src/modules/notifications/routeModule.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests, __setAuthRepositoryForTests } from "../src/modules/auth/identity.js";
import { deniedAuthRepository } from "./support/routeFakes.js";

let app: FastifyInstance;

afterEach(async () => {
  __setAuthIdentityForTests(null);
  __setAuthRepositoryForTests(null);
  await app?.close();
});

describe("notification webhook egress", () => {
  it("requires authentication for webhook policy", async () => {
    __setAuthRepositoryForTests(deniedAuthRepository());
    app = buildModuleServer(loadConfig({}), [notificationsModule]);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/server/notifications/webhooks/policy",
    });
    expect(res.statusCode).toBe(401);
  });

  it("exposes webhook egress policy state", async () => {
    __setAuthIdentityForTests({ spaceId: "space-1", userId: "user-1" });
    app = buildModuleServer(loadConfig({}), [notificationsModule]);
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/server/notifications/webhooks/policy",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      enabled: false,
      allowed_targets: 0,
      supported_event_types: ["proposal.pending"],
      max_payload_bytes: 65536,
    });
  });

  // Dispatch is `notification.webhook.dispatch` (a system command): refusal, the loopback send,
  // payload redaction and the unconfirmed-send rule run on real PostgreSQL in
  // `settingsOperationsDb.test.ts`.
});

describe("WeChat message identifiers", () => {
  it("keeps adjacent uint64 IDs distinct and normalizes quoted and numeric forms", async () => {
    const message = (id: string, state: number) => `{
      "message_id":${id},"from_user_id":"bound","message_type":1,"message_state":${state},
      "context_token":"token","item_list":[{"type":1,"text_item":{"text":"hello"}}]
    }`;
    const client = new ILinkClient(async () => new Response(`{"msgs":[
      ${message("18446744073709551614", 0)},
      ${message("18446744073709551615", 2)},
      ${message('"18446744073709551615"', 2)}
    ]}`));
    const result = await client.receive({ origin: ILINK_ORIGIN, token: "test", recipient: "bound" });
    expect(result.texts.map(text => text.id)).toEqual([
      "18446744073709551614", "18446744073709551615", "18446744073709551615",
    ]);
  });
});

it("treats the iLink long-poll deadline as idle without swallowing a transport failure", async () => {
  const secret = { origin: ILINK_ORIGIN, token: "test", recipient: "bound", cursor: "saved-cursor" };
  const client = new ILinkClient(async (_url, init) => {
    init?.signal?.throwIfAborted();
    throw new Error("network failure");
  });
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(
    AbortSignal.abort(new DOMException("test deadline", "TimeoutError")),
  );
  try {
    await expect(client.receive(secret)).resolves.toEqual({ next: secret, texts: [] });
    await expect(client.receive(secret)).rejects.toThrow("WeChat iLink request failed");
  } finally {
    deadline.mockRestore();
  }
});
