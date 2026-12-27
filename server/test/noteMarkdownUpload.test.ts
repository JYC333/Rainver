import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { receiveNoteUpload } from "../src/modules/knowledge/noteMarkdownUploads.js";
import { sendRouteError } from "../src/modules/routeUtils/common.js";

it("settles disconnected and truncated multipart uploads and removes their temporary files", async () => {
  const root = await mkdtemp(join(tmpdir(), "note-markdown-upload-"));
  const app = Fastify();
  const early = Promise.withResolvers<void>();
  let active = 0;
  await app.register(multipart);
  app.post("/:stage", async (req, reply) => {
    active++;
    try {
      if ((req.params as { stage: string }).stage === "early") {
        const closed = new Promise<void>(resolve => req.raw.once("close", resolve));
        early.resolve();
        await closed;
      }
      const upload = await receiveNoteUpload(root, req);
      await upload.dispose();
      return reply.code(204).send();
    } catch (error) {
      return sendRouteError(reply, error);
    } finally {
      active--;
    }
  });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const headers = { "content-type": "multipart/form-data; boundary=notes" };
    const partial = '--notes\r\nContent-Disposition: form-data; name="file"; filename="note.md"\r\n\r\n' + "x".repeat(65_536);
    const disconnect = (stage: string) => {
      const client = request({ host: "127.0.0.1", port, method: "POST", path: "/" + stage,
        headers: { ...headers, "content-length": partial.length + 100 } });
      client.on("error", () => {});
      client.flushHeaders();
      return client;
    };
    const beginning = disconnect("early");
    try {
      await vi.waitUntil(() => active === 1, { timeout: 3000 });
      await early.promise;
    } finally { beginning.destroy(); }
    await vi.waitUntil(() => active === 0, { timeout: 3000 });
    expect(await readdir(root)).toEqual([]);

    const middle = disconnect("middle");
    try {
      middle.write(partial);
      await vi.waitUntil(async () => (await readdir(root)).length === 1, { timeout: 3000 });
    } finally { middle.destroy(); }
    await vi.waitUntil(() => active === 0, { timeout: 3000 });
    expect(await readdir(root)).toEqual([]);

    const url = `http://127.0.0.1:${port}/upload`;
    const send = (body: string) => fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(3000) });
    const malformed = await send(partial);
    expect(malformed.status).toBe(422);
    await malformed.text();
    expect(await readdir(root)).toEqual([]);
    expect((await send(partial + "\r\n--notes--\r\n")).status).toBe(204);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
