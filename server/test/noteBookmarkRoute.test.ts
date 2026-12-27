import { afterEach, expect, it, vi } from "vitest";
import { guardedFetch } from "@rainver/outbound-guard";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { registerNoteBookmarkRoute } from "../src/modules/knowledge/noteBookmarkRoute.js";
import { buildModuleServer } from "./support/moduleServer.js";

type Io = NonNullable<Parameters<typeof registerNoteBookmarkRoute>[2]>;

afterEach(() => { __setAuthIdentityForTests(null); });

it("extracts metadata from an oversized first chunk and reserves a global slot before charging a user", async () => {
  const fetchPage: Io["fetchPage"] = (request, _db, stream) => guardedFetch(request, {
    guard: { pin: async () => [{ address: "93.184.216.34", family: 4 }] },
    fetch: async () => new Response('<head><title>Workshop</title></head>' + 'x'.repeat(256 * 1024), {
      headers: { "content-type": "text/html" },
    }),
  }, stream);
  type Quota = Awaited<ReturnType<Io["reserveQuota"]>>;
  const allowed: Quota = { allowed: true };
  const quota = vi.fn<Io["reserveQuota"]>().mockResolvedValue(allowed);
  const app = buildModuleServer(loadConfig({}), [{ name: "bookmarkTest", registerRoutes: (app, context) => registerNoteBookmarkRoute(app, context, { fetchPage, reserveQuota: quota }) }]);
  const preview = (userId: string) => {
    __setAuthIdentityForTests({ spaceId: "personal", userId });
    return app.inject({ method: "POST",
      url: "/api/v1/knowledge/notes/bookmark-preview", payload: { href: "https://example.test" } });
  };
  try {
    for (let i = 0; i < 59; i++) {
      const result = await preview(`preview-${i}`);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({ title: "Workshop" });
    }
    let complete!: (result: Quota) => void;
    let started!: () => void;
    const reserved = new Promise<void>(resolve => { started = resolve; });
    quota.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; started(); }));
    const last = preview("last");
    await reserved;
    try {
      expect((await preview("blocked")).statusCode).toBe(429);
      expect(quota).toHaveBeenCalledTimes(60);
    } finally { complete(allowed); }
    expect((await last).statusCode).toBe(200);
  } finally { await app.close(); }
});
