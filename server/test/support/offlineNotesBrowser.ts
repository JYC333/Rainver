import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { FastifyInstance } from "fastify";
import { expect } from "vitest";
import { randomUUID } from "node:crypto";

const web = resolve("../apps/web");
const webRequire = createRequire(resolve(web, "package.json"));
type Page = import("../../../apps/web/node_modules/playwright-core/index.js").Page;

export async function offlineBrowser(app: FastifyInstance, account: string, space: string) {
  const { chromium }: typeof import("../../../apps/web/node_modules/playwright-core/index.js") =
    webRequire("playwright-core");
  const { createServer } = await import(pathToFileURL(webRequire.resolve("vite")).href);
  const target = await app.listen({ host: "127.0.0.1", port: 0 });
  const vite = await createServer({
    root: web,
    cacheDir: "node_modules/.vite-offline-notes",
    configFile: false,
    server: {
      host: "127.0.0.1",
      port: 0,
      proxy: { "/api": { target, headers: { origin: "http://localhost:5173" } } },
    },
    optimizeDeps: {
      entries: ["src/modules/knowledge/offline/engine.ts"],
      exclude: ["@sqlite.org/sqlite-wasm"],
    },
  });
  await vite.listen();
  const browser = await chromium.launch();
  const scope = { account, space, instance: "test" };
  const id = randomUUID();
  async function open(page: Page) {
    await page.route("**/empty", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>test</title>" }),
    );
    await page.goto(vite.resolvedUrls.local[0] + "empty");
    await page.evaluate(
      `import("/src/modules/knowledge/offline/engine.ts").then(m=>{window.engine=new m.OfflineNotes(${JSON.stringify(scope)})})`,
    );
    return page;
  }
  const sync = (page: Page) => page.evaluate(() => (globalThis as any).engine.sync());
  const read = (page: Page) => page.evaluate((id) => (globalThis as any).engine.get(id), id);
  const edit = (page: Page, index: number, text: string) =>
    page.evaluate(
      async ({ id, index, text }) => {
        const e = (globalThis as any).engine;
        const { revision, value } = await e.get(id);
        const body = value.server.detail.content_json;
        body.content[index].content[0].text = text;
        return e.enqueue(id, revision, { kind: "edit", body });
      },
      { id, index, text },
    );
  try {
    const a = await open(await (await browser.newContext()).newPage());
    const b = await open(await (await browser.newContext()).newPage());
    await a.evaluate(
      (id) =>
        (globalThis as any).engine.enqueue(id, null, {
          kind: "create",
          title: "browser",
          body: {
            type: "doc",
            content: ["30", "other"].map((text, i) => ({
              type: "paragraph",
              attrs: { blockId: String(i) },
              content: [{ type: "text", text }],
            })),
          },
        }),
      id,
    );
    const tab = await open(await a.context().newPage());
    expect((await read(tab)).value.queue).toHaveLength(1);
    const partition = await tab.evaluate(
      async ({ scope, id }) => {
        const e = (globalThis as any).engine;
        const isolated = new e.constructor({ ...scope, account: crypto.randomUUID() });
        try {
          return await isolated.get(id);
        } finally {
          isolated.close();
        }
      },
      { scope, id },
    );
    expect(partition).toBeNull();
    const revision = (await read(a)).revision;
    const rename = (page: Page, title: string) =>
      page.evaluate(
        ({ id, revision, title }) =>
          (globalThis as any).engine.enqueue(id, revision, { kind: "rename", title }),
        { id, revision, title },
      );
    const race = await Promise.allSettled([rename(a, "first"), rename(tab, "second")]);
    expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await read(tab)).value.queue).toHaveLength(2);
    await a.close();
    await sync(tab);
    await sync(b);
    const initialVersion = (await read(tab)).value.server.base.version;
    await tab.context().setOffline(true);
    await edit(tab, 0, "50");
    await expect(sync(tab)).rejects.toThrow();
    await edit(b, 1, "new");
    await sync(b);
    await tab.context().setOffline(false);
    const resumed = await open(await tab.context().newPage());
    await tab.close();
    const endpoint = "**/api/v1/knowledge/notes/offline";
    await resumed.route(endpoint, (route) => route.fulfill({ status: 401, json: { detail: "expired" } }), {
      times: 1,
    });
    await expect(sync(resumed)).rejects.toThrow();
    expect((await read(resumed)).value.queue).toHaveLength(1);
    let lost = false;
    await resumed.route(endpoint, async (route) => {
      if (!lost && route.request().postDataJSON().action === "push") {
        const reply = await route.fetch();
        lost = reply.ok();
        await route.abort();
      } else await route.continue();
    });
    expect((await sync(resumed)).pending).toContain(id);
    expect(lost).toBe(true);
    const pending = (await read(resumed)).value.queue[0];
    expect(pending.sent.kind).toBe("edit");
    await resumed.evaluate(async id => {
      const e = (globalThis as any).engine;
      await e.retryTransient(id, (await e.get(id)).revision);
    }, id);
    await sync(resumed);
    expect((await read(resumed)).value.server.base.version).toBe(initialVersion + 2);
    expect((await read(resumed)).value.server.detail.plain_text).toMatch(/50[\s\S]*new/);
    await sync(b);
    await edit(b, 0, "60");
    await edit(resumed, 0, "70");
    await sync(b);
    let queued = false;
    await resumed.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (!queued && input.action === "push" && input.note === id) {
        queued = true;
        await resumed.evaluate(async id => {
          const e = (globalThis as any).engine;
          const { revision, value } = await e.get(id);
          const body = value.queue[0].intent.body;
          body.content[1].content[0].text = "later";
          const next = await e.enqueue(id, revision, { kind: "rename", title: "queued title" });
          await e.enqueue(id, next, { kind: "edit", body });
        }, id);
      }
      await route.continue();
    });
    await sync(resumed);
    const conflicted = (await read(resumed)).value;
    expect(conflicted.conflict.detail.plain_text).toContain("60");
    expect(conflicted.queue[0].intent.body.content[0].content[0].text).toBe("70");
    const client = await b.context().newCDPSession(b);
    const origin = new URL(b.url()).origin;
    const prior = await read(b);
    try {
      await client.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 1024 });
      await expect(edit(b, 0, "x".repeat(1024 * 1024))).rejects.toThrow();
    } finally {
      await client.send("Storage.overrideQuotaForOrigin", { origin });
      await client.detach();
    }
    expect((await read(b)).revision).toBe(prior.revision);
    await edit(b, 0, "80");
    await sync(b);
    await resumed.evaluate(async (id) => {
      const e = (globalThis as any).engine;
      const row = await e.get(id);
      await e.resolve(id, row.revision, row.value.queue[0].intent);
    }, id);
    await sync(resumed);
    expect((await read(resumed)).value.conflict.detail.plain_text).toContain("80");
    // A second resolution replaces A. A rename and B were composed against
    // A, not against the reviewed 55. Keep both after an OPFS reopen.
    await resumed.evaluate(async (id) => {
      const e = (globalThis as any).engine;
      const { revision, value } = await e.get(id);
      const body = value.queue[0].intent.body;
      body.content[1].content[0].text = "continued during conflict";
      await e.enqueue(id, revision, { kind: "edit", body });
    }, id);
    const choose = (page: Page, text: string | null) => page.evaluate(async ({ id, text }) => {
      const e = (globalThis as any).engine;
      const { revision, value } = await e.get(id);
      const body = value.conflict.detail.content_json;
      if (text) body.content[0].content[0].text = text;
      await e.resolve(id, revision, text ? { kind: "edit", body } : null);
    }, { id, text });
    await choose(resumed, "55");
    const reopened = await open(await resumed.context().newPage());
    await resumed.close();
    await sync(reopened);
    const afterReview = (await read(reopened)).value;
    expect(afterReview.conflict.detail.plain_text).toContain("55");
    expect(afterReview.queue[0].intent.kind).toBe("rename");
    await choose(reopened, null);
    expect((await read(reopened)).value.queue[0].intent.body.content[1].content[0].text).toBe("continued during conflict");
    await sync(b);
    expect((await read(b)).value.server.detail.plain_text).toContain("55");

    const bad = randomUUID(), missing = randomUUID(), fresh = randomUUID();
    const create = (note: string, title: string, project?: string) => b.evaluate(async ({ note, title, project }) => {
      const e = (globalThis as any).engine;
      await e.enqueue(note, null, { kind: "create", title, project, body: { type: "doc", content: [{ type: "paragraph" }] } });
    }, { note, title, project });
    await create(bad, "");
    await create(missing, "missing project", randomUUID());
    await create(fresh, "lost response");
    const local = (note: string) => b.evaluate(note => (globalThis as any).engine.get(note), note);
    const retryTransient = (note: string) => b.evaluate(async note => {
      const e = (globalThis as any).engine;
      return e.retryTransient(note, (await e.get(note)).revision);
    }, note);
    let drop = true;
    await b.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (drop && input.note === fresh && input.action === "push") {
        drop = false;
        await route.fetch();
        await route.abort();
      } else await route.continue();
    });
    expect((await sync(b)).pending).toContain(fresh);
    expect((await local(fresh)).value.queue[0].backoff.failure.kind).toBe("transport");
    await b.evaluate(async note => {
      const e = (globalThis as any).engine;
      const { revision, value } = await e.get(note);
      const body = value.queue[0].intent.body;
      body.content[0].content = [{ type: "text", text: "after lost reply" }];
      await e.enqueue(note, revision, { kind: "edit", body });
    }, fresh);
    await retryTransient(fresh);
    await sync(b);
    const saved = (await local(fresh)).value;
    expect(saved.queue).toHaveLength(0);
    expect(saved.server.detail.plain_text).toContain("after lost reply");
    expect(saved.server.detail.content_json.content[0].attrs.blockId).toBeTruthy();
    expect((await local(bad)).value.rejection).toBe(422);
    expect((await local(missing)).value.rejection).toBe(403);
    const copy = await b.evaluate(async ({ bad, missing }) => {
      const e = (globalThis as any).engine;
      const { revision, value } = await e.get(bad);
      await e.retry(bad, revision, { ...value.queue[0].intent, title: "corrected" });
      const revisionToCopy = (await e.get(missing)).revision;
      const copy = await e.saveAs(missing, revisionToCopy, "private copy");
      const { value: failed } = await e.get(missing);
      await e.retainDraft(missing, "failed-create", {
        note: missing, title: "retained title", originalTitle: "missing project",
      }, failed.accessEpoch);
      await e.discard(missing, revisionToCopy, await e.recoveries(missing));
      return copy;
    }, { bad, missing });
    await sync(b);
    expect((await local(bad)).value.server.detail.title).toBe("corrected");
    expect(await local(missing)).toBeNull();
    expect((await local(copy)).value.server.detail.title).toBe("private copy");
    expect(await b.evaluate(() => (globalThis as any).engine.hasPending())).toBe(false);
    // Refused operations stay local across syncs. A different Note still
    // progresses. An account switch must leave the attempted bytes intact.
    const enqueue = (note: string, intent: object) => b.evaluate(async ({ note, intent }) => {
      const e = (globalThis as any).engine;
      return e.enqueue(note, (await e.get(note)).revision, intent);
    }, { note, intent });
    await enqueue(bad, { kind: "place", folder: randomUUID() });
    await enqueue(fresh, { kind: "rename", title: "healthy" });
    await sync(b);
    expect((await local(bad)).value.rejection).toBe(404);
    expect((await local(fresh)).value.server.detail.title).toBe("healthy");
    const dropHead = (note: string) => b.evaluate(async note => {
      const e = (globalThis as any).engine;
      await e.retry(note, (await e.get(note)).revision, null);
    }, note);
    await dropHead(bad);
    let status = 409, switched = true;
    await b.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.note === bad && input.action === "push") {
        await route.fulfill({ status, json: switched ? { code: "account_switched" } : { detail: "refused" } });
      } else await route.fallback();
    });
    await enqueue(bad, { kind: "rename", title: "held" });
    await expect(sync(b)).rejects.toThrow();
    const held = (await local(bad)).value;
    expect(held.rejection).toBeUndefined();
    switched = false;
    status = 403;
    await expect(sync(b)).rejects.toThrow();
    expect((await local(bad)).value).toEqual(held);
    status = 409;
    await sync(b);
    expect((await local(bad)).value.queue).toEqual(held.queue);
    expect((await local(bad)).value.rejection).toBe(409);
    await dropHead(bad);
    status = 413;
    await enqueue(bad, { kind: "upload", filename: "test", data: "YQ==" });
    await sync(b);
    expect((await local(bad)).value.rejection).toBe(413);
    await dropHead(bad);

    status = 503;
    await enqueue(bad, { kind: "upload", filename: "unconfirmed.txt", data: "YQ==" });
    await sync(b);
    expect((await local(bad)).value.queue[0].backoff.failure.status).toBe(503);
    const secondEditor = await open(await b.context().newPage());
    const reviewed = await b.evaluate(async note => {
      const e = (globalThis as any).engine;
      const { revision, value } = await e.get(note);
      await e.retainDraft(note, "first", { note, title: "First retained title", originalTitle: "corrected" }, value.accessEpoch);
      return { revision, drafts: await e.recoveries(note), accessEpoch: value.accessEpoch };
    }, bad);
    await secondEditor.evaluate(async ({ note, accessEpoch }) => {
      const e = (globalThis as any).engine;
      await e.retainDraft(note, "second", { note, title: "Concurrent retained title", originalTitle: "corrected" }, accessEpoch);
    }, { note: bad, accessEpoch: reviewed.accessEpoch });
    const discardWithDrafts = (snapshot: typeof reviewed) => b.evaluate(({ note, revision, drafts }) =>
      (globalThis as any).engine.discardUnconfirmed(note, revision, drafts, true), { note: bad, ...snapshot });
    await expect(discardWithDrafts(reviewed)).rejects.toThrow("Stale local revision");
    const drafts = await secondEditor.evaluate(note => (globalThis as any).engine.recoveries(note), bad);
    expect(drafts).toHaveLength(2);
    expect((await local(bad)).value.queue[0].sent.kind).toBe("upload");
    await discardWithDrafts({ ...reviewed, drafts });
    expect(await local(bad)).toBeNull();
    expect(await b.evaluate(() => (globalThis as any).engine.hasPending())).toBe(false);
    await sync(b);
    expect(await b.evaluate(note => (globalThis as any).engine.recoveries(note), bad)).toEqual([]);
    expect((await local(bad)).value.server.files).toEqual([]);
    await expect(secondEditor.evaluate(async ({ note, accessEpoch }) =>
      (globalThis as any).engine.retainDraft(note, "old", { note, title: "Late write", originalTitle: "corrected" }, accessEpoch),
    { note: bad, accessEpoch: reviewed.accessEpoch })).rejects.toThrow("Note access changed");
    await secondEditor.close();

    // Revocation removes the attempted queue, recovery journal and attachment
    // bytes. A grant that returns reads the server snapshot under a new fence.
    await enqueue(fresh, { kind: "rename", title: "not public" });
    await enqueue(fresh, { kind: "upload", filename: "secret.txt", data: "YQ==" });
    await b.evaluate(async note => {
      const e = (globalThis as any).engine;
      const { value } = await e.get(note);
      await e.retainDraft(note, "before-revocation", { note, title: "private recovery", originalTitle: "healthy" }, value.accessEpoch);
    }, fresh);
    await b.route(endpoint, async route => {
      const response = await route.fetch();
      const list = await response.json();
      list.items = list.items.filter((item: { id: string }) => item.id !== fresh);
      await route.fulfill({ response, json: list });
    }, { times: 1 });
    expect((await sync(b)).pending).not.toContain(fresh);
    expect((await local(fresh)).value).toEqual({ conflict: "unavailable", queue: [] });
    const isolated = await b.evaluate(() => (globalThis as any).engine.isolation());
    expect(isolated.value).toEqual({ notes: 1, drafts: 1, attachments: 1, operations: 2 });
    await sync(b);
    expect((await local(fresh)).value.queue).toEqual([]);
    expect((await local(fresh)).value.server.detail.title).toBe("healthy");
    expect(await b.evaluate(note => (globalThis as any).engine.recoveries(note), fresh)).toEqual([]);
    await expect(b.evaluate(note => (globalThis as any).engine.retainDraft(note, "old-editor", {
      note, title: "private recovery", originalTitle: "healthy",
    }), fresh)).rejects.toThrow("Note access changed");
    await b.evaluate(revision => (globalThis as any).engine.discardIsolation(revision, true), isolated.revision);
    expect(await b.evaluate(() => (globalThis as any).engine.isolation())).toBeNull();

    // Race an inventory refresh against a real local write. The CAS must
    // fail without losing the draft or starving a later creation.
    const cloud = (await local(copy)).value.server;
    const changed = await app.inject({
      method: "POST", url: "/api/v1/knowledge/notes/offline",
      payload: { action: "push", space, account, note: copy, operation: randomUUID(),
        change: { kind: "rename", title: "server title", base: cloud.base } },
    });
    expect(changed.statusCode).toBe(200);
    const next = randomUUID();
    await create(next, "after stale revision");
    let raced = false;
    await b.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (!raced && input.note === copy && input.action === "read") {
        raced = true;
        await enqueue(copy, { kind: "rename", title: "local title" });
      }
      await route.fallback();
    });
    await sync(b);
    expect(raced).toBe(true);
    expect((await local(copy)).value.queue[0].intent.title).toBe("local title");
    expect((await local(next)).value.server.detail.title).toBe("after stale revision");

    // Repeat the ambiguous response case for an edit with established IDs.
    let lostEdit = false;
    await b.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (!lostEdit && input.note === next && input.action === "push") {
        lostEdit = (await route.fetch()).ok();
        await route.abort();
      } else await route.fallback();
    });
    const original = (await local(next)).value.server.detail.content_json;
    const update = (text: string) => enqueue(next, {
      kind: "edit", body: { ...original, content: [{ ...original.content[0], content: [{ type: "text", text }] }] },
    });
    await update("first save");
    expect((await sync(b)).pending).toContain(next);
    expect(lostEdit).toBe(true);
    await update("keep typing");
    await retryTransient(next);
    await sync(b);
    const final = (await local(next)).value;
    expect(final.queue).toHaveLength(0);
    expect(final.server.base.version).toBe(3);
    expect(final.server.detail.plain_text).toBe("keep typing");
    await b.evaluate(async ids => {
      const e = (globalThis as any).engine;
      for (const id of ids) {
        const entry = await e.get(id);
        if (entry.value.conflict) await e.resolve(id, entry.revision, null);
      }
    }, [fresh, copy]);

    const blocked = randomUUID();
    await create(blocked, "retry me");
    const attempts: unknown[] = [];
    let tempStatus = 500;
    await b.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.note !== blocked || input.action !== "push") return route.fallback();
      attempts.push(input);
      await route.fulfill({ status: tempStatus, json: { detail: "temporary" } });
    });
    for (const attempt of [1, 2, 3]) {
      const healthy = randomUUID();
      await create(healthy, "still sends");
      // Even when this queue is first, it must yield to the healthy one.
      if (attempt > 1) await retryTransient(blocked);
      const result = await sync(b);
      expect(result.ready).toBe(false);
      expect(result.pending).toContain(blocked);
      expect((await local(healthy)).value.server.detail.title).toBe("still sends");
      expect((await local(blocked)).value.queue[0].backoff.attempts).toBe(attempt);
      expect(attempts).toHaveLength(attempt);
      expect(attempts.at(-1)).toEqual(attempts[0]);
      await sync(b);
      expect(attempts).toHaveLength(attempt);
      tempStatus = 503;
    }
    const discard = (confirmed: boolean) => b.evaluate(async ({ blocked, confirmed }) => {
      const e = (globalThis as any).engine;
      return e.discardUnconfirmed(blocked, (await e.get(blocked)).revision, await e.recoveries(blocked), confirmed);
    }, { blocked, confirmed });
    await expect(discard(false)).rejects.toThrow("Confirm possible delivery");
    expect((await local(blocked)).value.queue).toHaveLength(1);
    await discard(true);
    expect(await local(blocked)).toBeNull();

    const unread = (await app.inject({
      method: "POST", url: "/api/v1/knowledge/notes/offline",
      payload: { action: "push", space, account, note: randomUUID(), operation: randomUUID(),
        change: { kind: "create", title: "unread body", body: { type: "doc", content: [] } } },
    })).json().note.id;
    let readStatus = 503;
    await b.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.note !== unread || input.action !== "read" || !readStatus) return route.fallback();
      await route.fulfill({ status: readStatus, json: { code: readStatus === 404 ? "offline_note_denied" : undefined } });
    });
    for (const status of [503, 404]) {
      readStatus = status;
      const result = await sync(b);
      expect(result.ready).toBe(false);
      expect(result.incompleteBodies).toContain(unread);
      expect(result.readFailures).toContainEqual({
        id: unread, failure: { kind: status === 404 ? "denied" : "http", status },
      });
      expect(await local(unread)).toBeNull();
    }
    readStatus = 0;
    expect(await sync(b)).toEqual({ ready: true, pending: [], incompleteBodies: [], readFailures: [], pendingFolders: 0 });
  } finally {
    await browser.close();
    await vite.close();
  }
}
