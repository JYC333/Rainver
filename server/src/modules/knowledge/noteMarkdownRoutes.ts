import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { NoteViewDefinition } from "@rainver/protocol";
import { z } from "zod";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { noteArchiveLimits } from "../archives/noteZip.js";
import { dbPool, HttpError, jsonBody, resolveIdentity, resolvePerson, sendRouteError } from "../routeUtils/common.js";
import { exportNoteMarkdown } from "./noteMarkdownExport.js";
import { applyNoteMarkdown, inspectNoteMarkdown, type NoteMarkdownBatch, type NoteMarkdownResult } from "./noteMarkdownImport.js";
import { noteUploadLifetime, receiveNoteUpload, sweepNoteUploads } from "./noteMarkdownUploads.js";

const id = z.string().regex(/^[a-z0-9_-]{1,36}$/i);
const key = z.object({ id, space_id: id }).strict();
const selection = z.union([
  z.object({ notes: z.array(key).min(1).max(noteArchiveLimits.notes) }).strict(),
  z.object({ folder: key }).strict(),
  z.object({ view: NoteViewDefinition, space_id: id.optional() }).strict(),
]);
const confirmation = z.object({ upload_id: id, import_changed: z.boolean().default(false) }).strict();
const maxConcurrent = 3, maxRetainedUploads = 6, maxRetainedResults = 50;
type ImportRun = {
  id: string;
  spaceId: string;
  state: "receiving" | "ready" | "running" | "finished";
  expires: number;
  upload?: Awaited<ReturnType<typeof receiveNoteUpload>>;
  batch?: NoteMarkdownBatch;
  total: number;
  results: NoteMarkdownResult[];
  error?: string;
  work?: Promise<void>;
};

function status(run: ImportRun) {
  return { upload_id: run.id, space_id: run.spaceId, folder_id: run.upload?.folder,
    state: run.state, total: run.total, processed: run.results.length, results: run.state === "finished" ? run.results : [],
    preview: run.state === "ready" ? run.batch?.preview : undefined, error: run.error };
}

export function registerNoteMarkdownRoutes(app: FastifyInstance, { config }: ModuleContext) {
  const root = join(config.rainverHome, "tmp", "note-markdown");
  const runs = new Map<string, ImportRun>();
  async function purge() {
    const active = new Set<string>();
    for (const [user, run] of runs) {
      if (run.expires <= Date.now() && (run.state === "ready" || run.state === "finished")) {
        runs.delete(user);
        await run.upload?.dispose();
      } else if (run.upload) active.add(run.upload.directory);
    }
    await sweepNoteUploads(root, active);
  }
  const timer = setInterval(() => void purge().catch(error => app.log.warn(error)), 60_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await Promise.all([...runs.values()].map(run => run.work));
    await Promise.all([...runs.values()].map(run => run.upload?.dispose()));
  });
  const activeRuns = () => [...runs.values()].filter(run => run.state === "receiving" || run.state === "running").length;

  app.post("/api/v1/knowledge/notes/markdown/preview", { bodyLimit: noteArchiveLimits.archiveBytes + 4 * 1024 * 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const identity = await resolveIdentity(config, request, reply);
    if (!identity) return reply;
    try {
      if (!request.isMultipart()) throw new HttpError(415, "Send Markdown files as multipart/form-data");
      const previous = runs.get(identity.userId);
      if (previous?.state === "receiving" || previous?.state === "running") throw new HttpError(409, "You already have a Markdown import in progress");
      if (activeRuns() >= maxConcurrent || [...runs.values()].filter(run => run.upload && run !== previous).length >= maxRetainedUploads) {
        throw new HttpError(429, "Markdown imports are busy. Try again shortly.");
      }
      const run: ImportRun = { id: randomUUID(), spaceId: identity.spaceId, state: "receiving", expires: Infinity, total: 0, results: [] };
      runs.set(identity.userId, run);
      try {
        await previous?.upload?.dispose();
        run.upload = await receiveNoteUpload(root, request);
        const source = await run.upload.open();
        try { run.batch = await inspectNoteMarkdown(dbPool(config), config, identity, run.upload.folder, source); }
        finally { source.close(); }
        run.total = run.batch.rows.length + run.batch.preview.skipped.length;
        run.state = "ready";
        run.expires = Date.now() + noteUploadLifetime;
        return reply.send(status(run));
      } catch (error) {
        runs.delete(identity.userId);
        await run.upload?.dispose();
        throw error;
      }
    } catch (error) { return sendRouteError(reply, error); }
  });

  app.post("/api/v1/knowledge/notes/markdown/import", { bodyLimit: 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const identity = await resolveIdentity(config, request, reply);
    if (!identity) return reply;
    try {
      const parsed = confirmation.safeParse(jsonBody(request));
      if (!parsed.success) throw new HttpError(422, "Preview the import before confirming");
      const run = runs.get(identity.userId);
      if (!run || run.id !== parsed.data.upload_id || run.spaceId !== identity.spaceId || run.expires <= Date.now()) {
        throw new HttpError(410, "The import preview expired or the server restarted. Upload the files again.");
      }
      if (run.state === "running") return reply.code(202).send(status(run));
      const { upload, batch } = run;
      if (!upload || !batch) return reply.send(status(run));
      if (activeRuns() >= maxConcurrent) throw new HttpError(429, "Markdown imports are busy. Try again shortly.");
      run.state = "running";
      run.expires = Infinity;
      run.results = [];
      run.work = (async () => {
        try {
          const source = await upload.open();
          try {
            await applyNoteMarkdown(dbPool(config), config, identity, upload.folder, source, batch, parsed.data.import_changed, result => {
              run.results.push(result);
            });
          } finally { source.close(); }
        } catch (error) {
          request.log.warn({ err: error }, "Markdown import stopped");
          run.error = error instanceof HttpError ? error.message : "Import stopped. Upload again to resume remaining notes.";
        } finally {
          await upload.dispose().catch(error => request.log.warn(error));
          run.upload = undefined;
          run.batch = undefined;
          run.state = "finished";
          run.expires = Date.now() + noteUploadLifetime;
          const finished = [...runs].filter(([, item]) => item.state === "finished");
          if (finished.length > maxRetainedResults) runs.delete(finished.sort((a, b) => a[1].expires - b[1].expires)[0]![0]);
        }
      })();
      return reply.code(202).send(status(run));
    } catch (error) { return sendRouteError(reply, error); }
  });

  app.get("/api/v1/me/notes/markdown/import", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    const run = runs.get(person.userId);
    return reply.send({ run: run && run.expires > Date.now() ? status(run) : null });
  });

  app.post("/api/v1/me/notes/markdown/export", { bodyLimit: 192 * 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const body = selection.safeParse(jsonBody(request));
      if (!body.success) throw new HttpError(422, "Choose up to 2000 notes, a folder, or a filtered view");
      const result = await exportNoteMarkdown(dbPool(config), config, person.userId, body.data);
      const filename = encodeURIComponent(result.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
      if (result.warnings?.length) reply.header("X-Note-Export-Warnings", encodeURIComponent(result.warnings.join(", ").slice(0, 400)));
      return reply.type(result.contentType).header("X-Content-Type-Options", "nosniff").header("X-Accel-Buffering", "no")
        .header("Content-Disposition", "attachment; filename*=UTF-8''" + filename).send(result.data);
    } catch (error) { return sendRouteError(reply, error); }
  });
}
