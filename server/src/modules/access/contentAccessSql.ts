import {researchArtifactReadableSql} from '../projectResearch/researchArtifactAccess.js';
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
}

/** The resource's owner-only row predicate (see `ownerOnlyPredicate`), or `false` when it declares none. */
export function contentOwnerOnlySql(resourceType: string, alias: string): string {
  assertSqlIdentifier(alias, "alias");
  const definition = contentResourceDefinition(resourceType);
  if (!definition) throw new Error(`Unknown content resource type: ${resourceType}`);
  return definition.ownerOnlyPredicate ? `COALESCE(${definition.ownerOnlyPredicate(alias)}, false)` : "false";
}

export function contentReadSql(
  resourceType: string,
  alias: string,
  userExpr: string,
  options?: ContentAccessSqlOptions,
): string {
  const definition = contentResourceDefinition(resourceType);
  if (!definition) throw new Error(`Unknown content resource type: ${resourceType}`);
  return contentAccessSql({ definition, alias, userExpr, includeOversight: options?.includeOversight });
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
}): string {
  const { definition, alias, userExpr } = input;
  assertSqlIdentifier(alias, "alias");
  const idExpr = `${alias}.id`;
  const spaceExpr = `${alias}.space_id`;
  const ownerExpr = `${alias}.${definition.ownerColumn}`;
  const scopeSql = contentScopeSql(definition, alias, userExpr);
  const oversightEligibleSql = input.includeOversight === false
    ? "false"
    : contentOversightEligibleSql(spaceExpr, userExpr);
  // Owner-only rows: no shared visibility, grant or oversight branch applies.
  const notOwnerOnlySql = definition.ownerOnlyPredicate ? `NOT COALESCE(${definition.ownerOnlyPredicate(alias)}, false)` : "true";

  return `(
    EXISTS (
      SELECT 1
        FROM space_memberships content_member
       WHERE content_member.space_id = ${spaceExpr}
         AND content_member.user_id = ${userExpr}
         AND content_member.status = 'active'
    )
    AND ${scopeSql}
    ${definition.resourceType==='artifact'?`AND ${researchArtifactReadableSql(alias,userExpr,input.includeOversight)}`:''}
    AND ${alias}.visibility IN ('private', 'space_shared', 'selected_users')
    AND ${alias}.access_level IN ('full', 'summary')
    AND (
      ${ownerExpr} = ${userExpr}
      OR (${notOwnerOnlySql} AND (
        ${alias}.visibility = 'space_shared'
        OR (
          ${alias}.visibility = 'selected_users'
          AND EXISTS (
            SELECT 1
              FROM content_access_grants content_grant
             WHERE content_grant.space_id = ${spaceExpr}
               AND content_grant.resource_type = '${definition.resourceType}'
               AND content_grant.resource_id = ${idExpr}
               AND content_grant.grantee_user_id = ${userExpr}
               AND content_grant.revoked_at IS NULL
          )
        )
        OR ${oversightEligibleSql}
      ))
    )
  )`;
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
  return `(CASE
    WHEN ${alias}.${definition.ownerColumn} = ${userExpr} THEN 'full'
    ${ownerOnlyLevelSql}WHEN ${alias}.visibility = 'space_shared' THEN
      CASE WHEN ${alias}.access_level = 'full' OR EXISTS (
        SELECT 1 FROM content_access_grants content_level_grant
         WHERE content_level_grant.space_id = ${spaceExpr}
           AND content_level_grant.resource_type = '${definition.resourceType}'
           AND content_level_grant.resource_id = ${alias}.id
           AND content_level_grant.grantee_user_id = ${userExpr}
           AND content_level_grant.access_level = 'full'
           AND content_level_grant.revoked_at IS NULL
      ) OR ${oversightFullSql} THEN 'full'
      ELSE 'summary' END
    WHEN ${alias}.visibility = 'selected_users' THEN
      CASE WHEN EXISTS (
        SELECT 1 FROM content_access_grants content_level_grant
         WHERE content_level_grant.space_id = ${spaceExpr}
           AND content_level_grant.resource_type = '${definition.resourceType}'
           AND content_level_grant.resource_id = ${alias}.id
           AND content_level_grant.grantee_user_id = ${userExpr}
           AND content_level_grant.access_level = 'full'
           AND content_level_grant.revoked_at IS NULL
      ) OR ${oversightFullSql} THEN 'full'
      ELSE 'summary' END
    WHEN ${oversightFullSql} THEN 'full'
    WHEN ${oversightEligibleSql} THEN 'summary'
    ELSE ${alias}.access_level
  END)`;
}

/** True when the viewer is an active owner/admin of a Space with oversight enabled (any mode). */
function contentOversightEligibleSql(spaceExpr: string, userExpr: string): string {
  return `(
    EXISTS (
      SELECT 1 FROM spaces content_oversight_space
       WHERE content_oversight_space.id = ${spaceExpr}
         AND content_oversight_space.oversight_mode <> 'none'
    )
    AND EXISTS (
      SELECT 1 FROM space_memberships content_oversight_member
       WHERE content_oversight_member.space_id = ${spaceExpr}
         AND content_oversight_member.user_id = ${userExpr}
         AND content_oversight_member.status = 'active'
         AND content_oversight_member.role IN ('owner', 'admin')
    )
  )`;
}

/** True when the viewer's oversight mode for this Space is `content` or `full` (full-level read). */
function contentOversightLevelAtLeastFullSql(spaceExpr: string, userExpr: string): string {
  return `(
    EXISTS (
      SELECT 1 FROM spaces content_oversight_level_space
       WHERE content_oversight_level_space.id = ${spaceExpr}
         AND content_oversight_level_space.oversight_mode IN ('content', 'full')
    )
    AND EXISTS (
      SELECT 1 FROM space_memberships content_oversight_level_member
       WHERE content_oversight_level_member.space_id = ${spaceExpr}
         AND content_oversight_level_member.user_id = ${userExpr}
         AND content_oversight_level_member.status = 'active'
         AND content_oversight_level_member.role IN ('owner', 'admin')
    )
  )`;
}

/** True only when the viewer's oversight mode is exactly `full`. */
export function contentFullOversightSql(spaceExpr: string, userExpr: string): string {
  return `(
    EXISTS (
      SELECT 1 FROM spaces content_full_oversight_space
       WHERE content_full_oversight_space.id = ${spaceExpr}
         AND content_full_oversight_space.oversight_mode = 'full'
    )
    AND EXISTS (
      SELECT 1 FROM space_memberships content_full_oversight_member
       WHERE content_full_oversight_member.space_id = ${spaceExpr}
         AND content_full_oversight_member.user_id = ${userExpr}
         AND content_full_oversight_member.status = 'active'
         AND content_full_oversight_member.role IN ('owner', 'admin')
    )
  )`;
}

function contentScopeSql(
  definition: ContentResourceDefinition,
  alias: string,
  userExpr: string,
): string {
  const conditions: string[] = [];
  if (definition.resourceType === "artifact") {
    // Original uploads are Project-contained, including for the uploader and selected-user grants.
    conditions.push(`(${alias}.artifact_type <> 'project_document'
      OR ${projectReadAccessSql(`${alias}.space_id`, `${alias}.project_id`, userExpr)})`);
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
  return `EXISTS (
    SELECT 1
      FROM ${share.tableName} content_share
      JOIN projects content_share_project
        ON content_share_project.id = content_share.${share.projectColumn}
       AND content_share_project.space_id = content_share.space_id
      JOIN spaces content_share_space ON content_share_space.id = content_share_project.space_id
      LEFT JOIN project_members content_share_member
        ON content_share_member.space_id = content_share_project.space_id
       AND content_share_member.project_id = content_share_project.id
       AND content_share_member.user_id = ${userExpr}
       AND content_share_member.status = 'active'
     WHERE content_share.space_id = ${alias}.space_id
       AND content_share.${share.resourceColumn} = ${alias}.id
       AND content_share.${share.revokedColumn} IS NULL
       AND content_share_project.deleted_at IS NULL
       AND (
         content_share_space.type = 'personal'
         OR content_share_project.owner_user_id = ${userExpr}
         OR content_share_member.user_id IS NOT NULL
       )
  )`;
}

export function projectReadAccessSql(
  spaceExpr: string,
  projectExpr: string,
  userExpr: string,
): string {
  return `EXISTS (
    SELECT 1
      FROM projects content_project
      JOIN spaces content_project_space ON content_project_space.id = content_project.space_id
      LEFT JOIN project_members content_project_member
        ON content_project_member.space_id = content_project.space_id
       AND content_project_member.project_id = content_project.id
       AND content_project_member.user_id = ${userExpr}
       AND content_project_member.status = 'active'
     WHERE content_project.id = ${projectExpr}
       AND content_project.space_id = ${spaceExpr}
       AND content_project.deleted_at IS NULL
       AND (
         content_project_space.type = 'personal'
         OR content_project.owner_user_id = ${userExpr}
         OR content_project_member.user_id IS NOT NULL
       )
  )`;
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
  return `(
    NOT EXISTS (
      SELECT 1 FROM room_conversation_audiences conversation_audience
       WHERE conversation_audience.session_id = ${sessionExpr}
         AND conversation_audience.space_id = ${spaceExpr}
    )
    OR EXISTS (
      SELECT 1 FROM room_conversation_audience_members conversation_audience_member
       WHERE conversation_audience_member.session_id = ${sessionExpr}
         AND conversation_audience_member.space_id = ${spaceExpr}
         AND conversation_audience_member.user_id = ${userExpr}
    )
  )`;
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
  const roomIdSql = `COALESCE(room_group.room_id, room_session.room_id)`;
  const roomRunSql = `
    FROM runs room_run
    LEFT JOIN agent_run_groups room_group
      ON room_group.id=room_run.run_group_id AND room_group.space_id=room_run.space_id
    LEFT JOIN sessions room_session
      ON room_session.id=room_run.session_id AND room_session.space_id=room_run.space_id
   WHERE room_run.id=${runExpr}
     AND room_run.space_id=${spaceExpr}
     AND ${roomIdSql} IS NOT NULL`;
  return `(
    NOT EXISTS (SELECT 1 ${roomRunSql})
    OR EXISTS (
      SELECT 1
        FROM runs room_read_run
        LEFT JOIN agent_run_groups room_read_group
          ON room_read_group.id=room_read_run.run_group_id
         AND room_read_group.space_id=room_read_run.space_id
        LEFT JOIN sessions room_read_session
          ON room_read_session.id=room_read_run.session_id
         AND room_read_session.space_id=room_read_run.space_id
        JOIN rooms room_scope
          ON room_scope.id=COALESCE(room_read_group.room_id, room_read_session.room_id)
         AND room_scope.space_id=room_read_run.space_id
        JOIN room_user_members room_member
          ON room_member.room_id=room_scope.id
         AND room_member.space_id=room_scope.space_id
         AND room_member.user_id=${userExpr}
         AND room_member.status='active'
       WHERE room_read_run.id=${runExpr}
         AND room_read_run.space_id=${spaceExpr}
         AND room_scope.status='active'
         AND ${projectReadAccessSql("room_scope.space_id", "room_scope.project_id", userExpr)}
         -- A Run of a conversation frozen to an earlier audience stays inside it.
         AND (
           COALESCE(room_read_group.session_id, room_read_session.id) IS NULL
           OR ${roomConversationAudienceSql("room_read_run.space_id", "COALESCE(room_read_group.session_id, room_read_session.id)", userExpr)}
         )
    )
  )`;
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
  return `(${runExpr} IS NULL OR EXISTS (
    SELECT 1
      FROM runs run_inherited
     WHERE run_inherited.id = ${runExpr}
       AND run_inherited.space_id = ${spaceExpr}
       AND ${runReadSql(userParam, "run_inherited",options)}
  ))`;
}
