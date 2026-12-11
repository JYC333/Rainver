import { projectReadingRecords } from './readingRecords.js';
import { registerReaderOperationRoutes } from './operationRoutes.js';
import { ReaderDocumentNotes } from "./documentNotes.js";
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, optionalString, params, query, resolveIdentity, sendRouteError } from "../routeUtils/common.js";
import { PgAnnotationRepository, PgCommentRepository, PgReaderActionRepository } from "./repository.js";
import { ReaderAppearanceSettings, ReaderPositionStore } from "./positions.js";
import { readerAnnotationThreadsPersonRead, readerDocumentAnnotationsPersonRead, readerDocumentNotePersonRead, readerDocumentPersonRead, readerPositionPersonRead, readerSourceVersionPersonRead, readerSourceVersionsPersonRead } from "./personReads.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const annotationRepo = () => new PgAnnotationRepository(dbPool(context.config));
  const commentRepo = () => new PgCommentRepository(dbPool(context.config));
  const actionRepo = () => new PgReaderActionRepository(dbPool(context.config));
  const base = "/api/v1/reader";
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

  // A document as the Reader shows it, marking a Source item opened; shared with the personal Assistant
  // (`reader.documents.get`): the same gate, body and refusals, its model and card reads marking nothing.
  registerPersonReadRoute(app, readerDocumentPersonRead, (request, reply) => resolveIdentity(context.config, request, reply),
    () => ({ db: dbPool(context.config), config: context.config }));
  // A person's private reading position; never part of read status or reading origin. Shared with the personal
  // Assistant (`reader.documents.position`): the same gate, body and refusals.
  registerPersonReadRoute(app, readerPositionPersonRead, (request, reply) => resolveIdentity(context.config, request, reply), () => new ReaderPositionStore(dbPool(context.config)));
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
