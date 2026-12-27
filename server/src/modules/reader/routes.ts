import { projectReadingRecords } from './readingRecords.js';
import { registerReaderOperationRoutes } from './operationRoutes.js';
import { ReaderDocumentNotes } from "./documentNotes.js";
import { PgFileAnnotationRepository } from "./fileAnnotations.js";
import { registerReaderFileContributions } from "./fileContributions.js";
import { ReaderNoteExcerpts } from "./noteExcerpts.js";
import { previewQuestion, questionAnswer } from "./questionRun.js";
import { ReadingNotes } from "./readingNotes.js";
import { searchReader } from "./annotationSearch.js";
import { searchableTexts } from "./searchableText.js";
import { ReaderFilePositionStore } from "./filePositions.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, jsonBody, optionalString, params, query, resolveIdentity, sendRouteError, type SpaceUserIdentity } from "../routeUtils/common.js";
import { PgAnnotationRepository, PgCommentRepository, PgReaderActionRepository } from "./repository.js";
import { ReaderAppearanceSettings, ReaderPositionStore } from "./positions.js";
import { readerAnnotationThreadsPersonRead, readerDocumentAnnotationsPersonRead, readerDocumentNotePersonRead, readerDocumentPersonRead, readerPositionPersonRead, readerSourceVersionPersonRead, readerSourceVersionsPersonRead } from "./personReads.js";
import { ReaderPdfOriginals } from "./originals.js";
import { registerSourceItemFiles, sendCover, sendPdf } from "../sources/originalFiles.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const annotationRepo = () => new PgAnnotationRepository(dbPool(context.config));
  const commentRepo = () => new PgCommentRepository(dbPool(context.config));
  const actionRepo = () => new PgReaderActionRepository(dbPool(context.config));
  const base = "/api/v1/reader";
  registerSourceItemFiles();
  registerReaderFileContributions();
  registerReaderOperationRoutes(app, context);

  app.get(`${base}/source-items/:itemId/records`,async(request,reply)=>{
    const identity=await resolveIdentity(context.config,request,reply);if(!identity)return reply;
    try{return reply.send(await projectReadingRecords(dbPool(context.config),identity,params(request).itemId??'',Number(query(request).offset??0),typeof query(request).project_id==='string'?String(query(request).project_id):undefined,typeof query(request).snapshot_id==='string'?String(query(request).snapshot_id):undefined));}
    catch(error){return sendRouteError(reply,error);}
  });
  // A Source item's retained versions and one of them, shared with the personal Assistant (`reader.source_versions.list`,
  // `reader.source_versions.get`): the same gates, bodies and refusals; browsing marks nothing opened.
  registerPersonReadRoute(app, readerSourceVersionsPersonRead, (request, reply) => resolveIdentity(context.config, request, reply),
    () => ({ db: dbPool(context.config), config: context.config }));
  registerPersonReadRoute(app, readerSourceVersionPersonRead, (request, reply) => resolveIdentity(context.config, request, reply),
    () => ({ db: dbPool(context.config), config: context.config }));

  // The saved PDF original of a Source item, independent of extracted text (see `ReaderPdfOriginals`).
  app.get(`${base}/source-items/:itemId/original`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply); if (!identity) return reply;
    try {
      return reply.header("cache-control", "private, no-store").send(await new ReaderPdfOriginals(dbPool(context.config), context.config)
        .describe(identity, params(request).itemId ?? "", optionalString(query(request).snapshot_id)));
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.route({ method: ["GET", "HEAD"], url: `${base}/source-items/:itemId/original/:snapshotId/content`, handler: async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply); if (!identity) return reply;
    try {
      const opened = await new ReaderPdfOriginals(dbPool(context.config), context.config)
        .open(identity, params(request).itemId ?? "", params(request).snapshotId ?? "");
      return await sendPdf(reply, request, context.config, opened);
    } catch (error) { return sendRouteError(reply, error); }
  } });
  // Page 1 of the same version as a small picture, through the same gate.
  app.get(`${base}/source-items/:itemId/original/:snapshotId/cover`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply); if (!identity) return reply;
    try {
      const opened = await new ReaderPdfOriginals(dbPool(context.config), context.config)
        .open(identity, params(request).itemId ?? "", params(request).snapshotId ?? "");
      return await sendCover(reply, context.config, opened);
    } catch (error) { return sendRouteError(reply, error); }
  });

  // A document as the Reader shows it, marking a Source item opened; shared with the personal Assistant
  // (`reader.documents.get`): the same gate, body and refusals, its model and card reads marking nothing.
  registerPersonReadRoute(app, readerDocumentPersonRead, (request, reply) => resolveIdentity(context.config, request, reply),
    () => ({ db: dbPool(context.config), config: context.config }));
  // A person's private reading position; never part of read status or reading origin. Shared with the personal
  // Assistant (`reader.documents.position`): the same gate, body and refusals.
  registerPersonReadRoute(app, readerPositionPersonRead, (request, reply) => resolveIdentity(context.config, request, reply), () => new ReaderPositionStore(dbPool(context.config)));
  const privateRead = (path: string, read: (identity: SpaceUserIdentity, request: FastifyRequest) => Promise<unknown>) =>
    app.get(`${base}/${path}`, async (request, reply) => {
      const identity = await resolveIdentity(context.config, request, reply); if (!identity) return reply;
      try { return reply.header("cache-control", "private, no-store").send(await read(identity, request)); }
      catch (error) { return sendRouteError(reply, error); }
    });
  // What people keep for one version of a PDF, behind that version's own gate. Never shown to a model.
  const ofVersion = "file-versions/:versionId";
  privateRead(`${ofVersion}/annotations`, (identity, request) => new PgFileAnnotationRepository(dbPool(context.config)).list(identity, params(request).versionId!, query(request)));
  privateRead(`${ofVersion}/annotations/:annotationId`, (identity, request) =>
    new PgFileAnnotationRepository(dbPool(context.config)).get(identity, params(request).versionId!, params(request).annotationId!));
  privateRead(`${ofVersion}/position`, (identity, request) => new ReaderFilePositionStore(dbPool(context.config)).get(identity, params(request).versionId!));
  // What the person marked, by document, and what the references in one Note stand for. Never shown to a model either.
  privateRead("reading-notes", (identity, request) => new ReadingNotes(dbPool(context.config), context.config).documents(identity, query(request)));
  privateRead("reading-notes/annotations", (identity, request) => new ReadingNotes(dbPool(context.config), context.config).annotations(identity, query(request)));
  // Words in those and in the Notes the person reads, and which PDFs the search knows by their text.
  privateRead("search", (identity, request) => searchReader(dbPool(context.config), context.config, identity, query(request)));
  privateRead("searchable-texts", (identity, request) => searchableTexts(dbPool(context.config), context.config, identity, query(request)));
  privateRead("notes/:noteId/excerpts", (identity, request) => new ReaderNoteExcerpts(dbPool(context.config)).list(identity, params(request).noteId!));
  // Exactly what a question would send and who answers it; it sends and keeps nothing.
  app.post(`${base}/questions/preview`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply); if (!identity) return reply;
    try { return reply.header("cache-control", "private, no-store").send(await previewQuestion(context.config, identity, jsonBody(request))); }
    catch (error) { return sendRouteError(reply, error); }
  });
  privateRead("questions/:questionId", (identity, request) => questionAnswer(dbPool(context.config), identity, params(request).questionId!));
  app.get(`${base}/preferences/appearance`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply); if (!identity) return reply;
    try { return reply.send(await new ReaderAppearanceSettings(dbPool(context.config)).get(identity)); }
    catch (error) { return sendRouteError(reply, error); }
  });
  // The person's own Note for a document, shared with the personal Assistant (`reader.documents.note`): the same gate,
  // body and refusals.
  registerPersonReadRoute(app, readerDocumentNotePersonRead, (request, reply) => resolveIdentity(context.config, request, reply), () => new ReaderDocumentNotes(dbPool(context.config)));
  // A document's annotations, shared with the personal Assistant (`reader.documents.annotations`): the same gate, body
  // and refusals.
  registerPersonReadRoute(app, readerDocumentAnnotationsPersonRead, (request, reply) => resolveIdentity(context.config, request, reply), annotationRepo);
  // An annotation's discussion threads, shared with the personal Assistant (`reader.annotations.threads`): the same gate,
  // body and refusals.
  registerPersonReadRoute(app, readerAnnotationThreadsPersonRead, (request, reply) => resolveIdentity(context.config, request, reply),
    () => ({ db: dbPool(context.config), comments: commentRepo() }));
  app.get(`${base}/annotations`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply); if (!identity) return reply;
    try {
      const q = query(request); const projectId = optionalString(q.project_id);
      if (!projectId) return reply.code(400).send({ detail: "project_id is required" });
      const raw = Number(q.limit ?? 20); const limit = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 100) : 20;
      return reply.send({ items: await actionRepo().listProjectAnnotations(identity, projectId, limit) });
    } catch (error) { return sendRouteError(reply, error); }
  });
}
