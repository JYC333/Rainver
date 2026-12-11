import { MODEL_PAGE_TOKEN_QUERY } from "../agents/personalModelPageToken.js";
import { PERSON_READ_CATALOG, type PersonalAccountReadRequest, type PersonalAccountReadResult, type PersonReadId } from "@rainver/protocol";
import { listReadableSpaces } from "../access/readableSpaces.js";
import { agentRunDetailPersonRead, agentRunListPersonRead, agentRunsPersonRead, myAgentsPersonRead, runtimeDefaultPersonRead } from "../agents/personReads.js";
import { calendarPersonReads } from "../calendar/personReads.js";
import { projectPersonReads } from "../projects/personReads.js";
import { projectWorkPersonReads } from "../projectWork/personReads.js";
import { inquiryPersonReads } from "../inquiry/personReads.js";
import { decisionPersonReads } from "../decisions/personReads.js";
import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { sessionPersonReads, voiceInputPersonRead } from "../sessions/personReads.js";
import { taskPersonReads } from "../tasks/personReads.js";
import { planPersonReads } from "../plans/personReads.js";
import { artifactPersonReads } from "../artifacts/personReads.js";
import { proposalPersonReads } from "../proposals/personReads.js";
import {
  runArtifactsPersonRead, runAttemptsPersonRead, runDetailPersonRead, runEvaluationsPersonRead, runFinalizationsPersonRead,
  runListPersonRead, runProposalsPersonRead, runEvaluationPersonRead, runFinalizationPersonRead, runStatusPersonRead, runVerificationsPersonRead,
} from "../runs/personReads.js";
import { roomConversationPersonReads, roomPersonReads } from "../rooms/personReads.js";
import { runRouteDecisionPersonRead } from "../routing/personReads.js";
import { networkProfilePersonReads } from "../networkProfiles/personReads.js";
import { providerCatalogPersonReads, providerTaskPoliciesPersonRead } from "../providers/personReads.js";
import { subscriptionQuotaPolicyPersonRead } from "../providers/subscriptionQuotaPolicy.js";
import { knowledgePersonReads } from "../knowledge/personReads.js";
import { focusAreaPersonReads } from "../focusAreas/personReads.js";
import { learningPersonReads } from "../learning/personReads.js";
import { notificationWebhookPolicyPersonRead, projectNotificationPersonRead } from "../notifications/personReads.js";
import { memoryPersonReads } from "../memory/personReads.js";
import { relationPersonReads } from "../relations/personReads.js";
import { academicPersonReads } from "../academic/personReads.js";
import { activityPersonReads } from "../activity/personReads.js";
import { jobHandlersPersonRead } from "../jobs/personReads.js";
import { readingPreferencePersonRead } from "../informationDigest/personReads.js";
import { readerAnnotationThreadsPersonRead, readerDocumentAnnotationsPersonRead, readerDocumentNotePersonRead, readerDocumentPersonRead, readerPositionPersonRead, readerSourceVersionPersonRead, readerSourceVersionsPersonRead } from "../reader/personReads.js";
import { screeningCriteriaPersonRead } from "../projectResearch/personReads.js";
import { knowledgeReviewSummaryPersonRead } from "../knowledgePromotion/personReads.js";
import { projectFolderPersonReads } from "../projectFolders/personReads.js";
import type { PersonReadEntry, PersonReadInput } from "./personReadEntry.js";

import { sourcePersonReads } from "../sources/personReads.js";
import { catalogPersonReads } from "../catalog/personReads.js";
import { agentRolePersonReads } from "../agentRoles/personReads.js";
import { spaceDetailPersonRead, spacePersonReads } from "../spaces/personReads.js";

type PersonReadTable = { [Id in PersonReadId]: PersonReadEntry<any> };
let table: PersonReadTable | undefined;

/**
 * Every catalog read, keyed by id. A catalog id without an entry does not
 * compile. Built on first use: the owning modules' route files import this
 * module's dependents, so an eager table would read them mid-initialization.
 */
export function personReads(): PersonReadTable {
  return table ??= {
    "projects.list": projectPersonReads.list,
    "projects.get": projectPersonReads.get,
    "projects.agents": projectPersonReads.agents,
    "projects.agent": projectPersonReads.agent,
    "projects.agent_candidates": projectPersonReads.agentCandidates,
    "projects.folders": projectFolderPersonReads.list,
    "projects.folder": projectFolderPersonReads.get,
    "projects.public_summaries": projectPersonReads.publicSummaries,
    "projects.public_summary": projectPersonReads.publicSummary,
    "projects.source_bindings": projectPersonReads.sourceBindings,
    "projects.source_extraction_profiles": projectPersonReads.sourceExtractionProfiles,
    "sources.providers": sourcePersonReads.providers,
    "sources.recipe_primitives": sourcePersonReads.recipePrimitives,
    "sources.custom_source_settings.space": sourcePersonReads.customSourceSpaceSettings,
    "catalog.summary": catalogPersonReads.summary,
    "catalog.agent_roles": catalogPersonReads.agentRoles,
    "agent_roles.list": agentRolePersonReads.list,
    "agent_roles.get": agentRolePersonReads.get,
    "agent_roles.versions": agentRolePersonReads.versions,
    "agent_roles.version": agentRolePersonReads.version,
    "providers.vendors": providerCatalogPersonReads.vendors,
    "jobs.handlers": jobHandlersPersonRead,
    "notifications.webhook_policy": notificationWebhookPolicyPersonRead,
    "conversation_inputs.voice": voiceInputPersonRead,
    "providers.subscription_quota_policy": subscriptionQuotaPolicyPersonRead,
    "providers.task_policies": providerTaskPoliciesPersonRead,
    "agents.runtime_default": runtimeDefaultPersonRead,
    "reading.preference": readingPreferencePersonRead,
    "reader.documents.position": readerPositionPersonRead,
    "reader.documents.get": readerDocumentPersonRead,
    "reader.documents.note": readerDocumentNotePersonRead,
    "reader.documents.annotations": readerDocumentAnnotationsPersonRead,
    "reader.annotations.threads": readerAnnotationThreadsPersonRead,
    "reader.source_versions.list": readerSourceVersionsPersonRead,
    "reader.source_versions.get": readerSourceVersionPersonRead,
    "providers.presets": providerCatalogPersonReads.presets,
    "network_profiles.list": networkProfilePersonReads.list,
    "network_profiles.get": networkProfilePersonReads.get,
    "sources.project_items": sourcePersonReads.projectItems,
    "sources.items.list": sourcePersonReads.items,
    "sources.items.get": sourcePersonReads.item,
    "sources.evidence.list": sourcePersonReads.evidenceList,
    "sources.evidence.get": sourcePersonReads.evidence,
    "spaces.get": spaceDetailPersonRead,
    "spaces.members": spacePersonReads.members,
    "spaces.snapshot_defaults": spacePersonReads.snapshotDefaults,
    "spaces.content_egress": spacePersonReads.contentEgress,
    "projects.overview": projectPersonReads.overview,
    "projects.board": projectWorkPersonReads.board,
    "inquiry.threads.list": inquiryPersonReads.threads,
    "inquiry.threads.get": inquiryPersonReads.thread,
    "projects.summary": projectPersonReads.summary,
    "projects.brief_versions": projectPersonReads.briefVersions,
    "projects.brief_versions.active": projectPersonReads.activeBrief,
    "projects.instruction_versions": projectPersonReads.instructionVersions,
    "projects.instruction_versions.active": projectPersonReads.activeInstruction,
    "projects.attention": projectPersonReads.attention,
    "projects.members": projectPersonReads.members,
    "projects.readers": projectPersonReads.readers,
    "projects.notification_preferences": projectNotificationPersonRead,
    "inquiry.threads.problem": inquiryPersonReads.problem,
    "inquiry.threads.iterations": inquiryPersonReads.iterations,
    "inquiry.threads.revisions": inquiryPersonReads.revisions,
    "inquiry.threads.steps": inquiryPersonReads.steps,
    "inquiry.threads.work_events": inquiryPersonReads.workEvents,
    "inquiry.open_steps": inquiryPersonReads.openSteps,
    "inquiry.focus": inquiryPersonReads.focus,
    "inquiry.workspace_access": inquiryPersonReads.workspaceAccess,
    "research.screening_criteria": screeningCriteriaPersonRead,
    "knowledge.candidates.review_summary": knowledgeReviewSummaryPersonRead,
    "inquiry.threads.tasks": inquiryPersonReads.threadTasks,
    "inquiry.threads.tasks.result": inquiryPersonReads.threadTaskResult,
    "inquiry.workspace_threads": inquiryPersonReads.workspaceThreads,
    "decisions.cases.list": decisionPersonReads.cases,
    "decisions.cases.get": decisionPersonReads.case,
    "tasks.mine": taskPersonReads.mine,
    "agents.mine": myAgentsPersonRead,
    "agents.runs.list": agentRunListPersonRead,
    "agents.runs.get": agentRunDetailPersonRead,
    "agents.agent_runs": agentRunsPersonRead,
    "tasks.get": taskPersonReads.get,
    "tasks.list": taskPersonReads.list,
    "tasks.artifacts": taskPersonReads.artifacts,
    "tasks.proposals": taskPersonReads.proposals,
    "tasks.evaluations": taskPersonReads.evaluations,
    "tasks.plan": taskPersonReads.plan,
    "plans.list": planPersonReads.list,
    "plans.get": planPersonReads.get,
    "tasks.runs": taskPersonReads.runs,
    "tasks.work": taskPersonReads.work,
    "tasks.work_history": taskPersonReads.workHistory,
    "tasks.inquiry_threads": inquiryPersonReads.taskThreads,
    "boards.list": taskPersonReads.boards,
    "boards.get": taskPersonReads.board,
    "boards.tasks": taskPersonReads.boardTasks,
    "calendar.events.list": calendarPersonReads.list,
    "calendar.events.get": calendarPersonReads.get,
    "artifacts.list": artifactPersonReads.list,
    "artifacts.get": artifactPersonReads.get,
    "runs.artifacts": runArtifactsPersonRead,
    "runs.list": runListPersonRead,
    "runs.get": runDetailPersonRead,
    "runs.status": runStatusPersonRead,
    "runs.attempts": runAttemptsPersonRead,
    "runs.verifications": runVerificationsPersonRead,
    "runs.evaluations": runEvaluationsPersonRead,
    "runs.finalizations": runFinalizationsPersonRead,
    "runs.evaluation": runEvaluationPersonRead,
    "runs.finalization": runFinalizationPersonRead,
    "runs.route_decision": runRouteDecisionPersonRead,
    "runs.proposals": runProposalsPersonRead,
    "rooms.list": roomPersonReads.list,
    "rooms.get": roomPersonReads.get,
    "rooms.conversations": roomConversationPersonReads.conversations,
    "rooms.conversation_messages": roomConversationPersonReads.messages,
    "proposals.list": proposalPersonReads.list,
    "proposals.get": proposalPersonReads.get,
    "sessions.list": sessionPersonReads.list,
    "sessions.get": sessionPersonReads.get,
    "sessions.messages": sessionPersonReads.messages,
    "notes.list": knowledgePersonReads.notes,
    "notes.get": knowledgePersonReads.note,
    "notes.links": knowledgePersonReads.links,
    "notes.backlinks": knowledgePersonReads.backlinks,
    "notes.block_backlinks": knowledgePersonReads.blockBacklinks,
    "notes.block_reference": knowledgePersonReads.blockReference,
    "notes.relation_graph": knowledgePersonReads.relationGraph,
    "knowledge.block_backlinks": knowledgePersonReads.citationBacklinks,
    "notes.revisions": knowledgePersonReads.revisions,
    "notes.promoted": knowledgePersonReads.promoted,
    "notes.shares": knowledgePersonReads.shares,
    "notes.collections": knowledgePersonReads.collections,
    "knowledge.items.list": knowledgePersonReads.items,
    "knowledge.items.get": knowledgePersonReads.item,
    "knowledge.items.relations": knowledgePersonReads.itemRelations,
    "knowledge.items.backlinks": knowledgePersonReads.itemBacklinks,
    "knowledge.claims.list": knowledgePersonReads.claims,
    "knowledge.claims.get": knowledgePersonReads.claim,
    "knowledge.claims.sources": knowledgePersonReads.claimSources,
    "knowledge.claims.relations": knowledgePersonReads.claimRelations,
    "knowledge.items.sources": knowledgePersonReads.itemSources,
    "knowledge.sources.list": knowledgePersonReads.sources,
    "knowledge.sources.get": knowledgePersonReads.source,
    "knowledge.sources.items": knowledgePersonReads.sourceItems,
    "knowledge.entity_links": knowledgePersonReads.entityLinks,
    "knowledge.object_relations": knowledgePersonReads.objectRelations,
    "knowledge.objects.note_links": knowledgePersonReads.objectNoteLinks,
    "relations.people.list": relationPersonReads.people,
    "relations.people.get": relationPersonReads.person,
    "relations.organizations.list": relationPersonReads.organizations,
    "relations.organizations.get": relationPersonReads.organization,
    "relations.identities": relationPersonReads.identities,
    "relations.notes": relationPersonReads.notes,
    "relations.affiliations": relationPersonReads.affiliations,
    "relations.search": relationPersonReads.search,
    "relations.source_links": relationPersonReads.sourceLinks,
    "academic.papers.list": academicPersonReads.papers,
    "academic.papers.get": academicPersonReads.paper,
    "academic.papers.authors": academicPersonReads.authors,
    "academic.papers.citations": academicPersonReads.citations,
    "academic.papers.cited_by": academicPersonReads.citedBy,
    "activity.list": activityPersonReads.list,
    "activity.get": activityPersonReads.get,
    "knowledge.object_profiles.list": knowledgePersonReads.objectProfiles,
    "knowledge.object_profiles.get": knowledgePersonReads.objectProfile,
    "focus_areas.list": focusAreaPersonReads.list,
    "focus_areas.get": focusAreaPersonReads.get,
    "focus_areas.contents": focusAreaPersonReads.contents,
    "learning.objectives.list": learningPersonReads.objectives,
    "projects.learning_objectives": learningPersonReads.projectObjectives,
    "learning.items.list": learningPersonReads.items,
    "projects.learning_items": learningPersonReads.projectItems,
    "memory.list": memoryPersonReads.list,
    "memory.get": memoryPersonReads.get,
    "memory.versions": memoryPersonReads.versions,
  };
}

type EntryRequest = Extract<PersonalAccountReadRequest, { kind: "entry" }>;
type EntryResult = Extract<PersonalAccountReadResult, { kind: "entry" }>;

/**
 * Runs one catalog read as `userId`, the way its browser route runs it. A
 * space read first requires the same active membership the route's session
 * check requires, with the same refusal. Refusals the read itself throws are
 * returned as status and detail, never as the route's internals.
 */
export async function readPersonEntry(
  db: Queryable, userId: string, request: EntryRequest, config?: ServerConfig,
  { redisplay, recordedRows, model, scan, spaces, prepared }: Pick<PersonReadInput, "redisplay" | "recordedRows" | "scan" | "spaces" | "prepared"> & {
    /** The Assistant's model read: an entry it reads by its own page alone (`modelSelector`) is not read here. */
    model?: true;
  } = {},
): Promise<EntryResult> {
  const entry = personReads()[request.read];
  try {
    if (!request.space_id) throw new HttpError(422, "space_id is required for this read");
    if (!(await listReadableSpaces(db, userId, [request.space_id])).length) {
      // The Space detail route hides whether a Space exists from non-members.
      if (entry === spaceDetailPersonRead) throw new HttpError(404, "Space not found");
      throw new HttpError(403, "Not a member of this space");
    }
    // Its access checked as the browser's is, its body left to the model's own page (`entryDelivery`).
    if (model && entry.modelSelector) return { ...request, result: null };
    // A model page's continuation (`page_token`) positions the model's own page, never the browser's read.
    const { [MODEL_PAGE_TOKEN_QUERY]: _token, ...query } = request.query ?? {};
    const result = await entry.read(entry.deps(db, config), { spaceId: request.space_id, userId }, {
      params: { ...request.params }, query, ...(redisplay && { redisplay }), ...(recordedRows && { recordedRows }), ...(scan && { scan }),
      ...(spaces && { spaces }), ...(model && { model }), ...(model && prepared !== undefined && { prepared }),
    });
    // The route's JSON body, not its in-memory objects (dates, class instances).
    return { ...request, result: JSON.parse(JSON.stringify(result ?? null)) };
  } catch (error) {
    if (error instanceof HttpError && error.statusCode < 500) {
      return { ...request, error: { status: error.statusCode, detail: error.message } };
    }
    throw error;
  }
}

export function personReadCatalog(): Extract<PersonalAccountReadResult, { kind: "catalog" }>["items"] {
  return PERSON_READ_CATALOG.map(({ id, route, scope, description }) => ({ read: id, route, scope, description }));
}
