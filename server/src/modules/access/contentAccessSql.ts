import { createSourceReaderSql } from './sourceReaderSql.js';
import { isNoteAgentRead, noteAgentContentSql } from "./noteAgentPrivacy.js";
import { versionShownSql } from "../files/shownSql.js";
import { projectFolderReadAccessSql } from "../projectFolders/access.js";
import type { ContentProjectShareDeclaration } from "../ontology/entities.js";
import type { ContentResourceDefinition } from "./contentAccessRegistry.js";
import { contentResourceDefinition } from "./contentAccessRegistry.js";
import {
  isContentVisibility,
  type ContentVisibility,
} from "./contentAccessTypes.js";

interface ContentAccessSqlOptions {
  /**
   * Whether Space oversight can widen this predicate. Defaults to true for
   * ordinary viewer-facing reads. Pass `false` for queries whose output
   * becomes durable, multi-user-visible content (e.g. project public summary
   * generation) — oversight is a read-only, admin-facing capability and must
   * not let an oversight admin's own private-content visibility leak into
   * space-wide published artifacts (Decision Matrix #4: oversight does not
   * extend to publishing).
   */
  includeOversight?: boolean;
  /**
   * `false`: an Artifact read without the research-output gate, for a row that a Source fetch captured
   * (`source_raw_snapshot`) and so is no research call's output.
   */
  researchOrigin?: false;
}

/** The resource's owner-only row predicate (see `ownerOnlyPredicate`), or `false` when it declares none. */
export function contentOwnerOnlySql(resourceType: string, alias: string): string {
  assertSqlIdentifier(alias, "alias");
  const definition = contentResourceDefinition(resourceType);
  if (!definition) throw new Error(`Unknown content resource type: ${resourceType}`);
  return definition.ownerOnlyPredicate ? `COALESCE(${definition.ownerOnlyPredicate(alias)}, false)` : "false";
}

/** The rows of the resource that no content gate shows to anybody (see `withheldPredicate`), or `false` when it declares none. */
export function contentWithheldSql(resourceType: string, alias: string): string {
  assertSqlIdentifier(alias, "alias");
  const definition = contentResourceDefinition(resourceType);
  if (!definition) throw new Error(`Unknown content resource type: ${resourceType}`);
  return definition.withheldPredicate ? `COALESCE(${definition.withheldPredicate(alias)}, false)` : "false";
}

export function contentReadSql(
  resourceType: string,
  alias: string,
  userExpr: string,
  options?: ContentAccessSqlOptions,
): string {
  const definition = contentResourceDefinition(resourceType);
  if (!definition) throw new Error(`Unknown content resource type: ${resourceType}`);
  return contentAccessSql({ definition, alias, userExpr, includeOversight: options?.includeOversight, researchOrigin: options?.researchOrigin });
}

/**
 * The row read in full: `contentReadSql(…)` and a `contentAccessLevelSql(…)` of `full` at once. Written as one predicate
 * it names the viewer's grant and oversight once, where the pair names them three times; nested gates multiply that.
 */
export function contentFullReadSql(
  resourceType: string,
  alias: string,
  userExpr: string,
  options?: ContentAccessSqlOptions,
): string {
  const definition = contentResourceDefinition(resourceType);
  if (!definition) throw new Error(`Unknown content resource type: ${resourceType}`);
  return contentAccessSql({ definition, alias, userExpr, includeOversight: options?.includeOversight, researchOrigin: options?.researchOrigin, full: true });
}

/** Builds non-authoritative visibility filters without duplicating SQL literals. */
export function contentVisibilityFilterSql(
  alias: string,
  visibilities: readonly ContentVisibility[],
): string {
  assertSqlIdentifier(alias, "alias");
  if (visibilities.length === 0 || visibilities.some((value) => !isContentVisibility(value))) {
    throw new Error("Invalid content visibility filter");
  }
  const values = visibilities.map((value) => `'${value}'`).join(", ");
  return visibilities.length === 1
    ? `${alias}.visibility = ${values}`
    : `${alias}.visibility IN (${values})`;
}

export function contentVisibilityParamFilterSql(alias: string, valueExpr: string): string {
  assertSqlIdentifier(alias, "alias");
  if (!/^\$\d+$/.test(valueExpr)) throw new Error("Invalid content visibility parameter");
  return `${alias}.visibility = ${valueExpr}`;
}

/** Builds an owner filter using the registered owner column for the resource. */
export function contentOwnerFilterSql(
  resourceType: string,
  alias: string,
  userExpr: string,
): string {
  assertSqlIdentifier(alias, "alias");
  const definition = contentResourceDefinition(resourceType);
  if (!definition) throw new Error(`Unknown content resource type: ${resourceType}`);
  return `${alias}.${definition.ownerColumn} = ${userExpr}`;
}

export function contentAccessSql(input: {
  definition: ContentResourceDefinition;
  alias: string;
  userExpr: string;
  includeOversight?: boolean;
  researchOrigin?: false;
  /** Only rows whose level for this viewer is `full` (`contentFullReadSql`). */
  full?: true;
}): string {
  return contentRuleSql({ ...input, oversight: input.includeOversight === false ? "false" : "true", inFull: input.full ? "true" : "false" });
}

/** The rule itself, `oversight` and `inFull` being SQL conditions: a database function has them as parameters. */
export function contentRuleSql(input: {
  definition: ContentResourceDefinition; alias: string; userExpr: string; oversight: string; inFull: string; researchOrigin?: false;
}): string {
  const { definition, alias, userExpr, oversight, inFull } = input;
  assertSqlIdentifier(alias, "alias");
  const spaceExpr = `${alias}.space_id`;
  const ownerExpr = `${alias}.${definition.ownerColumn}`;
  const scopeSql = contentScopeSql(definition, alias, userExpr);
  const oversightSql = whenAndSql(oversight, `EXISTS (SELECT 1 FROM access_overseen_spaces(${userExpr}) overseen WHERE overseen.space_id = ${spaceExpr}${andWhenSql(inFull, "overseen.mode IN ('content', 'full')")})`);
  // A full read of a shared row needs the row's own level or a full grant; one of any level needs neither.
  const sharedSql = `(${alias}.visibility = 'space_shared'${andWhenSql(inFull, `${alias}.access_level = 'full'`)})
        OR (${alias}.visibility ${inFull === "false" ? "= 'selected_users'" : "IN ('space_shared', 'selected_users')"} AND ${viewerGrantSql(definition, alias, userExpr, inFull)})`;
  // Owner-only rows: no shared visibility, grant or oversight branch applies.
  const notOwnerOnlySql = definition.ownerOnlyPredicate ? `NOT COALESCE(${definition.ownerOnlyPredicate(alias)}, false)` : "true";

  return `(
    EXISTS (SELECT 1 FROM access_spaces(${userExpr}) joined WHERE joined.space_id = ${spaceExpr})
    AND ${scopeSql}
    ${definition.resourceType === "space_object" && isNoteAgentRead() ? `AND ${noteAgentContentSql(spaceExpr, `${alias}.id`)}` : ""}
    ${definition.withheldPredicate ? `AND NOT COALESCE(${definition.withheldPredicate(alias)}, false)` : ""}
    ${definition.resourceType==='artifact'&&input.researchOrigin!==false?`AND ${researchArtifactReadableSql(alias,userExpr,oversight)}`:''}
    AND ${alias}.visibility IN ('private', 'space_shared', 'selected_users')
    AND ${alias}.access_level IN ('full', 'summary')
    AND (
      ${ownerExpr} = ${userExpr}
      OR (${notOwnerOnlySql} AND (
        ${sharedSql}
        OR ${oversightSql}
      ))
    )
  )`;
}

/** ` AND condition`, asked only where `when` holds. */
const andWhenSql = (when: string, condition: string): string => when === "false" ? "" : when === "true" ? ` AND ${condition}` : ` AND (NOT ${when} OR ${condition})`;
const whenAndSql = (when: string, condition: string): string => when === "false" ? "false" : when === "true" ? condition : `(${when} AND ${condition})`;

/** The viewer holds a grant on the row that is not revoked: any one, or where `inFull` holds one of level `full`. */
function viewerGrantSql(definition: ContentResourceDefinition, alias: string, userExpr: string, inFull = "false"): string {
  return `EXISTS (SELECT 1 FROM access_grants(${userExpr}, '${definition.resourceType}') held
    WHERE held.space_id = ${alias}.space_id AND held.resource_id = ${alias}.id${andWhenSql(inFull, "held.access_level = 'full'")})`;
}

export function contentAccessLevelSql(input: {
  definition: ContentResourceDefinition;
  alias: string;
  userExpr: string;
  includeOversight?: boolean;
}): string {
  const { definition, alias, userExpr } = input;
  assertSqlIdentifier(alias, "alias");
  const spaceExpr = `${alias}.space_id`;
  const oversightFullSql = input.includeOversight === false
    ? "false"
    : contentOversightLevelAtLeastFullSql(spaceExpr, userExpr);
  const oversightEligibleSql = input.includeOversight === false
    ? "false"
    : contentOversightEligibleSql(spaceExpr, userExpr);
  const ownerOnlyLevelSql = definition.ownerOnlyPredicate
    ? `WHEN COALESCE(${definition.ownerOnlyPredicate(alias)}, false) THEN 'deny'
    ` : "";
  const withheldLevelSql = definition.withheldPredicate ? `WHEN COALESCE(${definition.withheldPredicate(alias)}, false) THEN 'deny'
    ` : "";
  return `(CASE
    ${withheldLevelSql}WHEN ${alias}.${definition.ownerColumn} = ${userExpr} THEN 'full'
    ${ownerOnlyLevelSql}WHEN ${alias}.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (${alias}.visibility = 'space_shared' AND ${alias}.access_level = 'full')
        OR ${viewerGrantSql(definition, alias, userExpr, "true")}
        OR ${oversightFullSql} THEN 'full'
      ELSE 'summary' END
    WHEN ${oversightFullSql} THEN 'full'
    WHEN ${oversightEligibleSql} THEN 'summary'
    ELSE ${alias}.access_level
  END)`;
}

/** True when the viewer is an active owner/admin of a Space with oversight enabled (any mode). */
function contentOversightEligibleSql(spaceExpr: string, userExpr: string): string {
  return `EXISTS (SELECT 1 FROM access_overseen_spaces(${userExpr}) overseen WHERE overseen.space_id = ${spaceExpr})`;
}

/** True when the viewer's oversight mode for this Space is `content` or `full` (full-level read). */
function contentOversightLevelAtLeastFullSql(spaceExpr: string, userExpr: string): string {
  return `EXISTS (SELECT 1 FROM access_overseen_spaces(${userExpr}) overseen WHERE overseen.space_id = ${spaceExpr} AND overseen.mode IN ('content', 'full'))`;
}

/** True only when the viewer's oversight mode is exactly `full`. */
export function contentFullOversightSql(spaceExpr: string, userExpr: string): string {
  return `EXISTS (SELECT 1 FROM access_overseen_spaces(${userExpr}) overseen WHERE overseen.space_id = ${spaceExpr} AND overseen.mode = 'full')`;
}

function contentScopeSql(
  definition: ContentResourceDefinition,
  alias: string,
  userExpr: string,
): string {
  const conditions: string[] = [];
  if (definition.resourceType === "artifact") {
    // Original uploads are Project-contained, including for the uploader and selected-user grants.
    // One whose file was removed is there no longer.
    conditions.push(`(${alias}.artifact_type <> 'project_document'
      OR (${projectReadAccessSql(`${alias}.space_id`, `${alias}.project_id`, userExpr)}
        AND (${alias}.file_version_id IS NULL OR ${versionShownSql("project_document", `${alias}.id`, `${alias}.file_version_id`)})))`);
  }
  if (definition.projectColumn) {
    const projectExpr = `${alias}.${definition.projectColumn}`;
    // The share term is appended only when the resource declares one. An
    // undeclared resource has no share term. Do not append `OR false`: that
    // puts a new branch in every plan for every content read.
    const sharedSql = definition.projectShare
      ? ` OR ${projectShareReadAccessSql(definition.projectShare, alias, userExpr)}`
      : "";
    conditions.push(
      `(${projectExpr} IS NULL OR ${projectReadAccessSql(`${alias}.space_id`, projectExpr, userExpr)}${sharedSql})`,
    );
  }
  if (definition.accessProjectColumn) {
    const projectExpr = `${alias}.${definition.accessProjectColumn}`;
    conditions.push(`(${projectExpr} IS NULL OR ${projectReadAccessSql(`${alias}.space_id`, projectExpr, userExpr)})`);
  }
  if (definition.projectFolderColumn) {
    const projectFolderExpr = `${alias}.${definition.projectFolderColumn}`;
    conditions.push(`(${projectFolderExpr} IS NULL OR ${projectFolderReadAccessSql({
      spaceExpr: `${alias}.space_id`,
      projectFolderExpr,
      userExpr,
    })})`);
  }
  return conditions.length > 0 ? `(${conditions.join(" AND ")})` : "true";
}

/**
 * True when the resource is shared into some Project the viewer can read.
 *
 * This widens the *scope* half of the gate and nothing else: `visibility`,
 * `access_level` and `content_access_grants` are separate conjuncts evaluated
 * after it, so sharing a `private` object into a Project does not make that
 * Project's members able to read it. A share removes the Project barrier; it is
 * not a grant.
 *
 * Its own table/column aliases are distinct from `projectReadAccessSql`'s
 * because the two appear as siblings in the same disjunction.
 */
function projectShareReadAccessSql(
  share: ContentProjectShareDeclaration,
  alias: string,
  userExpr: string,
): string {
  assertSqlIdentifier(share.tableName, "share table");
  assertSqlIdentifier(share.resourceColumn, "share resource column");
  assertSqlIdentifier(share.projectColumn, "share project column");
  assertSqlIdentifier(share.revokedColumn, "share revoked column");
  return `EXISTS (SELECT 1 FROM ${share.tableName} content_share
    JOIN access_projects(${userExpr}) shared_project ON shared_project.space_id = content_share.space_id AND shared_project.project_id = content_share.${share.projectColumn}
    WHERE content_share.space_id = ${alias}.space_id AND content_share.${share.resourceColumn} = ${alias}.id AND content_share.${share.revokedColumn} IS NULL)`;
}

export function projectReadAccessSql(
  spaceExpr: string,
  projectExpr: string,
  userExpr: string,
): string {
  return `EXISTS (SELECT 1 FROM access_projects(${userExpr}) read_project
    WHERE read_project.project_id = ${projectExpr} AND read_project.space_id = ${spaceExpr})`;
}

/** Catalog entries also expose metadata to active Space owners and admins for roster management. */
export function projectListAccessSql(spaceExpr: string, projectExpr: string, userExpr: string): string {
  return `(
    ${projectReadAccessSql(spaceExpr, projectExpr, userExpr)}
    OR EXISTS (
      SELECT 1 FROM space_memberships project_manager
       WHERE project_manager.space_id = ${spaceExpr}
         AND project_manager.user_id = ${userExpr}
         AND project_manager.status = 'active'
         AND project_manager.role IN ('owner', 'admin')
    )
  )`;
}

/**
 * Who reads a Room now, as one predicate over a `users` row: every Project
 * reader for the **mainline** (an active Space member, on its roster or not),
 * the active roster for a limited Room, and in both cases an active user who
 * still reads the Project. A conversation is frozen to exactly this audience
 * (`freezeConversationAudiences` through `roomAudience`), and every label
 * names it (`conversationAudienceColumnsSql`, `ROOM_AUDIENCE_SQL`), so a label
 * can neither omit somebody the freeze kept nor name somebody who lost the
 * Project.
 */
export function roomAudienceMemberSql(roomAlias: string, userAlias: string): string {
  return `(${userAlias}.status = 'active'
    AND CASE WHEN ${roomAlias}.is_mainline THEN EXISTS (
        SELECT 1 FROM space_memberships audience_space_member
         WHERE audience_space_member.space_id = ${roomAlias}.space_id
           AND audience_space_member.user_id = ${userAlias}.id
           AND audience_space_member.status = 'active'
      ) ELSE EXISTS (
        SELECT 1 FROM room_user_members audience_roster_member
         WHERE audience_roster_member.space_id = ${roomAlias}.space_id
           AND audience_roster_member.room_id = ${roomAlias}.id
           AND audience_roster_member.user_id = ${userAlias}.id
           AND audience_roster_member.status = 'active'
      ) END
    AND ${projectReadAccessSql(`${roomAlias}.space_id`, `${roomAlias}.project_id`, `${userAlias}.id`)})`;
}

/**
 * Who may read what happens in a Room — the predicate behind ADR 0018's
 * "the roster answers who may see these conversations", asked rather than
 * described (`modules/rooms.md`, Thread References).
 *
 * For the **mainline** it is every Project reader: `getProjectMainline` enrols
 * people on first open rather than syncing membership, so its
 * `room_user_members` rows are only the subset who have opened the Project,
 * and reading the roster would understate the audience — a missed disclosure
 * to whoever opens it next. For a limited Room it is the roster **intersected
 * with** Project readability: leaving a Project deletes the `project_members`
 * row and leaves every `room_user_members` row active, so the roster alone
 * counts people who can no longer read anything here.
 */
export function roomConversationReadAccessSql(
  spaceExpr: string,
  roomExpr: string,
  userExpr: string,
): string {
  return `EXISTS (
    SELECT 1
      FROM rooms audience_room
     WHERE audience_room.id = ${roomExpr}
       AND audience_room.space_id = ${spaceExpr}
       AND (
         audience_room.is_mainline
         OR EXISTS (
           SELECT 1 FROM room_user_members audience_member
            WHERE audience_member.space_id = audience_room.space_id
              AND audience_member.room_id = audience_room.id
              AND audience_member.user_id = ${userExpr}
              AND audience_member.status = 'active'
         )
       )
       AND ${projectReadAccessSql("audience_room.space_id", "audience_room.project_id", userExpr)}
  )`;
}

/**
 * Whether a viewer is inside one Room conversation's own audience
 * (`.agent/modules/rooms.md`, "Conversation audience"). A conversation is
 * normally visible to its whole Room; one frozen when someone joined without
 * its history (`room_conversation_audiences`) is visible only to the people
 * recorded for it. This term is ANDed with the Room's read gate, never used
 * alone: being recorded for a conversation does not survive leaving its Room
 * or its Project.
 */
export function roomConversationAudienceSql(
  spaceExpr: string,
  sessionExpr: string,
  userExpr: string,
): string {
  return `EXISTS (SELECT 1 FROM access_conversation(${userExpr}, ${spaceExpr}, ${sessionExpr}))`;
}

/**
 * Who may read one Room conversation: the Room's read gate and the
 * conversation's own audience. A null session (a Room-level question such as
 * a Room without conversations) reduces to the Room gate.
 */
export function roomSessionReadAccessSql(
  spaceExpr: string,
  roomExpr: string,
  sessionExpr: string,
  userExpr: string,
): string {
  return `(${roomConversationReadAccessSql(spaceExpr, roomExpr, userExpr)}
    AND (${sessionExpr} IS NULL OR ${roomConversationAudienceSql(spaceExpr, sessionExpr, userExpr)}))`;
}

/**
 * Room-backed Run outputs remain readable only while the viewer is an active
 * member of that Run's Room. Generic content grants are intentionally not
 * sufficient: a selected-user grant on an artifact or Proposal must not keep
 * a removed Room member's historical output visible.
 */
export function roomRunReadAccessSql(
  runExpr: string,
  spaceExpr: string,
  userExpr: string,
): string {
  return `NOT EXISTS (SELECT 1 FROM runs room_read_run
    CROSS JOIN LATERAL access_refusing_room(${userExpr}, room_read_run.space_id, room_read_run.run_group_id, room_read_run.session_id)
    WHERE room_read_run.id = ${runExpr} AND room_read_run.space_id = ${spaceExpr})`;
}

/** For a complete runs row only. Avoid looking the very same row up by id
 * for every candidate, especially on a cold, unfiltered attention read. */
export function runRowReadSql(userParam: string, alias = "r"): string {
  assertSqlIdentifier(alias, "alias");
  return `${contentReadSql("run", alias, userParam)}
    AND NOT EXISTS (SELECT 1 FROM access_refusing_room(${userParam}, ${alias}.space_id, ${alias}.run_group_id, ${alias}.session_id))`;
}

interface ReferenceOptions { includeOversight?: boolean; /** Read in full. */ requireFull?: boolean }

/**
 * `contentReadSql(…)` for a row that a statement reaches through another one — a Run's Thread, a Task's Artifact — asked
 * by its id of a called function (`access_reads`), which keeps its own plan. The row that a statement lists, or locks,
 * keeps `contentReadSql`: a call for each row of a long list is slow, and a lock's recheck must see the locked row.
 */
export function contentReferenceReadSql(resourceType: string, alias: string, userExpr: string, options?: ReferenceOptions): string {
  assertSqlIdentifier(alias, "alias");
  const read = referenceSql(resourceType, `${alias}.space_id`, `${alias}.id`, userExpr, options);
  return resourceType === "space_object" && isNoteAgentRead() ? `(${read} AND ${noteAgentContentSql(`${alias}.space_id`, `${alias}.id`)})` : read;
}

function referenceSql(resourceType: string, spaceExpr: string, idExpr: string, userExpr: string, options?: ReferenceOptions): string {
  if (!contentResourceDefinition(resourceType)) throw new Error(`Unknown content resource type: ${resourceType}`);
  return `access_reads(${userExpr}, '${resourceType}', ${spaceExpr}, ${idExpr}, ${options?.requireFull === true}, ${options?.includeOversight !== false})`;
}

/** `roomRunReadAccessSql(…)` for a reference, as above. */
const roomRunReferenceSql = (runExpr: string, spaceExpr: string, userExpr: string): string => `access_run_room(${userExpr}, ${spaceExpr}, ${runExpr})`;

/** `artifactReadSql(…)` for a reference, as above. */
export const artifactReferenceReadSql = (userExpr: string, alias: string, options?: ReferenceOptions): string =>
  `(${contentReferenceReadSql("artifact", alias, userExpr, options)} AND ${roomRunReferenceSql(`${alias}.run_id`, `${alias}.space_id`, userExpr)})`;

/** Whether the viewer reads the Space object of this id, one not deleted, by its own access (`requireFull`: in full). */
export function spaceObjectReadableSql(spaceExpr: string, objectExpr: string, userExpr: string, requireFull = false, options?: { includeOversight?: boolean }): string {
  const read = `EXISTS (SELECT 1 FROM access_space_object(${userExpr}, ${spaceExpr}, ${objectExpr}, ${requireFull}, ${options?.includeOversight !== false}))`;
  return isNoteAgentRead() ? `(${read} AND ${noteAgentContentSql(spaceExpr, objectExpr)})` : read;
}

export function assertSqlIdentifier(value: string, label: string): void {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) {
    throw new Error(`Invalid content access SQL ${label}`);
  }
}

/**
 * A viewer-scoped read of a Run row, and of the rows that inherit a Run's Room.
 *
 * The content predicate is not sufficient on its own: its oversight branch
 * admits a Space owner or admin who is inside the Project, and a Room is a
 * visibility boundary that holds against them too (ADR 0018 decision 3). A read
 * of a Run, or of a row whose only reason to exist is a Run — a Proposal, an
 * Artifact, a Task's Run list, an evaluation, a work event — must carry both
 * terms. Do not carry only one. The detail page and every list have to
 * agree, or a list shows a Run the detail page then denies.
 *
 * The Task, Board, work-view, updates-feed, Home and agent-group surfaces
 * use these. Other readers carry the content predicate alone, and several
 * of them return artifact bodies. `projects`, `proposals`, `runs`
 * and `artifacts` write the same pair beside their own predicates rather
 * than calling these.
 *
 * These live here rather than in `runs` because every domain that shows a Run's
 * output reads them: tasks, projectWork, projects, proposals, plans, Home. A
 * predicate each of those imports from a product module would be the
 * cross-domain coupling B33 asks them to avoid; `access` is where the shared
 * read predicates already are.
 */
export function runReadSql(userParam: string, alias = "r", options?: {includeOversight?:boolean}): string {
  assertSqlIdentifier(alias, "alias");
  return `${contentReadSql("run", alias, userParam,options)}
    AND ${roomRunReadAccessSql(`${alias}.id`, `${alias}.space_id`, userParam)}`;
}

/** A Proposal inherits the Room of the Run that created it. */
export function proposalReadSql(userParam: string, alias = "p"): string {
  assertSqlIdentifier(alias, "alias");
  return `${contentReadSql("proposal", alias, userParam)}
    AND ${roomRunReadAccessSql(`${alias}.created_by_run_id`, `${alias}.space_id`, userParam)}`;
}

/** An Artifact inherits the Room of the Run that produced it. */
export function artifactReadSql(userParam: string, alias = "a", options?: ContentAccessSqlOptions): string {
  assertSqlIdentifier(alias, "alias");
  return `${contentReadSql("artifact", alias, userParam, options)}
    AND ${roomRunReadAccessSql(`${alias}.run_id`, `${alias}.space_id`, userParam)}`;
}

/**
 * A row that exists only because a Run produced it — an evaluation, a work
 * event, a continuation — is readable only while that Run is.
 *
 * A row whose Run reference is NULL was not produced by a Run (a person's own
 * evaluation, for instance) and is left to whatever gates its parent. The Run
 * is named by an expression, not a column, because a work event carries it
 * inside `data_json` rather than in a column of its own.
 */
export function runInheritedReadSql(runExpr: string, spaceExpr: string, userParam: string, options?: {includeOversight?:boolean}): string {
  return `(${runExpr} IS NULL OR (${referenceSql("run", spaceExpr, runExpr, userParam, options)} AND ${roomRunReferenceSql(runExpr, spaceExpr, userParam)}))`;
}

/** The Thread and originating Run must still admit the reader of an existing research call. */
export function researchCallReadableSql(alias: string, user: string, includeOversight?: boolean): string {
  return `(EXISTS(SELECT 1 FROM space_objects metadata_thread WHERE metadata_thread.id=${alias}.research_call_json->>'thread_id' AND metadata_thread.space_id=${alias}.space_id AND metadata_thread.primary_project_id=${alias}.project_id AND ${contentReferenceReadSql("space_object","metadata_thread",user,{includeOversight,requireFull:true})}) AND ${runInheritedReadSql(`${alias}.research_call_json->>'requested_by_run_id'`,`${alias}.space_id`,user,{includeOversight})})`;
}

export const {
  sourceItemFullContentReadClause,
  sourceItemConnectionGateClause,
  sourceItemHistoricalEligibilityClause,
  connectionAdmitsReaderClause,
  sourceConnectionLiveSubscriberClause,
  sourceConnectionDeliveredToReaderClause,
  sourceConnectionReaderConsentClause,
  sourceItemConnectionRuleSql,
  sourceConnectionConsentRuleSql,
} = createSourceReaderSql(contentReadSql, contentFullReadSql);

/**
 * Additive provenance gate in the existing Artifact ACL; no new visibility state or publication. Few Artifacts have such
 * an origin, so what each origin needs is asked by a called function (`researchOutputsReadableRuleSql`). `OFFSET 0` keeps
 * PostgreSQL from asking it of every operation before it looks which of them produced the Artifact.
 */
export function researchArtifactReadableSql(artifact:string,user:string,oversight:string):string{
 return `NOT EXISTS(SELECT 1 FROM (SELECT operation_id FROM access_research_origins(${artifact}.id,${artifact}.space_id,${artifact}.run_id) OFFSET 0) produced WHERE NOT access_research_outputs(${user},produced.operation_id,${oversight}))`;
}

/** The body of `access_research_outputs`: what a research operation (`artifact_origin`) needs for its outputs to be read. */
export function researchOutputsReadableRuleSql(user:string,includeOversight:boolean):string{
 return `(
 ${researchCallReadableSql('artifact_origin',user,includeOversight)}
 AND artifact_origin.research_call_json->>'schema_version'='research_call.v1'
 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.progress_json->'source_item_ids')='array' THEN artifact_origin.progress_json->'source_item_ids' ELSE '[]'::jsonb END) origin_item_id WHERE NOT EXISTS(SELECT 1 FROM source_items origin_item WHERE origin_item.id=origin_item_id AND origin_item.space_id=artifact_origin.space_id AND ${sourceItemFullContentReadClause('origin_item',user)}))
 AND NOT EXISTS(SELECT 1 FROM (SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.research_call_json->'scope'->'source_channel_ids')='array' THEN artifact_origin.research_call_json->'scope'->'source_channel_ids' ELSE '[]'::jsonb END) AS id UNION SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.progress_json->'channel_ids')='array' THEN artifact_origin.progress_json->'channel_ids' ELSE '[]'::jsonb END)) origin_channel_id WHERE NOT EXISTS(SELECT 1 FROM source_channels origin_channel JOIN source_connections origin_connection ON origin_connection.id=origin_channel.source_connection_id AND origin_connection.space_id=origin_channel.space_id WHERE origin_channel.id=origin_channel_id.id AND origin_channel.space_id=artifact_origin.space_id AND ${contentFullReadSql('source_connection','origin_connection',user,{includeOversight:false})}))
 )`;
}
