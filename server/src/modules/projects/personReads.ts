import { HttpError, optionalString, parsePage, requiredString, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { ProjectAttentionService } from "./attentionService.js";
import { ProjectKernelService } from "./kernelService.js";
import { ProjectOverviewService } from "./overviewService.js";
import { namedOnly, personReadEntry, pointerAt, pointersOf, projectParam, type ReadPointer } from "../systemActions/personReadEntry.js";
import { PgProjectRepository } from "./repository.js";
import { briefCitations } from "../retrieval/objectSourceConnections.js";
import { ProjectSourceBindingService } from "./projectSourceBindingService.js";
import { ProjectAgentReadService } from "./projectAgents.js";
import { projectReaders } from "./access.js";

const deps = (db: Queryable) => new PgProjectRepository(db);

/**
 * An attention item names the object it is about and any other object whose
 * content it carries (`subject_refs`); each, canonically keyed, is a pointer.
 */
function attentionSources(item: unknown): Array<ReadPointer | null> {
  const value = item as { source_type?: unknown; subject_refs?: unknown } | null;
  const type = value?.source_type;
  // Subjects that are present but not a list cannot be attributed.
  if (value?.subject_refs !== undefined && value.subject_refs !== null && !Array.isArray(value.subject_refs)) return [null];
  const subjects = Array.isArray(value?.subject_refs) ? value.subject_refs : [];
  return [
    typeof type === "string" && type ? pointerAt(type, item, "source_id") : null,
    ...subjects.map(ref => {
      const subject = ref as { resource_type?: unknown } | null;
      return typeof subject?.resource_type === "string" && subject.resource_type ? pointerAt(subject.resource_type, ref) : null;
    }),
  ];
}

const kernel = (db: Queryable) => new ProjectKernelService(db);
const projectId = (params: Record<string, string | undefined>) => requiredString(params.projectId, "project_id");
const projectAgentDeps = (db: Queryable) => new ProjectAgentReadService(db);
const agentPointers = (row: unknown, input: Parameters<typeof projectParam>[0]) => [
  projectParam(input), pointerAt("agent", row, "agent_id"),
];
const linkedAgentPointers = (row: unknown, input: Parameters<typeof projectParam>[0]) => [
  ...agentPointers(row, input), ...pointersOf("room", row, "rooms", "room_id"),
];

/**
 * A Brief version restates what its `source_refs` cite, so those are its
 * pointers too, read by the one parser its Source lineage uses
 * (`briefCitations`: each cited object by canonical type and id, and the
 * Source connection a citation came through). The version's own pointer
 * carries that lineage, so a citation whose lineage does not release it
 * keeps the row on the card; citations that cannot be parsed cannot be
 * attributed. A version withheld from the reader (`content_withheld`) shows
 * no citation, and its own pointer still carries every one.
 */
const citationPointers = (row: unknown): Array<ReadPointer | null> => {
  const cited = (row as { content_withheld?: unknown } | null)?.content_withheld === true ? []
    : briefCitations((row as { source_refs?: unknown } | null)?.source_refs);
  return cited ? cited.flatMap(citation => [
    { resource_type: citation.ref.resource_type, id: citation.ref.id },
    ...(citation.connection ? [{ resource_type: "source_connection", id: citation.connection }] : []),
  ]) : [null];
};
const briefRowPointers = (row: unknown) => [pointerAt("project_brief_version", row), ...citationPointers(row)];
const publicationPointers = (row: unknown) => [
  pointerAt("project_public_summary", row, "project_id"),
  namedOnly(pointerAt("project", row, "project_id")),
  ...citationPointers(row),
];
const briefPointers = (row: unknown, input: Parameters<typeof projectParam>[0]): Array<ReadPointer | null> => [projectParam(input), ...briefRowPointers(row)];
const instructionPointers = (row: unknown, input: Parameters<typeof projectParam>[0]) => [projectParam(input), pointerAt("project_instruction_version", row)];

export const projectPersonReads = {
  agents: personReadEntry({
    id: "projects.agents", resource: "agent", url: "/api/v1/projects/:projectId/agents",
    deps: projectAgentDeps, limitQuery: true, pointers: linkedAgentPointers,
    read: (service, identity, { params, query }) =>
      service.list(identity, projectId(params), { ...parsePage(query, 50), q: optionalString(query.q) ?? null }),
  }),
  agent: personReadEntry({
    id: "projects.agent", resource: "agent", url: "/api/v1/projects/:projectId/agents/:agentId",
    deps: projectAgentDeps, pointers: linkedAgentPointers,
    read: async (service, identity, { params }) => {
      const agent = await service.get(identity, projectId(params), requiredString(params.agentId, "agent_id"));
      if (!agent) throw new HttpError(404, "Agent not found");
      return agent;
    },
  }),
  agentCandidates: personReadEntry({
    id: "projects.agent_candidates", resource: "agent", url: "/api/v1/projects/:projectId/agent-candidates",
    deps: projectAgentDeps, limitQuery: true, pointers: agentPointers,
    read: (service, identity, { params, query }) =>
      service.candidates(identity, projectId(params), { ...parsePage(query, 50), q: optionalString(query.q) ?? null }),
  }),
  list: personReadEntry({
    id: "projects.list", resource: "project", limitQuery: true, url: "/api/v1/projects", deps,
    read: (repository, identity, { query: q }) => {
      const { limit, offset } = parsePage(q, 50);
      const status = optionalString(q.status);
      if (status && !["active", "archived"].includes(status)) throw new HttpError(422, "status must be active or archived");
      return repository.list(identity, { status, limit, offset });
    },
  }),
  get: personReadEntry({
    id: "projects.get", resource: "project", url: "/api/v1/projects/:projectId", deps,
    read: async (repository, identity, { params }) => {
      const project = await repository.get(identity, params.projectId ?? "");
      if (!project) throw new HttpError(404, "Project not found");
      return project;
    },
  }),
  publicSummaries: personReadEntry({
    id: "projects.public_summaries", resource: "project_public_summary", limitQuery: true, sourceGatedPage: true,
    url: "/api/v1/projects/public-summaries", deps, pointers: publicationPointers,
    read: (repository, identity, { query }) => repository.listPublicSummaries(identity, parsePage(query, 50)),
  }),
  publicSummary: personReadEntry({
    id: "projects.public_summary", resource: "project_public_summary",
    url: "/api/v1/projects/:projectId/public-summary", deps, pointers: publicationPointers,
    read: async (repository, identity, { params }) => {
      const summary = await repository.getPublicSummary(identity, params.projectId ?? "");
      if (!summary) throw new HttpError(404, "Project public summary not found");
      return summary;
    },
  }),
  sourceBindings: personReadEntry({
    id: "projects.source_bindings", resource: "project_source_binding",
    url: "/api/v1/projects/:projectId/sources/bindings",
    deps: (db: Queryable) => db,
    // The row carries Project routing settings and only names its Source channel.
    pointers: row => [
      pointerAt("project_source_binding", row),
      pointerAt("project", row, "project_id"),
      namedOnly(pointerAt("source_channel", row, "source_channel_id")),
    ],
    read: (db, identity, { params, query }) => withReadSnapshot(db, tx =>
      new ProjectSourceBindingService(tx).listBindings(identity, {
        projectId: projectId(params), sourceChannelId: optionalString(query.source_channel_id),
      })),
  }),
  sourceExtractionProfiles: personReadEntry({
    id: "projects.source_extraction_profiles", resource: "extraction_profile",
    url: "/api/v1/projects/:projectId/sources/extraction-profiles",
    deps: (db: Queryable) => new ProjectSourceBindingService(db),
    pointers: (row, input) => [pointerAt("extraction_profile", row, "key"), projectParam(input)],
    read: (service, identity, { params }) => service.listExtractionProfiles(identity, projectId(params)),
  }),
  overview: personReadEntry({
    id: "projects.overview", resource: "project", url: "/api/v1/projects/:projectId/overview",
    // The Project, its brief with every citation (as a Brief version read attributes it, so the goal
    // derived from it is released only as the Brief is), each attention item's source and each running Operation.
    pointers: row => {
      const body = row as { project?: unknown; brief?: unknown; attention?: unknown; in_progress?: unknown } | null;
      if (!body || !Array.isArray(body.attention) || !Array.isArray(body.in_progress)) return null;
      return [
        pointerAt("project", body.project),
        ...(body.brief ? briefRowPointers(body.brief) : []),
        ...body.attention.flatMap(item => attentionSources(item)),
        ...body.in_progress.map(operation => pointerAt("project_operation", operation)),
      ];
    },
    deps: (db, config) => new ProjectOverviewService(db, config),
    read: (service, identity, { params }) => service.getOverview(identity, requiredString(params.projectId, "project_id"), "personal"),
  }),
  briefVersions: personReadEntry({
    id: "projects.brief_versions", resource: "project_brief_version", url: "/api/v1/projects/:projectId/brief-versions", deps: kernel,
    pointers: briefPointers,
    read: (service, identity, { params }) => service.listBriefVersions(identity, projectId(params)),
  }),
  activeBrief: personReadEntry({
    id: "projects.brief_versions.active", resource: "project_brief_version", url: "/api/v1/projects/:projectId/brief-versions/active", deps: kernel,
    pointers: briefPointers,
    read: (service, identity, { params }) => service.getActiveBriefVersion(identity, projectId(params)),
  }),
  instructionVersions: personReadEntry({
    id: "projects.instruction_versions", resource: "project_instruction_version", url: "/api/v1/projects/:projectId/instruction-versions", deps: kernel,
    pointers: instructionPointers,
    read: (service, identity, { params }) => service.listInstructionVersions(identity, projectId(params)),
  }),
  activeInstruction: personReadEntry({
    id: "projects.instruction_versions.active", resource: "project_instruction_version", url: "/api/v1/projects/:projectId/instruction-versions/active", deps: kernel,
    pointers: instructionPointers,
    read: (service, identity, { params }) => service.getActiveInstructionVersion(identity, projectId(params)),
  }),
  attention: personReadEntry({
    id: "projects.attention", resource: "project", url: "/api/v1/projects/:projectId/attention",
    // The Project, the object each item is about and every object whose content it carries, as the overview's.
    pointers: (row, input) => [projectParam(input), ...attentionSources(row)],
    deps: (db, config) => new ProjectAttentionService(db, config),
    read: (service, identity, { params }) => service.listAttentionItems(identity, projectId(params), "personal"),
  }),
  summary: personReadEntry({
    id: "projects.summary", resource: "project", url: "/api/v1/projects/:projectId/summary", deps,
    // Counts only; the pointer is the Project they describe.
    pointers: row => [pointerAt("project", row, "project_id")],
    read: (repository, identity, { params }) => repository.summary(identity, params.projectId ?? ""),
  }),
  members: personReadEntry({
    id: "projects.members", resource: "project_member", url: "/api/v1/projects/:projectId/members",
    deps: (db: Queryable) => db,
    pointers: (row, input) => [
      projectParam(input), pointerAt("project_member", row), namedOnly(pointerAt("user", row, "user_id")),
    ],
    read: (db, identity, { params }) => withReadSnapshot(db,
      tx => new PgProjectRepository(tx).listMembers(identity, params.projectId ?? "")),
  }),
  readers: personReadEntry({
    id: "projects.readers", resource: "project", url: "/api/v1/projects/:projectId/readers",
    deps: (db: Queryable) => db,
    pointers: (row, input) => [projectParam(input), ...pointersOf("user", row, "readers", "user_id")],
    read: async (db, identity, { params }) => {
      const readers = await projectReaders(db, identity.spaceId, params.projectId ?? "");
      if (!readers.some(reader => reader.user_id === identity.userId)) throw new HttpError(404, "Project not found");
      return { readers };
    },
  }),
};
