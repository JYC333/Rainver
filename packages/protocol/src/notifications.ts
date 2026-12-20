import { z } from "zod";
import type { RunStatus } from "./runOrchestration.js";
import type { KeyboardShortcutPreference } from "./auth.js";
import type { MessageActionPreview, MessageOut } from "./memorySessions.js";
import type { ReaderAppearance } from "./reader.js";

export type WechatConnectorStatus = "disconnected" | "awaiting_message" | "connected";

export interface WechatConnectorState {
  status: WechatConnectorStatus;
}

export interface WechatBindingChallenge {
  id: string;
  qr_content: string;
  expires_at: string;
}

export interface WechatBindingProgress {
  status: "waiting" | "scanned" | "pin_required" | "expired" | "already_bound" | "awaiting_message";
}

export interface ProjectNotificationPreferences {
  in_app: true;
  wechat: boolean;
}

export const PersonalAssistantModelSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("automatic") }).strict(),
  z.object({
    mode: z.literal("cli"),
    runtime_profile_id: z.string().uuid(),
    model: z.string().trim().min(1).max(256),
    fallback: z.boolean(),
  }).strict(),
]);

export type WechatReplyModel = z.infer<typeof PersonalAssistantModelSchema>;

export interface WechatReplyModelOption {
  mode: "cli";
  id: string;
  name: string;
  models: Array<{ id: string; name: string }>;
  /** Advertised free models available within this same runtime binding. */
  free_model_ids: string[];
}

export interface WechatReplyModelSettings {
  selection: WechatReplyModel;
  options: WechatReplyModelOption[];
  availability: "not_connected" | "uninitialized" | "ready";
  /** Null before an accepted assistant reply. A null model means execution evidence was unavailable. */
  last_reply: { model: string | null } | null;
}

export type PersonalAssistantModelSettings = Pick<WechatReplyModelSettings, "selection" | "options"> & {
  ready: boolean;
};

export interface PersonalAssistantProject {
  id: string;
  space_id: string;
  name: string;
  space_name: string;
  status: "active" | "archived";
}

export const PERSONAL_ACCOUNT_READ_ACTION = "personal.account.read" as const;

/**
 * Person reads that a signed-in browser route and the Web personal Assistant
 * serve through one server function. `route` is the browser entry; the
 * Assistant passes the same path params and query values. Each read runs with
 * one Space the person is an active member of, as the route's session does.
 * `scope` says where rows come from: `space` reads return rows of that Space
 * only; `account` reads return rows from every Space the person belongs to,
 * each row naming its own `space_id`.
 */
export const PERSON_READ_CATALOG = [
  { id: "projects.list", route: "GET /api/v1/projects", scope: "space", description: "Projects in one Space. query: status (active|archived), limit (1-200), offset" },
  { id: "projects.get", route: "GET /api/v1/projects/:projectId", scope: "space", description: "One Project's details. params: projectId" },
  { id: "projects.agents", route: "GET /api/v1/projects/:projectId/agents", scope: "space", description: "List readable Agents linked to a Project and their Rooms you can see. params: projectId; query: q, limit, offset" },
  { id: "projects.agent", route: "GET /api/v1/projects/:projectId/agents/:agentId", scope: "space", description: "Read one Agent link and its visible Rooms in a Project. params: projectId, agentId" },
  { id: "projects.folders", route: "GET /api/v1/projects/:projectId/folders", scope: "space", description: "List one Project's Folders the person can read (primary first, then most recently updated). The model receives each Folder's id, Project id, kind (code, data or docs), status (active, archived or stale) and whether it is the Project's primary Folder — never its name, description, repository URL, branch, locations or metadata. params: projectId; query: status, limit (1-200, default 50), offset" },
  { id: "projects.folder", route: "GET /api/v1/projects/:projectId/folders/:folderId", scope: "space", description: "One Project Folder the person can read. The model receives its id, Project id, kind, status and whether it is the Project's primary Folder — never its name, description, repository URL, branch, locations or metadata. params: projectId, folderId" },
  { id: "projects.agent_candidates", route: "GET /api/v1/projects/:projectId/agent-candidates", scope: "space", description: "List Agents eligible to link to a Project under your access. params: projectId; query: q, limit, offset" },
  { id: "projects.overview", route: "GET /api/v1/projects/:projectId/overview", scope: "space", description: "One Project's overview: goal, current state, attention items and running work. params: projectId" },
  { id: "projects.board", route: "GET /api/v1/projects/:projectId/board", scope: "space", description: "One Project's Task board with its columns and cards. params: projectId; query: view (pulse for recently moving cards)" },
  { id: "inquiry.threads.list", route: "GET /api/v1/projects/:projectId/inquiry/threads", scope: "space", description: "One Project's Inquiry threads (its open questions and discussions). params: projectId" },
  { id: "inquiry.threads.get", route: "GET /api/v1/projects/:projectId/inquiry/threads/:threadId", scope: "space", description: "One Inquiry thread with its current judgment. params: projectId, threadId" },
  { id: "projects.summary", route: "GET /api/v1/projects/:projectId/summary", scope: "space", description: "One Project's counts: Tasks by status, Folders and recent activity. params: projectId" },
  { id: "projects.brief_versions", route: "GET /api/v1/projects/:projectId/brief-versions", scope: "space", description: "Every version of one Project's Brief (goal, scope, success, constraints, assumptions), newest first, with its review state. params: projectId" },
  { id: "projects.brief_versions.active", route: "GET /api/v1/projects/:projectId/brief-versions/active", scope: "space", description: "One Project's published Brief, or null when none is published. params: projectId" },
  { id: "projects.instruction_versions", route: "GET /api/v1/projects/:projectId/instruction-versions", scope: "space", description: "Every version of one Project's Agent instruction, newest first, with its review state. params: projectId" },
  { id: "projects.instruction_versions.active", route: "GET /api/v1/projects/:projectId/instruction-versions/active", scope: "space", description: "One Project's published Agent instruction, or null when none is published. params: projectId" },
  { id: "projects.attention", route: "GET /api/v1/projects/:projectId/attention", scope: "space", description: "What in one Project needs the person now: gates, blocked work and reviews, each with why. params: projectId" },
  { id: "projects.members", route: "GET /api/v1/projects/:projectId/members", scope: "space", description: "List the Project's active membership records and roles. params: projectId" },
  { id: "projects.readers", route: "GET /api/v1/projects/:projectId/readers", scope: "space", description: "List the people currently authorized to read a Project the person can read. params: projectId" },
  { id: "projects.notification_preferences", route: "GET /api/v1/projects/:projectId/notification-preferences", scope: "space", description: "Read the person's in-app and WeChat notification preferences for one readable Project. params: projectId" },
  { id: "inquiry.threads.problem", route: "GET /api/v1/projects/:projectId/inquiry/threads/:threadId/problem", scope: "space", description: "One Inquiry thread's problem work: method, rounds and recorded steps. params: projectId, threadId; query: limit, before_step, before_closeout" },
  { id: "inquiry.threads.iterations", route: "GET /api/v1/projects/:projectId/inquiry/threads/:threadId/iterations", scope: "space", description: "One Inquiry thread's iterations. params: projectId, threadId" },
  { id: "inquiry.threads.revisions", route: "GET /api/v1/projects/:projectId/inquiry/threads/:threadId/revisions", scope: "space", description: "One Inquiry thread's judgment revisions. params: projectId, threadId" },
  { id: "inquiry.threads.steps", route: "GET /api/v1/projects/:projectId/inquiry/threads/:threadId/steps", scope: "space", description: "One Inquiry thread's steps. params: projectId, threadId" },
  { id: "inquiry.threads.work_events", route: "GET /api/v1/projects/:projectId/inquiry/threads/:threadId/work-events", scope: "space", description: "One Inquiry thread's recorded work events. params: projectId, threadId" },
  { id: "inquiry.open_steps", route: "GET /api/v1/projects/:projectId/inquiry/open-steps", scope: "space", description: "One Project's open Inquiry steps across its threads. params: projectId" },
  { id: "inquiry.focus", route: "GET /api/v1/projects/:projectId/inquiry/focus", scope: "space", description: "The person's focus threads in one Project and its shared focus limit. params: projectId" },
  { id: "inquiry.workspace_access", route: "GET /api/v1/projects/:projectId/inquiry/workspace-access", scope: "space", description: "Whether the person may change one Project's problem work (can_write: an active Project they can write). params: projectId" },
  { id: "research.screening_criteria", route: "GET /api/v1/projects/:projectId/research/screening-criteria", scope: "space", description: "One Project's research screening criteria: include/exclude keywords, date range, allowed outlets, required evidence fields and the domain criteria its active Source profiles declare. params: projectId" },
  { id: "knowledge.candidates.review_summary", route: "GET /api/v1/projects/:projectId/knowledge-candidates-review-summary", scope: "space", description: "How many of one Project's Knowledge changes the person can see await review: pending (promotion: new items, revalidation: updates to existing ones) and no_impact (revalidation results that needed no review: one per Knowledge item and Source change event checked, of the Knowledge items the person may read), with a one-line summary of those counts. Counts only, no Candidate title or content. params: projectId" },
  { id: "inquiry.threads.tasks", route: "GET /api/v1/projects/:projectId/inquiry/threads/:threadId/tasks", scope: "space", description: "Tasks linked to one discussion thread the person can read: each Task's title, status and link roles, by Task id. params: projectId, threadId; query: limit (1-50, default 50), after_task_id (next_cursor of the previous page)" },
  { id: "inquiry.threads.tasks.result", route: "GET /api/v1/projects/:projectId/inquiry/threads/:threadId/tasks/:taskId/result", scope: "space", description: "One linked Task's result for a discussion thread: the Task's status and the Artifacts linked to it that the person can read (id, role). params: projectId, threadId, taskId" },
  { id: "inquiry.workspace_threads", route: "GET /api/v1/projects/:projectId/inquiry/workspace-threads", scope: "space", description: "One Project's problem work list: the discussion threads the person can read, each statement (cut at 500 characters), state and, where they may read its content, current judgment. params: projectId; query: status (active, history or all; default active), q (statement contains), limit (1-50, default 50), after_thread_id (next_cursor of the previous page)" },
  { id: "decisions.cases.list", route: "GET /api/v1/projects/:projectId/decision-cases", scope: "space", description: "One Project's Decision Cases the person can read, newest first: each title, status, who decided and when, and its framing only where they may read its content. params: projectId; query: status (open, decided or archived)" },
  { id: "decisions.cases.get", route: "GET /api/v1/projects/:projectId/decision-cases/:caseId", scope: "space", description: "One Decision Case: its title, status, the discussion threads it was derived from that the person can read and, where they may read its content, its framing, options, criteria, scores and commitments. params: projectId, caseId" },
  { id: "tasks.mine", route: "GET /api/v1/me/tasks", scope: "account", description: "Tasks the person is responsible for across all of their Spaces; each row names its space_id. space_id: any of the person's Spaces. query: status, limit (1-200), offset" },
  { id: "agents.mine", route: "GET /api/v1/me/agents", scope: "account", description: "Agents the person can see or use across their Spaces. space_id: any of the person's Spaces. query: manage, source, limit (1-200), offset" },
  { id: "reading.preference", route: "GET /api/v1/spaces/:spaceId/projects/:projectId/reading-preference", scope: "space", description: "Read whether the person shows one Project's Reading in their own Reading (show_in_my_reading). params: spaceId (matches space_id), projectId" },
  { id: "reader.documents.get", route: "GET /api/v1/reader/documents/:documentType/:documentId", scope: "space", description: "One Reader document the person can read, as the Reader shows it. The model receives it from any Space the person is a member of whose model read switch is on (Personal, Team or Household), and only a Source item's or a research Note section's: its title and one passage of its plain text in whole characters (text_offset and text_limit in UTF-16 code units, 8000 by default and 16000 at most; a passage may be cut shorter to fit, but always holds at least one whole character, so a character of two code units is given whole even when text_limit is 1, and an offset inside one starts at it), with where the passage starts and ends, the text's length, its text_version and, while text remains, next_text_offset to read on — a passage after the first (text_offset above 0) must pass the text_version it continues, and is refused (409) once the text changed: read again from text_offset 0 — never its formatting, Source URI or reading state; a Source snapshot, research report, a Note drawn from a Source this model may not receive, a body version this model may not receive, or a body kept in a file that could not be read or changed while it was read is not given to it. Reading it for the model never marks the document opened. params: documentType (source_item, source_snapshot, research_report or research_notebook), documentId" },
  { id: "reader.documents.position", route: "GET /api/v1/reader/documents/:documentType/:documentId/position", scope: "space", description: "The person's own reading position in one Reader document they can read: how far they are (current and furthest, 0-1) and when it was last reported, or null when they have none. The model receives it only from the person's Personal Space (from any other Space it is withheld whole), never the quoted text or place in the document, and neither a Source snapshot's nor a research report's position is given to it. params: documentType (source_item, source_snapshot, research_report or research_notebook), documentId" },
  { id: "reader.documents.note", route: "GET /api/v1/reader/documents/:documentType/:documentId/note", scope: "space", description: "The Note the person keeps for one Reader document they can read: its id, Space and status, or null when they keep none (no article text, title or annotation). The model receives it only from the person's Personal Space (from any other Space it is withheld whole) and only the Note's id and status; neither a Source snapshot's nor a research report's is given to it. params: documentType (source_item, source_snapshot, research_report or research_notebook), documentId" },
  { id: "reader.documents.annotations", route: "GET /api/v1/reader/documents/:documentType/:documentId/annotations", scope: "space", description: "The person's active annotations of one Reader document they can read, oldest first (the whole list, or with limit (1-200) and offset one page of it): each annotation's type, quoted text, label, colour, anchor state and times. The model receives them only from the person's Personal Space while its model egress is open (from any other Space they are withheld whole), each only while the person reads it, and the body version it quotes, in full through their own gates and every Source of that version releases it to this model (an annotation made before its version was recorded is withheld); never its anchor, owner or sharing, and nothing of a Source snapshot's or a research report's. A list too large for the model is withheld with a limit that fits; read on from the page's next_page_token. An annotation whose quote is too long to give even alone is withheld with retry_with annotation_id and text_offset=0: read that annotation one passage of its quote_text at a time (text_offset and text_limit in UTF-16 code units, 8000 by default and 16000 at most, whole characters, shorter when needed to fit), each giving where it starts and ends, the quote's length, its text_version and, while text remains, next_text_offset — a passage after the first must pass the text_version it continues and is refused (409) once the quote changed — then read on with offset one past it. params: documentType (source_item, source_snapshot, research_report or research_notebook), documentId. query: limit (1-200), offset, annotation_id, text_offset, text_limit, text_version (model passages only)" },
  { id: "reader.annotations.threads", route: "GET /api/v1/reader/annotations/:annotationId/threads", scope: "space", description: "The discussion threads on one annotation the person can read (its document readable too), oldest first: each thread's status and times and its active comments' text and times. The model receives them only from the person's Personal Space while its model egress is open (from any other Space they are withheld whole), each only while the person reads the annotation and its document through their own gates and every Source of that document releases it to this model; never the comments' authors, the annotation's anchor, or anything on a Source snapshot's or a research report's annotation. params: annotationId (an id reader.documents.annotations gave)" },
  { id: "reader.source_versions.list", route: "GET /api/v1/reader/source-items/:itemId/versions", scope: "space", description: "The retained versions of one Source item the person can read in the Reader, newest first, 25 a page: each version's snapshot_id, when it was captured and whether it is the body the Reader shows now, with next_offset for the next page. The model receives it from any Space the person is a member of whose model read switch is on, each version only while the person reads it (its snapshot and body) and every Source of it releases it to this model; next_offset only while every version of the page is given. params: itemId. query: offset" },
  { id: "reader.source_versions.get", route: "GET /api/v1/reader/source-items/:itemId/versions/:snapshotId", scope: "space", description: "One retained version of a Source item the person can read, as the Reader shows it. The model receives it from any Space the person is a member of whose model read switch is on, only while the person reads the item and that version (its snapshot and body) and every Source of it releases it to this model: the title, when it was captured, and one passage of its plain text in whole characters (text_offset and text_limit in UTF-16 code units, 8000 by default and 16000 at most), with where the passage starts and ends, the text's length, its text_version and, while text remains, next_text_offset — a passage after the first (text_offset above 0) must pass the text_version it continues, and is refused (409) once that version's text changed. Reading it never marks the item opened. params: itemId, snapshotId (a snapshot_id reader.source_versions.list gave)" },
  { id: "agents.runtime_default", route: "GET /api/v1/agents/runtime-default", scope: "space", description: "Read the Space's Agent runtime default: runtime, backend mode, the Provider (by id) and model it names, its runtime options and whether it needs repair; null when none is set." },
  { id: "agents.runs.list", route: "GET /api/v1/agents/runs", scope: "space", description: "Agent Runs the person can see in one Space, newest first, without managed Assistants' Runs: each Run's status, type, Agent, timing, output and error (never its instruction or prompt). query: status, mode, agent_id, project_id, limit (1-200), offset" },
  { id: "agents.runs.get", route: "GET /api/v1/agents/runs/:runId", scope: "space", description: "Read one Agent Run of an Agent the person can see: its status, type, Agent, timing, output and error (never its instruction, prompt or inputs). params: runId" },
  { id: "agents.agent_runs", route: "GET /api/v1/agents/:agentId/runs", scope: "space", description: "One Agent's Runs the person can see, newest first: each Run's status, type, timing, output and error (never its instruction or prompt). params: agentId; query: status, mode, project_id, limit (1-200), offset" },
  { id: "tasks.get", route: "GET /api/v1/tasks/:taskId", scope: "space", description: "One Task with its description and status. params: taskId" },
  { id: "tasks.artifacts", route: "GET /api/v1/tasks/:taskId/artifacts", scope: "space", description: "Artifacts linked to one Task, with each Artifact's title and type. params: taskId; query: limit (1-200), offset" },
  { id: "tasks.proposals", route: "GET /api/v1/tasks/:taskId/proposals", scope: "space", description: "Proposals linked to one Task, with each proposal's title and status. params: taskId; query: limit (1-200), offset" },
  { id: "tasks.evaluations", route: "GET /api/v1/tasks/:taskId/evaluations", scope: "space", description: "Recorded evaluations of one Task: score, summary, recommendation. params: taskId; query: limit (1-200), offset" },
  { id: "tasks.plan", route: "GET /api/v1/tasks/:taskId/plan", scope: "space", description: "The Plan of one source Task: its current version's nodes, each with its status and latest Run's status; null when it has none. params: taskId" },
  { id: "plans.list", route: "GET /api/v1/plans", scope: "space", description: "List the Plans whose source Task you can read, newest first: name, description, status, source Task and current version counts. query: limit (1-200), offset" },
  { id: "plans.get", route: "GET /api/v1/plans/:planId", scope: "space", description: "Read one Plan whose source Task you can read: its current version's nodes, each with its status and latest Run's status. params: planId" },
  { id: "tasks.runs", route: "GET /api/v1/tasks/:taskId/runs", scope: "space", description: "Runs of one Task, newest first: each Run's role for the Task, status, output and error (never its contract inputs, instruction or prompt). params: taskId; query: limit (1-200), offset" },
  { id: "tasks.work", route: "GET /api/v1/tasks/:taskId/work", scope: "space", description: "One Task's progress: definition of done, completion state, latest evaluation, recent work events and Runs. params: taskId" },
  { id: "tasks.work_history", route: "GET /api/v1/tasks/:taskId/work-history", scope: "space", description: "One Project Task's full work event history, newest first. params: taskId; query: limit (1-50, default 50), before_seq (the next_cursor of the previous page)" },
  { id: "tasks.inquiry_threads", route: "GET /api/v1/tasks/:taskId/inquiry-threads", scope: "space", description: "Inquiry Threads one Project Task is linked to, with each Thread's statement, state and link roles. params: taskId; query: limit (1-50, default 50), after_thread_id (next_cursor of the previous page)" },
  { id: "tasks.list", route: "GET /api/v1/tasks", scope: "space", description: "Tasks the person can see in one Space. query: project_id, board_id, status, priority, q (text), assigned_to_me (true|false), limit (1-200), offset" },
  { id: "boards.list", route: "GET /api/v1/boards", scope: "space", description: "Task boards in one Space. query: project_id, status, limit (1-200), offset" },
  { id: "boards.get", route: "GET /api/v1/boards/:boardId", scope: "space", description: "One task board with its columns. params: boardId" },
  { id: "boards.tasks", route: "GET /api/v1/boards/:boardId/tasks", scope: "space", description: "Tasks on one board. params: boardId; query: limit (1-200), offset" },
  { id: "calendar.events.list", route: "GET /api/v1/calendar/events", scope: "space", description: "Calendar events in one Space that overlap the local days start_date up to, not including, end_date in time_zone, ordered by start; an all-day event keeps its own dates, a timed one its UTC instants and display zone. Each event is one occurrence: there are no repeating events. The model is given the calendar of the person's Personal Space or of a Household they belong to, under that Space's own model-read setting; a Team Space has no calendar (a valid request for a Team the person is still a member of, with model egress open, is refused with 404; only a parameter error the request schema finds before the Team check, such as a malformed date, zone or limit, or cursor with a non-zero offset, is refused with 422 under the same Team gate, and a cursor that passes it but cannot be decoded gets the Team's 404; otherwise the read is withheld). query only: start_date, end_date (YYYY-MM-DD), time_zone (IANA), limit (1-200, default 50), and either cursor (empty for the first page, then next_cursor) or offset (without cursor; then next_offset)" },
  { id: "calendar.events.get", route: "GET /api/v1/calendar/events/:eventId", scope: "space", description: "One calendar event of the person's Personal Space or a Household they belong to, under that Space's own model-read setting (a Team: as calendar.events.list). params only: eventId" },
  { id: "sessions.list", route: "GET /api/v1/sessions", scope: "space", description: "The person's conversations in one Space. query: limit (1-200), offset" },
  { id: "sessions.get", route: "GET /api/v1/sessions/:sessionId", scope: "space", description: "One conversation's details. params: sessionId" },
  { id: "artifacts.list", route: "GET /api/v1/artifacts", scope: "space", description: "Artifacts (outputs and documents) the person can see in one Space. query: project_id, run_id, artifact_type, documents_only (true|false), limit (0-200), offset" },
  { id: "artifacts.get", route: "GET /api/v1/artifacts/:artifactId", scope: "space", description: "One Artifact with its content. params: artifactId" },
  { id: "proposals.list", route: "GET /api/v1/proposals", scope: "space", description: "Proposals in one Space awaiting or past a decision. query: status (pending|accepted|rejected|all; default pending), project_id, type, urgency, limit (0-200), offset" },
  { id: "proposals.get", route: "GET /api/v1/proposals/:proposalId", scope: "space", description: "One proposal with what it would change and why. params: proposalId" },
  { id: "sessions.messages", route: "GET /api/v1/sessions/:sessionId/messages", scope: "space", description: "A page of one conversation's message history; offset 0 is the newest page, each page oldest first. A page too large for the model is withheld with a limit that fits; a message too long to give even alone (a long reply) is withheld with retry_with message_id and text_offset=0 (merged into a reply_to_run read, it reads that message within the same filter; a message_id outside it gives nothing): read that message one passage of its text (content) at a time (text_offset and text_limit in UTF-16 code units, 8000 by default and 16000 at most, whole characters, shorter when needed to fit), each giving the message's id, conversation, role, Run and time — never its metadata or attachments — with where it starts and ends, the text's length, its text_version and, while text remains, next_text_offset — a passage after the first must pass the text_version it continues and is refused (409) once the text changed — then read on with offset one past that message's. params: sessionId; query: limit (1-500), offset (messages to skip from the newest), message_id, text_offset, text_limit, text_version (model passages only)" },
  { id: "notes.list", route: "GET /api/v1/knowledge/notes", scope: "space", description: "Notes the person can read in one Space, newest first, with excerpts; to find Notes in another of their Spaces, take its id from spaces and search it by q. List query: q (text), project_id, collection_id, collection_ids (comma-separated folder ids), status, include_project_notes (true|false), limit (1-200, default 50). view=tree lists titles and folders only, in Note id order; tree query: collection_ids (comma-separated folder ids), note_id, limit (1-1000, default 1000). You get one first batch of up to limit Notes you may receive, drawn from the first 800 Notes of the person's list or tree for the same query; it carries no total, cursor or position, and there is no next batch: cursor, after and an offset past 0 are refused. To reach other Notes, narrow the query: the list by q, collection_id, collection_ids, project_id, status or include_project_notes; the tree by collection_ids or note_id" },
  { id: "notes.get", route: "GET /api/v1/knowledge/notes/:noteId", scope: "space", description: "One Note with its content. A Note too large for the model is withheld with retry_with text_offset=0: read its text one passage at a time (text_offset and text_limit in UTF-16 code units, 8000 by default and 16000 at most), each giving the Note's id, title, status, the passage, where it starts and ends, the text's length, its text_version and, while text remains, next_text_offset; a passage after the first must pass the text_version it continues and is refused (409) once the Note was edited. params: noteId. query (model passages only): text_offset, text_limit, text_version" },
  { id: "notes.links", route: "GET /api/v1/knowledge/notes/:noteId/links", scope: "space", description: "What one Note links to, with the linked objects' titles. params: noteId" },
  { id: "notes.backlinks", route: "GET /api/v1/knowledge/notes/:noteId/backlinks", scope: "space", description: "What links to one Note, with the linking objects' titles. params: noteId" },
  { id: "notes.block_backlinks", route: "GET /api/v1/knowledge/notes/:noteId/block-backlinks", scope: "space", description: "Blocks of other Notes the person can read that link to one Note, each with its Note's title, block id and a short excerpt (at most 100). params: noteId" },
  { id: "notes.block_reference", route: "GET /api/v1/knowledge/notes/:noteId/block-reference", scope: "space", description: "Read one accessible block of a Note, from its current body or a retained revision. params: noteId; query: block_id, optional version" },
  { id: "notes.relation_graph", route: "GET /api/v1/knowledge/notes/:noteId/relation-graph", scope: "space", description: "Read a Note's visible links and citations as a local graph. params: noteId" },
  { id: "knowledge.block_backlinks", route: "GET /api/v1/knowledge/block-backlinks/:kind/:id", scope: "space", description: "Readable Note blocks citing a Source item, Task, Artifact, conversation or Knowledge object. params: kind (source-item, task, artifact, conversation, object), id" },
  { id: "focus_areas.list", route: "GET /api/v1/focus-areas", scope: "space", description: "List the Space's Domains. query: include_archived (true to include archived Domains)" },
  { id: "focus_areas.get", route: "GET /api/v1/focus-areas/:focusAreaId", scope: "space", description: "Read one Domain's name, description and lifecycle. params: focusAreaId" },
  { id: "focus_areas.contents", route: "GET /api/v1/focus-areas/:focusAreaId/contents", scope: "space", description: "List the Projects and readable Knowledge objects classified in one Domain. params: focusAreaId; query: limit, projects_cursor, objects_cursor" },
  { id: "learning.objectives.list", route: "GET /api/v1/learning/objectives", scope: "space", description: "List Learning objectives in the Space and its readable Projects. query: project_id (optional)" },
  { id: "projects.learning_objectives", route: "GET /api/v1/projects/:projectId/learning-objectives", scope: "space", description: "List Learning objectives for one readable Project. params: projectId" },
  { id: "projects.public_summaries", route: "GET /api/v1/projects/public-summaries", scope: "space", description: "List approved Project public summaries. query: limit, offset" },
  { id: "projects.public_summary", route: "GET /api/v1/projects/:projectId/public-summary", scope: "space", description: "Read an approved Project public summary. params: projectId" },
  { id: "projects.source_extraction_profiles", route: "GET /api/v1/projects/:projectId/sources/extraction-profiles", scope: "space", description: "List extraction profiles available in a readable Project. params: projectId" },
  { id: "projects.source_bindings", route: "GET /api/v1/projects/:projectId/sources/bindings", scope: "space", description: "List a readable Project's Source bindings. params: projectId; query: source_channel_id (optional)" },
  { id: "sources.providers", route: "GET /api/v1/sources/providers", scope: "space", description: "List active Source provider setup options from the public catalog." },
  { id: "sources.recipe_primitives", route: "GET /api/v1/sources/source-recipes/primitives", scope: "space", description: "List the Source recipe step primitives this server supports: each one's version, description, input and output kind, network access and whether it writes files." },
  { id: "sources.custom_source_settings.space", route: "GET /api/v1/sources/custom-source-settings/space", scope: "space", description: "Read this Space's Custom Source policy: which roles may create one, default capture and retention, allowed domains, download limit, and whether credentialed Sources and automatic repairs are allowed." },
  { id: "catalog.summary", route: "GET /api/v1/server/catalog", scope: "space", description: "Whether this server's on-disk catalog is available, and how many capability and Agent role definitions it holds." },
  { id: "catalog.agent_roles", route: "GET /api/v1/server/catalog/agent-roles", scope: "space", description: "List the Agent role definitions in this server's on-disk catalog: each one's key, name, category, visibility and description." },
  { id: "agent_roles.list", route: "GET /api/v1/agent-roles", scope: "space", description: "List the Agent role library: each role definition this server offers (key, name, description, category, status, current version). query: status, project_id (a plugin's roles, offered only with a Project you read where that plugin is enabled)." },
  { id: "agent_roles.get", route: "GET /api/v1/agent-roles/:roleId", scope: "space", description: "Read one Agent role definition by id or key. query: project_id for a plugin's role." },
  { id: "agent_roles.versions", route: "GET /api/v1/agent-roles/:roleId/versions", scope: "space", description: "List an Agent role's releases: the policies, execution constraints and output schema its definition holds. query: project_id for a plugin's role." },
  { id: "agent_roles.version", route: "GET /api/v1/agent-roles/:roleId/versions/:versionId", scope: "space", description: "Read one release of an Agent role by its version id or version. query: project_id for a plugin's role." },
  { id: "providers.vendors", route: "GET /api/v1/providers/vendors", scope: "space", description: "List the ModelProvider vendors this server supports: protocol, capabilities, default endpoint and whether a key is required or the vendor is self-hostable." },
  { id: "providers.presets", route: "GET /api/v1/providers/presets", scope: "space", description: "List this server's ModelProvider setup presets." },
  { id: "providers.task_policies", route: "GET /api/v1/providers/task-policies", scope: "space", description: "List the Space's provider task policies: for each server task, whether its policy is enabled and the chain of Providers (by id) and models it falls back through." },
  { id: "providers.subscription_quota_policy", route: "GET /api/v1/providers/subscription-quota-policy", scope: "space", description: "Read the Space's subscription quota lines: the utilization percentage at which a warning is shown and the one at which Agent-triggered turns are held." },
  { id: "jobs.handlers", route: "GET /api/v1/jobs/handlers", scope: "space", description: "List the background job types this server's worker runs, by name." },
  { id: "notifications.webhook_policy", route: "GET /api/v1/server/notifications/webhooks/policy", scope: "space", description: "Read this server's notification webhook policy: whether webhook egress is enabled, how many targets it allows, the event types it sends and its payload limit." },
  { id: "conversation_inputs.voice", route: "GET /api/v1/conversation-inputs/voice", scope: "space", description: "Read whether voice transcription is available for conversation drafts on this server: yes or no, never its provider, model or key." },
  { id: "network_profiles.list", route: "GET /api/v1/network-profiles", scope: "space", description: "List the Space's network profiles (Space owner or admin): name, mode and whether each is enabled (never its proxy address or bypass list)." },
  { id: "network_profiles.get", route: "GET /api/v1/network-profiles/:profileId", scope: "space", description: "Read one network profile (Space owner or admin): name, mode and whether it is enabled (never its proxy address or bypass list). params: profileId" },
  { id: "rooms.list", route: "GET /api/v1/rooms", scope: "space", description: "List active Rooms you are a member of in this Space. query: project_id (optional), limit (1-200), offset" },
  { id: "rooms.get", route: "GET /api/v1/rooms/:roomId", scope: "space", description: "Read one Room you are a member of: its members, Agents and audience. params: roomId" },
  { id: "rooms.conversations", route: "GET /api/v1/rooms/:roomId/conversations", scope: "space", description: "List the active conversations of one Room you are a member of whose audience includes you. The model reads its own page, newest created first (creation time, then ID): each conversation's ID, Room, Project, creation time and who else reads it (names and IDs) — never its title, last update, messages or a total; status archived or deleted is refused. params: roomId; query: limit (1-200, default 50), offset" },
  { id: "rooms.conversation_messages", route: "GET /api/v1/rooms/:roomId/conversations/:sessionId/messages", scope: "space", description: "Read one Room conversation's visible transcript (the current branch). The model reads its own pages among the messages people wrote in it alone (limit 1-200, default 200, and offset count only those): a page is the newest limit messages after offset, listed oldest first: each message's ID, author, time and text. Agent replies, notices, copied references and text shared from a private source (a Gmail summary) are not given, and nor are attachments. A text longer than 2000 UTF-16 code units comes as its first passage with text_length and next_text_offset; read on with message_id and text_offset (text_limit 1-16000, default 8000), each passage in whole characters. params: roomId, sessionId; query: limit, offset, message_id, text_offset, text_limit" },
  { id: "runs.list", route: "GET /api/v1/runs", scope: "space", description: "Runs the person can see in one Space, newest first: each Run's status, type, Agent, timing, output and error (never its instruction or prompt). query: status, mode, agent_id, project_id, capability_id, run_role (coordinator|execution), limit (1-200), offset" },
  { id: "runs.get", route: "GET /api/v1/runs/:runId", scope: "space", description: "Read one Run the person can see: its status, type, Agent, timing, output and error (never its instruction, prompt or inputs); the Tasks it worked on stay on the person's card. params: runId" },
  { id: "runs.status", route: "GET /api/v1/runs/:runId/status", scope: "space", description: "Read one Run's current status: its status, type, mode, runtime, timing, model selection and error (never its instruction, prompt or inputs). params: runId" },
  { id: "runs.attempts", route: "GET /api/v1/runs/:runId/attempts", scope: "space", description: "Read one Run's attempts and retry decisions: each attempt's number, status, timing and exit code, each decision with its budget (never an attempt's error or a decision's reason). params: runId" },
  { id: "runs.verifications", route: "GET /api/v1/runs/:runId/verifications", scope: "space", description: "Read one Run's verification results: each verifier, its version, status, attempt and timing (never a result's summary, evidence or details). params: runId" },
  { id: "runs.evaluations", route: "GET /api/v1/runs/:runId/evaluations", scope: "space", description: "Read one Run's evaluations: each evaluator, its version, outcome, failure codes and time (never an evaluation's evidence, rule trace or notes). params: runId" },
  { id: "runs.finalizations", route: "GET /api/v1/runs/:runId/finalizations", scope: "space", description: "Read one Run's finalizations: each attempt's status, outcome and failure codes, the evaluations it wrote and its settlement state (never its skipped reasons, error or metadata). params: runId" },
  { id: "runs.evaluation", route: "GET /api/v1/runs/:runId/evaluation", scope: "space", description: "Read one Run's latest evaluation: its evaluator, version, outcome, failure codes and time (never its evidence, rule trace or notes); not found while the Run has none. params: runId" },
  { id: "runs.finalization", route: "GET /api/v1/runs/:runId/finalization", scope: "space", description: "Read one Run's latest finalization: its status, outcome and failure codes, the evaluations it wrote and its settlement state (never its skipped reasons, error or metadata); not found while the Run has none. params: runId" },
  { id: "runs.route_decision", route: "GET /api/v1/runs/:runId/route-decision", scope: "space", description: "Read one Run's latest route decision: the runtime profile, runtime and ModelProvider it selected, its status, attempt and time (never its reason, hints, other candidates, rejections or score traces). params: runId" },
  { id: "runs.proposals", route: "GET /api/v1/runs/:runId/proposals", scope: "space", description: "Proposals one readable Run created that the person can see, newest first. params: runId; query: status (pending|accepted|rejected|all; default all), limit (1-200), offset" },
  { id: "runs.artifacts", route: "GET /api/v1/runs/:runId/artifacts", scope: "space", description: "List readable Artifacts from one readable Run. params: runId; query: limit, offset" },
  { id: "sources.project_items", route: "GET /api/v1/sources/project-items", scope: "space", description: "List Source items matched to a Project. Query with project_id and optional Source, date, search and page filters." },
  { id: "sources.items.list", route: "GET /api/v1/sources/items", scope: "space", description: "List Library items under the reader's Source subscriptions. query: q, library_status, read_status, content_state, connection_id, item_type, library_type, source_domain, created_after, occurred_after, limit, offset" },
  { id: "sources.items.get", route: "GET /api/v1/sources/items/:itemId", scope: "space", description: "Read a Source item's Library record. params: itemId" },
  { id: "sources.evidence.list", route: "GET /api/v1/sources/evidence", scope: "space", description: "List readable extracted evidence. query: status, evidence_type, source_item_id, project_id, connection_id, limit, offset" },
  { id: "sources.evidence.get", route: "GET /api/v1/sources/evidence/:evidenceId", scope: "space", description: "Read an extracted evidence record. params: evidenceId" },
  { id: "spaces.get", route: "GET /api/v1/spaces/:spaceId", scope: "space", description: "Read a Space where the person is an active member. params: spaceId (matches space_id)" },
  { id: "spaces.members", route: "GET /api/v1/spaces/:spaceId/members", scope: "space", description: "List active members of this Space. params: spaceId (matches space_id)" },
  { id: "spaces.snapshot_defaults", route: "GET /api/v1/spaces/:spaceId/snapshot-defaults", scope: "space", description: "Read this Space's default snapshot retention. params: spaceId (matches space_id)" },
  { id: "spaces.content_egress", route: "GET /api/v1/spaces/:spaceId/content-egress", scope: "space", description: "Read whether this Space allows members to copy content out. params: spaceId (matches space_id)" },
  { id: "learning.items.list", route: "GET /api/v1/learning/items", scope: "space", description: "List Learning items in the Space and its readable Projects. query: project_id, objective_id (optional)" },
  { id: "projects.learning_items", route: "GET /api/v1/projects/:projectId/learning-items", scope: "space", description: "List Learning items for one readable Project. params: projectId; query: objective_id (optional)" },
  { id: "notes.revisions", route: "GET /api/v1/knowledge/notes/:noteId/revisions", scope: "space", description: "One Note's saved versions, newest first, each a whole body with how it was written. params: noteId; query: limit (1-50, default 20)" },
  { id: "notes.promoted", route: "GET /api/v1/knowledge/notes/:noteId/promoted", scope: "space", description: "The Knowledge items promoted from one Note. params: noteId" },
  { id: "notes.shares", route: "GET /api/v1/knowledge/notes/:noteId/shares", scope: "space", description: "The other Projects one Note is shared into that the person can read. params: noteId" },
  { id: "notes.collections", route: "GET /api/v1/notes/collections", scope: "space", description: "The Note folders the person can read in one Space" },
  { id: "knowledge.items.list", route: "GET /api/v1/knowledge/items", scope: "space", description: "Knowledge items (concepts, lessons, procedures, decisions) the person can read in one Space, recently updated first, with previews. query: q (text), knowledge_kind, status (default active; all), visibility, project_id, project_folder_id, limit (1-200), offset" },
  { id: "knowledge.items.get", route: "GET /api/v1/knowledge/items/:itemId", scope: "space", description: "One Knowledge item with its content and provenance. params: itemId" },
  { id: "knowledge.items.relations", route: "GET /api/v1/knowledge/items/:itemId/relations", scope: "space", description: "Relations between one Knowledge item and other Knowledge items, both readable. params: itemId" },
  { id: "knowledge.items.backlinks", route: "GET /api/v1/knowledge/items/:itemId/backlinks", scope: "space", description: "Readable objects that link to one Knowledge item. params: itemId" },
  { id: "knowledge.claims.list", route: "GET /api/v1/knowledge/claims", scope: "space", description: "Claims the person can read in one Space, recently updated first. query: q (text), claim_kind, status (default active), subject_object_id, limit (1-200), offset" },
  { id: "knowledge.claims.get", route: "GET /api/v1/knowledge/claims/:claimId", scope: "space", description: "One claim with its evidence the person may see. params: claimId" },
  { id: "knowledge.claims.sources", route: "GET /api/v1/knowledge/claims/:claimId/sources", scope: "space", description: "The evidence of one claim the person may see, oldest first. params: claimId" },
  { id: "knowledge.claims.relations", route: "GET /api/v1/knowledge/claims/:claimId/relations", scope: "space", description: "Relations between one claim and other readable claims. params: claimId" },
  { id: "knowledge.sources.list", route: "GET /api/v1/knowledge/sources", scope: "space", description: "Source records (articles, papers, pages) the person can read, newest first. query: source_type, status, q, limit, offset" },
  { id: "knowledge.sources.get", route: "GET /api/v1/knowledge/sources/:sourceId", scope: "space", description: "One Source record with its locator and metadata. params: sourceId" },
  { id: "knowledge.sources.items", route: "GET /api/v1/knowledge/sources/:sourceId/items", scope: "space", description: "The Knowledge items citing one Source, each link's quote, locator and note shown only when both are readable in full. params: sourceId" },
  { id: "knowledge.items.sources", route: "GET /api/v1/knowledge/items/:itemId/sources", scope: "space", description: "The Sources one Knowledge item cites, newest first, with quotes the person may see. params: itemId" },
  { id: "knowledge.entity_links", route: "GET /api/v1/knowledge/entity-links", scope: "space", description: "Links between readable objects in one Space, newest first. query: source_type, source_id, target_type, target_id, status" },
  { id: "knowledge.object_relations", route: "GET /api/v1/knowledge/object-relations", scope: "space", description: "Relations between readable objects in one Space, recently updated first, with the claim or object each was drawn from. query: from_object_id, to_object_id, link_type, status, source_claim_id, source_object_id" },
  { id: "knowledge.object_profiles.list", route: "GET /api/v1/knowledge/object-schema/profiles", scope: "space", description: "The Space's object kinds (its schema registry: key, label, base type, status, field schema, relation hints), by base type and key. query: base_object_type, status, limit, offset" },
  { id: "knowledge.object_profiles.get", route: "GET /api/v1/knowledge/object-schema/profiles/:profileId", scope: "space", description: "One object kind of the Space's schema registry with its relation hints. params: profileId" },
  { id: "knowledge.objects.note_links", route: "GET /api/v1/knowledge/objects/:objectId/note-links", scope: "space", description: "The readable Notes that link to one object, with their titles. params: objectId" },
  { id: "relations.people.list", route: "GET /api/v1/relations/people", scope: "space", description: "List the people recorded in one Space that you can read, by name: title, status, pronouns, headline and summary (a summary-level person by name and status alone). query: q (name contains), limit, offset" },
  { id: "relations.people.get", route: "GET /api/v1/relations/people/:objectId", scope: "space", description: "Read one person recorded in the Space. params: objectId" },
  { id: "relations.organizations.list", route: "GET /api/v1/relations/organizations", scope: "space", description: "List the organizations recorded in one Space that you can read, by name: type, status, homepage, parent organization and summary (a summary-level one by name, type and status alone). query: q (name contains), limit, offset" },
  { id: "relations.organizations.get", route: "GET /api/v1/relations/organizations/:objectId", scope: "space", description: "Read one organization recorded in the Space. params: objectId" },
  { id: "relations.identities", route: "GET /api/v1/relations/:objectId/identities", scope: "space", description: "A person's or organization's identities (email, URL, ORCID and the like; values withheld at summary level). params: objectId" },
  { id: "relations.notes", route: "GET /api/v1/relations/:objectId/notes", scope: "space", description: "The notes recorded about a person or organization, newest first (bodies withheld at summary level). params: objectId" },
  { id: "relations.source_links", route: "GET /api/v1/relations/:objectId/source-links", scope: "space", description: "What a person or organization was recorded from, newest first: link type, the Activity, Source item or evidence it names by id, and the external reference and note (withheld at summary level). params: objectId" },
  { id: "relations.search", route: "GET /api/v1/relations/search", scope: "space", description: "Find the people and organizations recorded in one Space that you can read, by name: id, kind (person or organization) and name. query: q (name contains, required), limit (1-50, default 20)" },
  { id: "relations.affiliations", route: "GET /api/v1/relations/affiliations", scope: "space", description: "Active affiliations between readable people and organizations, with dates and confidence (role and title only when both are readable in full). query: person_object_id, organization_object_id" },
  { id: "academic.papers.list", route: "GET /api/v1/academic/papers", scope: "space", description: "List the academic papers recorded in one Space that you can read, newest publication first: title, status, type, summary, DOI, arXiv/PubMed/OpenAlex ids, publication date, venue and citation counts. query: q (title contains), limit, offset" },
  { id: "academic.papers.get", route: "GET /api/v1/academic/papers/:objectId", scope: "space", description: "Read one academic paper recorded in the Space. params: objectId" },
  { id: "academic.papers.authors", route: "GET /api/v1/academic/papers/:objectId/authors", scope: "space", description: "A paper's readable authors, by author position: name, position and whether corresponding. params: objectId" },
  { id: "academic.papers.citations", route: "GET /api/v1/academic/papers/:objectId/citations", scope: "space", description: "The readable papers one paper cites, by title, with DOI and arXiv id. params: objectId" },
  { id: "academic.papers.cited_by", route: "GET /api/v1/academic/papers/:objectId/cited-by", scope: "space", description: "The readable papers that cite one paper, by title, with DOI and arXiv id. params: objectId" },
  { id: "activity.list", route: "GET /api/v1/activity", scope: "space", description: "Activity records (captures, chat and file imports, Run events, operational alerts) the person can read in one Space, newest first: type, title, content, status, source and times (content withheld at summary level). query: source_type, status, project_id, project_folder_id, limit, offset" },
  { id: "activity.get", route: "GET /api/v1/activity/:activityId", scope: "space", description: "One Activity record. params: activityId" },
  { id: "memory.list", route: "GET /api/v1/memory", scope: "space", description: "Memory entries the person can read in one Space. query: scope, namespace, type, status (default active), project_id, agent_id, created_by (agent|user), since, limit (0-200), offset" },
  { id: "memory.get", route: "GET /api/v1/memory/:memoryId", scope: "space", description: "One Memory entry. params: memoryId" },
  { id: "memory.versions", route: "GET /api/v1/memory/:memoryId/versions", scope: "space", description: "Every version of one Memory entry the person can read, oldest first, with provenance. params: memoryId" },
] as const;
export type PersonReadId = (typeof PERSON_READ_CATALOG)[number]["id"];
export const PERSON_READ_IDS = PERSON_READ_CATALOG.map(entry => entry.id) as [PersonReadId, ...PersonReadId[]];
const PersonReadValues = z.record(z.string().max(64).regex(/^[a-z_][a-zA-Z0-9_]*$/), z.string().max(512))
  .refine(values => Object.keys(values).length <= 12, "At most 12 values");

/**
 * A Notes search across the Spaces a personal Assistant turn may give its model (`notes_search`): the person's
 * Personal Space first, then every other Space they are an active member of whose live gate is open, at most
 * `NOTES_SEARCH_MAX_SPACES` of them; each searched as that Space's own `notes.list` first batch, of up to `limit` Notes.
 */
export const NOTES_SEARCH_MAX_SPACES = 10;
export const NOTES_SEARCH_MAX_LIMIT = 20;
export const NOTES_SEARCH_DEFAULT_LIMIT = 5;
/** The longest query text a Notes search accepts. */
export const NOTES_SEARCH_MAX_Q = 256;

/**
 * One Space of a Notes search as the person's card shows it: that Space's own Notes list for `q` (`notes.list`'s
 * browser body, re-read live as the person), or its refusal. `kind`: the Space's type.
 */
export type PersonalNotesSearchSpace = { space_id: string; space_name: string; kind: "personal" | "team" | "household" }
  & ({ result: unknown } | { error: { status: number; detail: string } });

export const PersonalAccountReadRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("projects"), status: z.enum(["all", "active"]) }).strict(),
  z.object({ kind: z.literal("spaces") }).strict(),
  z.object({ kind: z.literal("tasks"), query: z.string().trim().max(256).optional() }).strict(),
  z.object({ kind: z.literal("notifications") }).strict(),
  z.object({ kind: z.literal("settings") }).strict(),
  z.object({ kind: z.literal("reader_appearance") }).strict(),
  z.object({ kind: z.literal("wechat_connector") }).strict(),
  z.object({ kind: z.literal("catalog") }).strict(),
  z.object({
    kind: z.literal("notes_search"),
    q: z.string().trim().min(1).max(NOTES_SEARCH_MAX_Q).describe("Text to find in Note titles and bodies."),
    limit: z.number().int().min(1).max(NOTES_SEARCH_MAX_LIMIT).optional()
      .describe(`Notes per searched Space (1-${NOTES_SEARCH_MAX_LIMIT}, default ${NOTES_SEARCH_DEFAULT_LIMIT}).`),
  }).strict(),
  z.object({
    kind: z.literal("entry"),
    read: z.enum(PERSON_READ_IDS),
    space_id: z.string().min(1).max(128).optional()
      .describe("Required for a space read: an id copied from a spaces result."),
    params: PersonReadValues.optional(),
    query: PersonReadValues.optional(),
  }).strict(),
]);
export type PersonalAccountReadRequest = z.infer<typeof PersonalAccountReadRequestSchema>;
type PersonReadEntryRequest = Extract<PersonalAccountReadRequest, { kind: "entry" }>;

export type PersonalAccountReadResult =
  | { kind: "projects"; status: "all" | "active"; items: PersonalAssistantProject[] }
  | { kind: "spaces"; items: Array<{ id: string; name: string }> }
  // Each Project row names its Space by id (`space_id`), from the Project read itself.
  | { kind: "tasks"; query?: string; items: Array<PersonalAssistantReadResult["items"][number] & { space_id: string }> }
  // As tasks, each row names its Space by id, from the alert's own row.
  | { kind: "notifications"; items: Array<PersonalAssistantReadResult["items"][number] & { space_id: string }> }
  | { kind: "settings"; model: string | null; voice_shortcut: KeyboardShortcutPreference["binding"] }
  /** The person's own Reader appearance, as `GET /api/v1/reader/preferences/appearance` returns it. */
  | { kind: "reader_appearance"; appearance: ReaderAppearance }
  /** The person's own WeChat connection status, as `GET /api/v1/me/connectors/wechat` returns it. */
  | { kind: "wechat_connector"; status: WechatConnectorStatus }
  | { kind: "catalog"; items: Array<{ read: PersonReadId; route: string; scope: "space" | "account"; description: string }> }
  /** The Spaces a Notes search covers, in order (`PersonalNotesSearchSpace`). */
  | { kind: "notes_search"; q: string; limit?: number; spaces: PersonalNotesSearchSpace[] }
  /** `result` is the browser route's own body; `error` its refusal (status and detail only). */
  | (PersonReadEntryRequest & ({ result: unknown } | { error: { status: number; detail: string } }));

/**
 * What of one read reached the Assistant's model, as its receipt recorded it:
 * counts and reasons, never rows. `retry_limit` is the smaller page offered
 * for a result too large to release. `refused`: the model was given the read's
 * refusal (status and detail) then, not a page — whatever the card's re-read
 * shows now. `empty`: the read succeeded and gave the model no row (an empty
 * page, a null body). A receipt with no rows and neither mark was recorded
 * before receipts said which, so it cannot tell an empty page from a refusal.
 */
export type PersonalAccountModelDelivery =
  | {
    delivered: true; count: number; withheld: number; withheld_reason?: string; refused?: true; empty?: true;
    /**
     * Of `count`, the rows the model was given only in part — a Plan as its own record alone (its name, description
     * and planning Run withheld), a Task's work view without a link or event the card shows — so the card never says
     * they were given in full. Absent on a receipt written before it was counted, or when none was.
     */
    narrowed?: number;
  }
  | { delivered: false; reason: string; retry_limit?: number };

/**
 * A read as the person's card shows it: re-read live, with what the model received. `card_id` tells the cards of one
 * turn apart, stable across refreshes and later calls of the same selector, even for two selectors whose stored form
 * is alike (both redacted); it is a display identity only, never the selector or a digest of it.
 */
export type PersonalAccountReadDisplay = (PersonalAccountReadResult | PersonalAccountContinuedModelPage) & {
  card_id: string; model_delivery?: PersonalAccountModelDelivery;
  /**
   * The projection the model was given, as the card's latest receipt names it, for a read whose card describes the
   * model's page by it (`rooms.conversations`: `ROOM_CONVERSATION_PROJECTION`; `rooms.conversation_messages`:
   * `ROOM_MESSAGE_PROJECTION`). Absent on a receipt written before the
   * read named one: the card then says only what the receipt's counts prove.
   */
  model_projection?: number;
  /**
   * A Notes search's receipt (`notes_search`): each Space the card lists whose Notes the model was given, with how many
   * (none when its first batch was empty). A listed Space not named here gave the model nothing, not even that it was
   * searched. The card lists only the Spaces the search covered that the person still reads.
   */
  model_spaces?: Array<{ space_id: string; count: number }>;
  /** A Notes search: how many Spaces whose Notes the model was given the person no longer reads — a count, never named. */
  model_spaces_gone?: number;
  /**
   * A Notes search: how many Spaces the model could have been given were left unsearched past the bound of
   * `NOTES_SEARCH_MAX_SPACES` — the person's alone; the model was never told.
   */
  not_searched?: number;
  /**
   * A Notes search shown from its receipt alone, nothing re-read: `query` — its query was redacted and is not kept;
   * `scope` — it was written before the Spaces it searched were kept, so none is assumed.
   */
  search_unavailable?: "query" | "scope";
};

/**
 * How a Room conversation list (`rooms.conversations`) reaches the model, named on its personal account read receipt
 * and passed to the card (`model_projection`): each active conversation as its own record — id, Space, Room, Project,
 * creation time and who else reads it — paged newest created first, never its title, last update, messages, Runs or a
 * total. A receipt without it was written by an earlier build that gave titles or paged by message activity.
 */
export const ROOM_CONVERSATION_PROJECTION = 1;

/**
 * How a Room conversation's transcript (`rooms.conversation_messages`) reaches the model, named on its personal account
 * read receipt: its own pages among the messages people wrote on the visible transcript alone (no Agent reply, notice,
 * copied reference or text shared from a private source), each as its author, time and text (a long text by passages),
 * pinned as a `room_message` root and judged again by the Room's read gate on every continuation. A delivered receipt of
 * an earlier projection was written by a private build that paged the browser's transcript and kept only messages its
 * sender's composer had declared typed (`1`), or gave person-written messages unpinned (none).
 */
export const ROOM_MESSAGE_PROJECTION = 2;

/**
 * A card of an entry read the model asked to read on by a cursor its own earlier page gave it (`model_page:
 * "continued"`; Notes, before they became one first batch): what it got was its own, of what it may receive, and is
 * not kept; the browser's page is not it, so nothing is re-read in its place. The receipt (`model_delivery`) alone says
 * what the model got — that page, a withholding, or only a refusal — and the card claims a page was read on only for a
 * delivered, unrefused receipt that proves one (rows given or passed over, or `empty`); an older zero receipt that marks
 * neither keeps the neutral title.
 */
export type PersonalAccountContinuedModelPage = PersonReadEntryRequest & { model_page: "continued" };

export type PersonalAssistantTurnReceipt = { run_id: string } | { status: "changed" | "queued" | "failed" | "withdrawn" };

/**
 * A Space whose rows the personal Assistant may give its model now: one the
 * person is an active member of whose own model egress setting is on. Shown in
 * the composer for information only; each row is judged live when read. A
 * non-Personal Space's members are notified (pointer metadata only) when
 * `notifies_members`, by that Space's live setting.
 */
export interface PersonalAssistantModelSource {
  space_id: string;
  space_name: string;
  kind: "personal" | "team" | "household";
  notifies_members: boolean;
}

/**
 * Why the latest turn failed, published only for codes the person can act on: the
 * stable code alone, never the Run's error text, Provider or authorization details.
 * `model_route_unsettled`: nothing was sent and the conversation's session is kept;
 * sending the message again continues it.
 */
export const PERSONAL_ASSISTANT_PUBLIC_FAILURE_CODES = ["model_route_unsettled"] as const;
export type PersonalAssistantPublicFailureCode = (typeof PERSONAL_ASSISTANT_PUBLIC_FAILURE_CODES)[number];

export interface PersonalAssistantThread {
  project?: { id:string; space_id:string; name:string } | null;
  source_id?: string | null;
  primary?: boolean;
  busy?: boolean;
  session_id: string;
  created_at: string;
}

export interface PersonalAssistantConversation {
  participants?: { revision: string; chair: string; members: string[]; invitation_names?: string[] };
  queue?: Array<{ request_id: string; recipient?: string; text: string; status: "queued" | "failed" }>;
  session_id?: string;
  messages: Array<{ id: string; participant?: string; role: "user" | "assistant"; content: string; input_parts?: MessageOut["input_parts"]; awaiting_answer?: true; account_reads?: PersonalAccountReadDisplay[];
    /** The person's own decision cards the turn drafted (an Information follow card), under its reply. Only theirs. */
    action_previews?: MessageActionPreview[] }>;
  has_older: boolean;
  busy: boolean;
  failed: boolean;
  /** Shown in the composer: the Spaces whose rows may reach the model now (informational). */
  model_sources?: PersonalAssistantModelSource[];
  latest_run?: {
    id: string;
    space_id: string;
    stoppable: boolean;
    awaiting_review: boolean;
    status?: RunStatus;
    reply_missing?: boolean;
    failure_code?: PersonalAssistantPublicFailureCode;
  };
  /**
   * The read's own unconfirmed send (`request_id` query: a send whose receipt the browser never got), when it queued a
   * turn of this conversation: whether that turn failed, and nothing else of it. Absent when the request queued no
   * turn (its receipt is still unknown). A failed one is settled: sending the same message again needs a new
   * `request_id`, since the old one replays the failed turn.
   */
  request?: { request_id: string; failed: boolean };
}

export type PersonalAssistantRead =
  | { kind: "tasks"; query: string }
  | { kind: "materials"; query: string }
  | { kind: "notifications" };

export interface PersonalAssistantReadResult {
  items: Array<{ title: string | null; space: string | null; text: string }>;
}
