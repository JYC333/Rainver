import { createHash } from "node:crypto";
import {
  READER_QUESTION_KINDS, READER_QUESTION_LIMITS, ReaderQuestionPreviewSchema, type PdfAnchor, type ReaderQuestionAnswer, type ReaderQuestionPreviewResult,
  type ReaderQuestionRefusal, type ReaderQuestionResponder,
} from "@rainver/protocol";
import type { z } from "zod";
import type { ServerConfig } from "../../config.js";
import { lockSourceSpaces, sourceVerdict } from "../agents/sourceSpaceEgress.js";
import { normalizeWechatReplyModel, personalAssistantChoices, personalAssistantModel, personalAssistantSession, personalAssistantSpace, personalCandidates } from "../agents/personalAssistant.js";
import { recordAgentDataRead } from "../contentAccess/agentReads.js";
import { singletonGroups } from "../crossSpaceRetrieval/egressNotificationPointers.js";
import { recordRunContentEgress } from "../crossSpaceRetrieval/requestService.js";
import { readPdfPages, type ReadableVersion } from "../files/index.js";
import { JobDeferredError, type JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { createManagedExecutionPolicy } from "../policy/managedExecutionPolicy.js";
import {closeReadingContext} from "../prompts/reading/closedContext.js";
import {assertClosedReadingContext} from "../prompts/reading/closedContextAccess.js";
import { dbPool, HttpError, objectValue, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { RunPreparationError } from "../runs/orchestrationErrors.js";
import { HARD_TERMINAL_RUN_STATUSES } from "../runs/orchestrationResults.js";
import { PgRunRepository, type RunRecord } from "../runs/repository.js";
import { readOnlyWorkspaceHostRefusal } from "../runs/workspaceAccessPolicy.js";
import { ConversationInputService } from "../sessions/conversationInputService.js";
import { conversationSelectedModel } from "../sessions/providerConversationModels.js";
import { sessionConfigRunOverride } from "../sessions/sessionConfig.js";
import { nativeProfileFingerprint } from "../sources/goals/nativeRoute.js";
import { assertSourceEgressAllowedForDestination, resolveAgentPromptEgressDestination } from "../sources/sourcePromptEgress.js";
import type { SourceConnectionRow } from "../sources/sourceRepositoryRows.js";
import { pagePath, readableDocuments } from "./documentAccess.js";
import { readableFileVersion } from "./fileVersions.js";
import { checkedPdfAnchor } from "./pdfAnchor.js";
import { QUESTION_FORGET_JOB, readerQuestionOf, type FrozenReaderQuestion } from "./questionContract.js";
import { forgetQuestionText } from "./questionForgetting.js";
import { areaMaterial, charactersOf, citedPages, documentMaterial, passageMaterial, QUESTION_ISOLATION, questionPrompt, type QuestionMaterial } from "./questionText.js";
import { anchorAgrees } from "./quoteProof.js";

/*
 * A question about a PDF, as one closed Agent Run of the person's personal
 * Assistant in their Personal Space: no conversation, tools, memory or
 * retrieval. The document's gate, the egress settings and the consent of its
 * source are asked before it is queued and again before it leaves. What it
 * was sent and answered is removed when the panel has it, and by itself.
 */

const DEADLINE_SECONDS = 300;
/** A question that nobody forgot is forgotten this long after it was asked. */
const KEPT_MS = 60 * 60_000;
/** How soon the job looks again while the question is being answered, or its end may still be writing. */
const LOOK_AGAIN_MS = 60_000;

export type Asked = z.output<typeof ReaderQuestionPreviewSchema>;

export const refuseQuestion = (code: ReaderQuestionRefusal, message: string, more: object = {}): HttpError =>
  new HttpError(code === "reader_model_withheld" || code === "reader_source_withheld" || code === "reader_no_responder" ? 409 : 422, message, { detail: message, code, ...more });

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const requestHash = (prompt: string, instruction: string) => hashOf([prompt, instruction]);
/** Of all that says where the place is, what it reads and what stands around it, because an answer is saved there as proven. */
export const placeHash = (anchor: PdfAnchor) => hashOf([anchor.target, anchor.parts, anchor.quote, anchor.text_source]);

// ---- What is sent ----

/** Reads the pages and takes from them what is asked about. It reads the PDF, so it runs outside of any transaction. */
export async function questionMaterial(config: ServerConfig, identity: SpaceUserIdentity, asked: Asked): Promise<QuestionMaterial> {
  const db = dbPool(config), { anchor } = asked;
  await readableFileVersion(db, identity, asked.version_id);
  if (asked.history.reduce((sum, each) => sum + each.question.length + each.answer.length, 0) > READER_QUESTION_LIMITS.history_characters
    || asked.kind === "ask" && !asked.question || anchor?.target === "page" || !READER_QUESTION_KINDS[anchor === null ? "document" : anchor.target as "text" | "area"].includes(asked.kind)) {
    throw refuseQuestion("reader_question_invalid", "This cannot be asked about this place.");
  }
  if (anchor) checkedPdfAnchor(anchor.target === "area" ? "area" : "highlight", anchor);
  const title = (await readableDocuments(db, identity, [{ document_type: "file_version", document_id: asked.version_id }])).values().next().value?.title ?? "";
  const read = await readPdfPages(db, config, { space_id: identity.spaceId, id: asked.version_id }, anchor ? anchor.parts.map((part) => part.page_index) : { all: READER_QUESTION_LIMITS.pages });
  if (!read) throw refuseQuestion("reader_document_unreadable", "The PDF could not be read.");
  if (anchor) {
    if (!anchorAgrees(anchor, read.pages)) throw refuseQuestion("reader_quote_unproven", "The selected text was not found in the PDF at this place.");
    return anchor.target === "area" ? areaMaterial(title, anchor, read.pages) : passageMaterial(title, anchor, read.pages);
  }
  const material = documentMaterial(title, read.pages), characters = charactersOf(material);
  if (read.page_count > READER_QUESTION_LIMITS.pages || characters > READER_QUESTION_LIMITS.characters) {
    throw refuseQuestion("reader_document_too_long", "The document is too long to be asked about as a whole.", { pages: read.page_count, characters });
  }
  if (!characters) throw refuseQuestion("reader_no_text", "The document has no text that can be read.");
  return material;
}

// ---- Who answers ----

type Target = NonNullable<Awaited<ReturnType<typeof personalAssistantChoices>>>;
interface Responder extends ReaderQuestionResponder { agentId: string; spaceId: string; modelOptionId: string }

/** The Assistant's own runtimes that can run confined, and the one that this panel or else the Assistant is set to. */
async function respondersOf(db: Queryable, config: ServerConfig, userId: string, chosen: Asked["responder"]): Promise<{ target: Target | null; responder: Responder | null }> {
  const all = await personalAssistantChoices(db, config, userId);
  if (!all) return { target: null, responder: null };
  const hosts = new Map((await db.query<{ id: string; kind: string; capabilities_json: unknown }>(
    "SELECT id, kind, capabilities_json FROM hosts WHERE id = ANY($1::varchar[])", [all.choices.map((choice) => choice.hostId)])).rows.map((host) => [host.id, host]));
  const target = { ...all, choices: all.choices.filter((choice) => !readOnlyWorkspaceHostRefusal("read", null, hosts.get(choice.hostId)?.kind, hosts.get(choice.hostId)?.capabilities_json)) };
  const selection = chosen ? { mode: "cli" as const, runtime_profile_id: chosen.runtime_profile_id, model: chosen.model, fallback: false }
    : normalizeWechatReplyModel(await personalAssistantModel(db, userId, await personalAssistantSession(db, userId)), target.choices);
  const candidate = personalCandidates(target, selection);
  return { target, responder: candidate && {
    agentId: target.agentId, spaceId: target.spaceId, runtime_profile_id: candidate.choice.id, name: candidate.choice.name, model: candidate.model,
    model_name: candidate.choice.models.find((model) => model.id === candidate.model)?.name ?? candidate.model, takes_images: candidate.choice.takesImages,
    modelOptionId: candidate.choice.modelOptionId ?? "model",
  } };
}

// ---- Whether it may be sent ----

/** The Source connections that this person reads the version through; empty when there is a place that needs none. */
async function connectionsOf(db: Queryable, spaceId: string, version: ReadableVersion): Promise<SourceConnectionRow[]> {
  const items = version.uses.filter(({ use }) => use.kind === "source_item").map(({ use }) => use.id);
  if (items.length < version.uses.length) return [];
  const { rows } = await db.query<SourceConnectionRow & { of_item: string }>(
    `SELECT i.id AS of_item, c.* FROM source_items i JOIN source_connections c ON c.space_id = i.space_id AND c.id = i.connection_id WHERE i.space_id = $1 AND i.id = ANY($2::varchar[])`, [spaceId, items]);
  return new Set(rows.map((row) => row.of_item)).size < new Set(items).size ? [] : rows;
}

/** Throws unless content of this document may go to this model now. With `hold` the settings stay as they are until the transaction ends. */
async function assertMayBeSent(
  db: Queryable, identity: SpaceUserIdentity, versionId: string, responder: { spaceId: string; agentId: string; runtime_profile_id: string; model: string } | null, hold: boolean,
): Promise<{ version: ReadableVersion; notify: boolean }> {
  const personal = responder?.spaceId ?? await personalAssistantSpace(db, identity.userId) ?? identity.spaceId;
  if (hold) await lockSourceSpaces(db, identity.userId, [identity.spaceId, personal]);
  let notify = false;
  for (const space of new Set([personal, identity.spaceId])) {
    const asked = await sourceVerdict(db, identity.userId, personal, space, false);
    if (asked.verdict === "not_space_member") throw new HttpError(404, "Document not found");
    if (asked.verdict) throw refuseQuestion("reader_model_withheld", "The settings of this Space do not let its content reach a model.");
    notify = space === identity.spaceId && asked.notify;
  }
  const version = await readableFileVersion(db, identity, versionId), connections = responder ? await connectionsOf(db, identity.spaceId, version) : [];
  if (connections.length) {
    const destination = await resolveAgentPromptEgressDestination(db, responder!.spaceId, responder!.agentId, responder!.runtime_profile_id, responder!.model);
    let refused = false;
    for (const connection of connections) {
      try { await assertSourceEgressAllowedForDestination(db, connection, destination); refused = false; break; }
      catch (error) { if (!(error instanceof HttpError)) throw error; refused = true; }
    }
    if (refused) throw refuseQuestion("reader_source_withheld", "The source of this document does not let its content reach this model.");
  }
  return { version, notify };
}

export async function previewQuestion(config: ServerConfig, identity: SpaceUserIdentity, body: unknown): Promise<ReaderQuestionPreviewResult> {
  const parsed = ReaderQuestionPreviewSchema.safeParse(body);
  if (!parsed.success) throw refuseQuestion("reader_question_invalid", "This cannot be asked about this place.");
  const db = dbPool(config), asked = parsed.data;
  await readableFileVersion(db, identity, asked.version_id);
  const { target, responder } = await respondersOf(db, config, identity.userId, asked.responder);
  await assertMayBeSent(db, identity, asked.version_id, responder, false);
  const material = await questionMaterial(config, identity, asked);
  const { agentId: _agent, spaceId: _space, modelOptionId: _option, ...shown } = responder ?? {} as Partial<Responder>;
  return {
    title: material.title, pages: material.pages, passage: material.passage, before: material.before, after: material.after, characters: charactersOf(material),
    image: material.about !== "area" ? "none" : responder?.takes_images ? "sent" : "not_taken",
    responder: responder && shown as ReaderQuestionResponder,
    responders: target?.choices.map((choice) => ({ runtime_profile_id: choice.id, name: choice.name, takes_images: choice.takesImages, models: choice.models.map(({ id, name }) => ({ id, name })) })) ?? [],
    answer_space_id: target?.spaceId ?? await personalAssistantSpace(db, identity.userId) ?? identity.spaceId,
  };
}

// ---- Asking ----

/** Queues the question in the caller's transaction. `material` was read before it, for exactly this request. */
export async function askQuestion(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, asked: Asked & { image_id?: string }, material: QuestionMaterial): Promise<{ question_id: string; answer_space_id: string }> {
  const { responder } = await respondersOf(db, config, identity.userId, asked.responder);
  if (!responder) throw refuseQuestion("reader_no_responder", "Your personal Assistant has no model that can answer now. Choose one.");
  const { version, notify } = await assertMayBeSent(db, identity, asked.version_id, responder, true);
  if (material.about !== "area" && asked.image_id) throw refuseQuestion("reader_question_invalid", "Only an area has a picture.");
  const image = material.about === "area" && responder.takes_images ? asked.image_id ?? null : null, personal = { spaceId: responder.spaceId, userId: identity.userId };
  if (material.about === "area" && responder.takes_images && !(image && await new ConversationInputService(db, config).getPendingPng(personal.spaceId, personal.userId, image, READER_QUESTION_LIMITS.image_bytes))) throw refuseQuestion("reader_image_missing", "The picture of the area did not arrive. Try again.");
  // Without its picture an area without words is nothing.
  if (material.about === "area" && !image && !material.passage) throw refuseQuestion("reader_no_text", "There is no text in this area, and this model takes no pictures.");
  const prompt = questionPrompt(material, asked, image !== null);
  const model = { id: responder.modelOptionId, type: "select" as const, category: "model", value: responder.model };
  const frozen: FrozenReaderQuestion = {
    document: { space_id: identity.spaceId, version_id: asked.version_id }, about: material.about, kind: asked.kind, place: asked.anchor && placeHash(asked.anchor),
    pages: material.pages.map((page) => page.page_index), image_id: image, agent_id: responder.agentId, runtime_profile_id: responder.runtime_profile_id,
    profile_hash: await nativeProfileFingerprint(db, responder.runtime_profile_id), model, request_hash: requestHash(prompt, QUESTION_ISOLATION), forgotten: false,
  };
  const run = await new PgRunRepository(db, config).createQueuedRunWithBudgetAdmission({
    execution_kind: "agent", space_id: personal.spaceId, user_id: personal.userId, agent_id: responder.agentId, allow_system_assistant: true,
    runtime_profile_id: responder.runtime_profile_id, runtime_profile_selection_source: "explicit",
    mode: "live", run_type: "agent", trigger_origin: "manual", visibility: "private", capabilities_json: [], scenario_tool_allowance: [], prompt, instruction: QUESTION_ISOLATION,
    // One directory for all questions of the person. It is only ever mounted read-only, so it stays empty.
    model_override_json: { ...sessionConfigRunOverride({ selections: [model], dropped: [], source: "request" }), workspace: { kind: "managed", agent_id: responder.agentId, container: { kind: "conversation", conversation_id: responder.agentId } } },
    contract_snapshot: {
      source: { kind: "direct", id: null }, workflow_input_json: { reader_question: frozen }, policy_context_json: createManagedExecutionPolicy("reader_question", false),
      workspace_access: "read", max_attempts: 1, max_duration_seconds: DEADLINE_SECONDS, risk_level: "low", route_hints_json: { owner_domain: "reader", stage: "question" },
    },
  });
  await closeReadingContext(db, personal, run.id, responder.agentId, responder.runtime_profile_id);
  await recordAgentDataRead(db, {
    spaceId: identity.spaceId, ownerUserId: identity.userId, runId: run.id, agentId: responder.agentId, actionId: "reader.question.ask", resourceType: "file", resourceIds: [version.file_id],
    dataClass: identity.spaceId === personal.spaceId ? "personal" : "non_sensitive", grantId: null,
  });
  if (identity.spaceId !== personal.spaceId) {
    const pointers = version.uses.map(({ use }) => ({ resource_type: use.kind === "source_item" ? "source_item" : "artifact", id: use.id }));
    await recordRunContentEgress(db, {
      sourceSpaceId: identity.spaceId, actorUserId: identity.userId, personalSpaceId: personal.spaceId, runId: run.id, sourcePointers: pointers, groups: singletonGroups(pointers), notify, catalogRoot: config.catalogRoot, config,
    });
  }
  const jobs = new PgJobQueueRepository(db), of = { space_id: personal.spaceId, user_id: personal.userId, payload: { run_id: run.id } };
  await jobs.enqueue({ job_type: "agent_run", agent_id: responder.agentId, max_attempts: 1, ...of });
  await jobs.enqueue({ job_type: QUESTION_FORGET_JOB, scheduled_at: new Date(Date.now() + KEPT_MS), ...of });
  return { question_id: run.id, answer_space_id: personal.spaceId };
}

/** The same questions right before it leaves, and that the Run is still exactly the one that was asked. */
export async function assertReaderQuestionDispatch(db: Queryable, config: ServerConfig, run: RunRecord): Promise<void> {
  const frozen = readerQuestionOf(run), userId = run.instructed_by_user_id;
  const stop = (message: string) => new RunPreparationError("reader_question_refused", message);
  if (!frozen || !userId || frozen.forgotten) throw stop("This question was already forgotten. Ask again.");
  if (run.agent_id !== frozen.agent_id || (run.runtime_profile_id ?? run.requested_runtime_profile_id) !== frozen.runtime_profile_id || run.session_id || run.project_id
    || requestHash(run.prompt ?? "", run.instruction ?? "") !== frozen.request_hash || conversationSelectedModel(run.model_override_json) !== frozen.model.value) {
    throw stop("The question is not the one that was asked. Nothing was sent.");
  }
  const { responder } = await respondersOf(db, config, userId, { runtime_profile_id: frozen.runtime_profile_id, model: frozen.model.value });
  if (!responder || responder.agentId !== frozen.agent_id || responder.spaceId !== run.space_id || await nativeProfileFingerprint(db, frozen.runtime_profile_id) !== frozen.profile_hash) {
    throw new RunPreparationError("reader_no_responder", "The chosen model cannot answer now. Nothing was sent.");
  }
  try {
    await assertMayBeSent(db, { spaceId: frozen.document.space_id, userId }, frozen.document.version_id, responder, true);
    await assertClosedReadingContext(db, run.space_id, run.id);
  } catch (error) {
    if (error instanceof HttpError) throw new RunPreparationError((error.responseBody as { code?: string } | undefined)?.code ?? "reader_question_refused", `${error.message} Nothing was sent.`);
    throw error;
  }
}

// ---- The answer ----

type QuestionRun = Pick<RunRecord, "id" | "space_id" | "status" | "output_json" | "error_json" | "contract_snapshot_json"> & { ended: boolean };
const ENDED = `(${HARD_TERMINAL_RUN_STATUSES.map((status) => `'${status}'`).join(", ")})`;

/** The person's own question about a document of this Space, whose gate the caller asks. */
export async function questionOf(db: Queryable, identity: SpaceUserIdentity, questionId: string, hold = false): Promise<{ run: QuestionRun; frozen: FrozenReaderQuestion }> {
  const run = (await db.query<QuestionRun>(
    `SELECT r.id, r.space_id, r.status, r.output_json, r.error_json, r.contract_snapshot_json, r.status IN ${ENDED} AS ended FROM runs r
      WHERE r.id = $1 AND r.instructed_by_user_id = $2 AND r.contract_snapshot_json #>> '{workflow_input_json,reader_question,document,space_id}' = $3${hold ? " FOR UPDATE" : ""}`,
    [questionId, identity.userId, identity.spaceId])).rows[0];
  const frozen = run && readerQuestionOf(run);
  if (!run || !frozen) throw new HttpError(404, "Question not found");
  return { run, frozen };
}

export async function questionAnswer(db: Queryable, identity: SpaceUserIdentity, questionId: string): Promise<ReaderQuestionAnswer> {
  const { run, frozen } = await questionOf(db, identity, questionId), versionId = frozen.document.version_id;
  const document = (await readableDocuments(db, identity, [{ document_type: "file_version", document_id: versionId }])).values().next().value;
  if (!document) throw new HttpError(404, "Question not found");
  const none = { question_id: run.id, text: null, citations: [], error_code: null };
  if (frozen.forgotten) return { ...none, status: "forgotten" };
  if (!run.ended) return { ...none, status: "working" };
  const text = objectValue(run.output_json).summary;
  if (run.status !== "succeeded" && run.status !== "degraded" || typeof text !== "string" || !text.trim()) {
    return { ...none, status: "failed", error_code: String((run.error_json as { error_code?: unknown } | null)?.error_code ?? "no_answer") };
  }
  const sent = new Set(frozen.pages);
  return {
    ...none, status: "answered", text: text.trim(),
    citations: citedPages(text).filter((page) => sent.has(page)).map((page) => ({ version_id: versionId, page_index: page, open_path: pagePath(document, page)! })),
  };
}

// ---- Forgetting ----

/** After the text: the picture lies in a file. */
export async function forgetQuestionPicture(config: ServerConfig, personalSpaceId: string, userId: string, frozen: FrozenReaderQuestion): Promise<void> {
  if (frozen.image_id) await new ConversationInputService(dbPool(config), config).deletePendingMedia(personalSpaceId, userId, frozen.image_id);
}

export function registerReaderQuestionJob(registry: JobHandlerRegistry, config: ServerConfig): void {
  if (!config.databaseUrl) return;
  registry.register(QUESTION_FORGET_JOB, async (job) => {
    const runId = String(job.payload.run_id);
    // Also of a question that was forgotten already: what the end of the Run wrote after that goes too.
    const frozen = await withQueryableTransaction(dbPool(config), async (tx) => {
      const run = (await tx.query<QuestionRun & { settling: boolean }>(
        `SELECT id, contract_snapshot_json, status IN ${ENDED} AS ended, coalesce(ended_at > now() - $3 * interval '1 millisecond', false) AS settling FROM runs WHERE id = $1 AND space_id = $2 FOR UPDATE`,
        [runId, job.space_id, LOOK_AGAIN_MS])).rows[0];
      const of = run && readerQuestionOf(run);
      if (!of) return null;
      if (!run.ended) throw new JobDeferredError("The question is still being answered", LOOK_AGAIN_MS);
      await forgetQuestionText(tx, runId);
      return { of, settling: run.settling };
    });
    if (frozen && job.user_id) await forgetQuestionPicture(config, job.space_id, job.user_id, frozen.of);
    if (frozen?.settling) throw new JobDeferredError("The end of the question may still be writing", LOOK_AGAIN_MS);
    return { forgotten: frozen !== null };
  });
}

/** Opens again every job that forgets a question and ended without having done it, however it ended. Its words stay until such a job is done. */
export async function reopenQuestionForgetting(db: Queryable): Promise<number> {
  return (await db.query(
    `UPDATE jobs SET status = 'pending', attempts = 0, scheduled_at = LEAST(scheduled_at, now()), claimed_by = NULL, claimed_at = NULL, started_at = NULL, heartbeat_at = NULL, completed_at = NULL, updated_at = now()
      WHERE job_type = $1 AND status IN ('failed', 'cancelled')`, [QUESTION_FORGET_JOB])).rowCount ?? 0;
}
