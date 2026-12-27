import { type OperationActor, READER_QUESTION_OPERATION_SCHEMAS, type ReaderQuestionOperationId, type RegisteredSystemActionDefinition } from "@rainver/protocol";
import type { z } from "zod";
import type { ServerConfig } from "../../config.js";
import { dbPool, HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { hidden, markedRefusal, OperationPreparationNeeded, OperationUnkeptRefusal } from "../systemActions/operations/errors.js";
import type { OperationInvocation, OperationRegistration } from "../systemActions/operations/types.js";
import { PgFileAnnotationRepository } from "./fileAnnotations.js";
import { ReaderDocumentNotes } from "./documentNotes.js";
import { readableFileVersion } from "./fileVersions.js";
import { ReaderNoteExcerpts } from "./noteExcerpts.js";
import { askQuestion, type Asked, forgetQuestionPicture, placeHash, questionMaterial, questionOf } from "./questionRun.js";
import { forgetQuestionText } from "./questionForgetting.js";
import type { QuestionMaterial } from "./questionText.js";
import { PgCommentRepository } from "./repository.js";
import { lockReaderWriteTarget } from "./writeAuthority.js";

/*
 * The person's three commands of the reader's question panel: ask, forget and
 * save the answer. The receipts hold identities only, never a word of the
 * question or the answer.
 */

type Input<Id extends ReaderQuestionOperationId> = z.output<(typeof READER_QUESTION_OPERATION_SCHEMAS)[Id]["input"]>;
type Output<Id extends ReaderQuestionOperationId> = z.output<(typeof READER_QUESTION_OPERATION_SCHEMAS)[Id]["output"]>;
const person = (actor: OperationActor): SpaceUserIdentity => ({ spaceId: actor.space_id, userId: actor.on_behalf_of_user_id! });

export function readerQuestionRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>, config: ServerConfig): OperationRegistration[] {
  /** A setting or a model that was in the way is not kept as the answer: the next time it may be another one. */
  const classifyError: OperationRegistration["classifyError"] = (error) => {
    if (!(error instanceof HttpError)) return undefined;
    const code = (error.responseBody as { code?: string } | undefined)?.code;
    return code && error.statusCode === 409 ? new OperationUnkeptRefusal(409, "reader", error.message, code) : markedRefusal(error, "reader");
  };
  const command = <Id extends ReaderQuestionOperationId>(id: Id, of: Pick<OperationRegistration, "resolve" | "authorize" | "prepare" | "afterCommit"> & {
    execute(db: Queryable, input: Input<Id>, identity: SpaceUserIdentity, invocation: OperationInvocation | undefined): Promise<Output<Id>>;
    named(db: Queryable, output: Output<Id>, identity: SpaceUserIdentity): Promise<void>;
  }): OperationRegistration => {
    const { execute, named, ...rest } = of;
    return {
      ...rest, definition: definitions.get(id)!, domainAuthorizationFirst: true, classifyError,
      authorizeResult: (db, output, actor) => named(db, output as Output<Id>, person(actor)),
      execute: (db, raw, actor, invocation) => execute(db, raw as Input<Id>, person(actor), invocation),
    };
  };
  const ofQuestion: OperationRegistration["resolve"] = async (db, raw, actor) => {
    const { question_id: id } = raw as { question_id: string }, { frozen } = await questionOf(db, person(actor), id), version = frozen.document.version_id;
    return { authority: `reader_document:file_version:${version}`, targets: { document_type: "file_version", document_id: version, question_id: id }, resourceType: "reader_document", resourceId: version };
  };

  return [
    command("reader.question.ask", {
      async resolve(_db, raw) {
        const version = (raw as Input<"reader.question.ask">).version_id;
        return { authority: `reader_document:file_version:${version}`, targets: { document_type: "file_version", document_id: version }, resourceType: "reader_document", resourceId: version };
      },
      async authorize(db, raw, actor) { await readableFileVersion(db, person(actor), (raw as Input<"reader.question.ask">).version_id); },
      async execute(db, input, identity, invocation) {
        if (invocation?.mayPrepare) throw new OperationPreparationNeeded();
        const material = invocation?.prepared as QuestionMaterial | HttpError;
        if (material instanceof HttpError) throw material;
        return { ...await askQuestion(db, config, identity, input, material), version_id: input.version_id };
      },
      // The pages of exactly this request, or the refusal in their place. They are read outside of its transaction and kept nowhere.
      async prepare(raw, actor) {
        const { image_id: _image, ...asked } = raw as Input<"reader.question.ask">;
        return questionMaterial(config, person(actor), asked as Asked).catch((error: unknown) => {
          if (error instanceof HttpError) return error;
          throw error;
        });
      },
      named: async (db, output, identity) => { await readableFileVersion(db, identity, output.version_id); },
    }),
    command("reader.question.forget", {
      resolve: ofQuestion,
      // Whoever may not read the document any more can still have their question forgotten.
      async authorize(db, raw, actor) { await questionOf(db, person(actor), (raw as Input<"reader.question.forget">).question_id, true); },
      async execute(db, input, identity) {
        const { run, frozen } = await questionOf(db, identity, input.question_id, true);
        if (!run.ended) throw new HttpError(409, "The question is still being answered.", { code: "reader_question_working" });
        await forgetQuestionText(db, run.id);
        return { question_id: run.id, version_id: frozen.document.version_id, answer_space_id: run.space_id };
      },
      named: async (db, output, identity) => { await questionOf(db, identity, output.question_id); },
      // At once, and by the job if this does not come to it.
      async afterCommit(output, actor) {
        const { run, frozen } = await questionOf(dbPool(config), person(actor), (output as Output<"reader.question.forget">).question_id);
        await forgetQuestionPicture(config, run.space_id, person(actor).userId, frozen);
      },
    }),
    command("reader.answer.save", {
      resolve: ofQuestion,
      async authorize(db, raw, actor) {
        const { frozen } = await questionOf(db, person(actor), (raw as Input<"reader.answer.save">).question_id);
        const version = frozen.document.version_id;
        await lockReaderWriteTarget(db, person(actor), { document_type: "file_version", document_id: version }, undefined,
          (raw as Input<"reader.answer.save">).as === "note" ? await new ReaderDocumentNotes(db).bound(person(actor), "file_version", version) : null);
      },
      async execute(db, input, identity) {
        const { run, frozen } = await questionOf(db, identity, input.question_id), agent = { runId: run.id }, versionId = frozen.document.version_id;
        const document = { document_type: "file_version" as const, document_id: versionId }, none = { question_id: run.id, version_id: versionId, annotation_id: null, note: null };
        // The mark of a model is given only for what a model answered.
        if (run.status !== "succeeded" && run.status !== "degraded") throw new HttpError(409, "This question has no answer to save.", { code: "reader_no_answer" });
        if (input.as === "note") {
          const { note } = await new ReaderNoteExcerpts(db).addAnswer(identity, document, { question: input.question, text: input.text, pages: input.pages.filter((page) => frozen.pages.includes(page)) }, agent);
          return { ...none, note: { id: note.id, space_id: note.space_id } };
        }
        if (frozen.place === null || placeHash(input.anchor) !== frozen.place) throw new HttpError(422, "The answer belongs to another place.", { code: "reader_answer_place" });
        // The place was proven when it was asked about, and the hash says it is the same.
        const made = await new PgFileAnnotationRepository(db).create(identity, {
          ...document, annotation_type: frozen.about === "area" ? "area" : "highlight", anchor: input.anchor, ...(input.color ? { color: input.color } : {}),
        }, { verified: true });
        await new PgCommentRepository(db).createComment(identity, made.id, { body: input.text }, agent);
        return { ...none, annotation_id: made.id };
      },
      async named(db, output, identity) {
        await readableFileVersion(db, identity, output.version_id);
        if (output.annotation_id && !(await db.query("SELECT 1 FROM reader_annotations WHERE space_id = $1 AND id = $2 AND created_by_user_id = $3", [identity.spaceId, output.annotation_id, identity.userId])).rows.length) throw hidden();
      },
    }),
  ];
}
