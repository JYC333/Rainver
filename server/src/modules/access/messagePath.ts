/**
 * The visible path of a conversation.
 *
 * `messages` is a tree: `parent_message_id` points at the message a row
 * replies to, and a parent with two children is two branches of the same
 * conversation (an edit-and-resend, a regenerate). `sessions.head_message_id`
 * names the newest message on the branch the conversation is currently on, so
 * the visible transcript is the head plus its ancestors — not every row of the
 * session in timestamp order, which would interleave abandoned branches with
 * the live one.
 *
 * The ancestry is materialized rather than walked. Each message carries
 * `branch_path` (the lineage of branches it belongs to, as a `/`-delimited
 * prefix) and `path_depth` (its position on that branch, from the session's
 * first message). A message is an ancestor-or-self of the head exactly when
 *
 *   head.branch_path LIKE message.branch_path || '%'  AND
 *   message.path_depth <= head.path_depth
 *
 * which the `(space_id, session_id, path_depth, id)` index answers as one
 * range scan — so a page read still stops at `LIMIT` rows. Walking
 * `parent_message_id` in a recursive CTE gives the same answer but has to
 * materialize the whole conversation before it can return any page of it.
 *
 * A session that has never branched is the degenerate case: one branch,
 * `branch_path = '/'`, and the range is every row it has.
 */

/** The lineage a session's first branch belongs to. */
export const ROOT_BRANCH_PATH = "/";

/**
 * A predicate restricting `<alias>` to the visible path of the session named
 * by `$<sessionParam>` in `$<spaceParam>`.
 *
 * Prefix alone is not enough. A fork's branch `/<depth>:<id>/` extends `/`, so
 * a plain prefix match would also admit the *sibling* messages that stayed on
 * `/` past the fork point — they share the ancestor branch but were never
 * ancestors of this head. The fork depth encoded in each segment is what
 * bounds them out: a message on an ancestor branch is on this path only if it
 * sits at or above the depth where the head's lineage left that branch.
 *
 * A session with no head has no visible path and matches nothing, which is
 * correct: it has no messages yet. (A session that has messages always has a
 * head — they are written in the same statement.)
 */
/**
 * Branch-path ancestry predicate against a pre-joined session head row.
 * Shared by `visibleMessagePathSql` and batched readers that resolve each
 * session's head once per session instead of repeating the lookup per message.
 */
export function visibleMessagePathAgainstHeadSql(input: {
  alias: string;
  headDepthExpr: string;
  headBranchExpr: string;
}): string {
  const { alias, headDepthExpr, headBranchExpr } = input;
  return `(${headDepthExpr} IS NOT NULL
    AND ${alias}.path_depth <= ${headDepthExpr}
    -- starts_with, not LIKE: a branch segment is built from a message id,
    -- and LIKE would read a percent or underscore in one as a wildcard.
    -- Do not switch to LIKE because ids are UUIDs.
    AND starts_with(${headBranchExpr}, ${alias}.branch_path)
    -- The ceiling: where the head's lineage forked away from this
    -- message's branch. Take the first segment of the head's path beyond
    -- this message's prefix, of the form depth:id, and its depth is the
    -- last depth the two shared. On the head's own branch there is no such
    -- segment and the ceiling is the head itself.
    AND ${alias}.path_depth <= COALESCE(
          NULLIF(split_part(
            split_part(
              right(${headBranchExpr}, -length(${alias}.branch_path)),
              '/', 1),
            ':', 1), '')::int,
          ${headDepthExpr}))`;
}

export function visibleMessagePathSql(input: {
  alias: string;
  spaceParam: string;
  sessionParam: string;
}): string {
  const { alias, spaceParam, sessionParam } = input;
  return `EXISTS (
    SELECT 1
      FROM sessions path_session
      JOIN messages path_head
        ON path_head.id = path_session.head_message_id
       AND path_head.space_id = path_session.space_id
       AND path_head.session_id = path_session.id
     WHERE path_session.id = ${sessionParam}
       AND path_session.space_id = ${spaceParam}
       AND ${visibleMessagePathAgainstHeadSql({
         alias,
         headDepthExpr: "path_head.path_depth",
         headBranchExpr: "path_head.branch_path",
       })}
  )`;
}

/** A durable message replaced by Retry stays auditable but leaves active conversation reads. */
export function nonSupersededMessageSql(alias: string): string {
  return `COALESCE(${alias}.metadata_json->>'retry_superseded', 'false') <> 'true'`;
}

function visibleRoomTranscriptNonPathSql(alias: string): string {
  return `COALESCE(${alias}.metadata_json->>'room_display', 'conversation') <> 'internal'
    AND NOT (
      ${alias}.role='system'
      AND COALESCE(${alias}.metadata_json->>'room_display','')='system_notice'
      AND COALESCE(${alias}.metadata_json->>'execution_event','')='workspace_integration'
      AND COALESCE(${alias}.metadata_json->'execution_details'->>'outcome','') IN ('failed','conflict','verification_failed','repair_started')
      AND EXISTS (SELECT 1 FROM workspace_change_sets settled_change
        WHERE settled_change.id=${alias}.metadata_json->'execution_details'->>'change_set_id'
          AND settled_change.space_id=${alias}.space_id AND settled_change.state='no_changes'
          AND (settled_change.verification_json ? 'adopted_by_change_id'
            OR settled_change.verification_json->>'adoption_proof'='target_paths_match'
            OR EXISTS (SELECT 1 FROM task_merges settled_merge
              WHERE settled_merge.change_set_id=settled_change.id AND settled_merge.space_id=settled_change.space_id
                AND settled_merge.status='no_changes' AND settled_merge.detail_json ? 'already_present_at')))
    )
    AND ${nonSupersededMessageSql(alias)}`;
}

/**
 * Whether a person's `message` started this Run, itself or as a retry: what a
 * transcript shows a turn under, before its reply and when it has none.
 */
export function messageStartedRunSql(message: string, run: string): string {
  return `(${message}.run_id=${run} OR ${message}.metadata_json->'run_ids' ? ${run}::text
    OR ${message}.metadata_json->'retry_run_ids' ? ${run}::text)`;
}

/** Room transcript visibility against a pre-joined session head row. */
export function visibleRoomTranscriptAgainstHeadSql(input: {
  alias: string;
  headDepthExpr: string;
  headBranchExpr: string;
}): string {
  return `${visibleMessagePathAgainstHeadSql(input)}
    AND ${visibleRoomTranscriptNonPathSql(input.alias)}`;
}

/**
 * The human transcript of a Room conversation: the visible path, minus
 * `room_display = internal` execution instructions and retry-superseded
 * replies. Superseded integration notices also leave the transcript when
 * the saved batch is confirmed in a later publication.
 * Agent replay and continuation lookups read internal rows.
 * List, preview, and summary surfaces that people see must not.
 */
export function visibleRoomTranscriptSql(input: {
  alias: string;
  spaceParam: string;
  sessionParam: string;
}): string {
  return `${visibleMessagePathSql(input)}
    AND ${visibleRoomTranscriptNonPathSql(input.alias)}`;
}

/**
 * Where a new message lands, given the message it replies to.
 *
 * Appending to the tip continues that branch. Replying to anything else forks:
 * the new message starts its own branch, whose segment records both the depth
 * the fork happened at and the message that started it. The depth is what lets
 * a read tell an ancestor of this branch from a sibling that stayed behind on
 * the parent branch (see `visibleMessagePathSql`); the id keeps two forks from
 * the same point distinct.
 */
export function childBranchPath(input: {
  parentBranchPath: string;
  parentIsTip: boolean;
  childMessageId: string;
  /**
   * The depth of the message being replied to — the last depth this branch
   * shares with the one it leaves. The read compares `path_depth <=` against
   * it, so it must name the fork point itself, not the first message past it.
   */
  parentDepth: number;
}): string {
  return input.parentIsTip
    ? input.parentBranchPath
    : `${input.parentBranchPath}${input.parentDepth}:${input.childMessageId}/`;
}

/** A human answer closes only the visible branch's question sent to this Agent.
 * The dispatch Run is durable acceptance evidence; a drafted/failed send has none.
 */
export function openHumanQuestionSql(message: string, run: string): string {
  // CASE guards the lookup: PostgreSQL can evaluate an AND's subquery before
  // its other operands and search for answers to ordinary assistant replies.
  return `CASE WHEN (${message}.metadata_json->>'awaiting_answer')='true'
    AND ${run}.delegation_id IS NULL THEN NOT EXISTS (
      SELECT 1 FROM messages reply
      JOIN runs dispatched ON dispatched.space_id=reply.space_id
        AND dispatched.session_id=reply.session_id AND dispatched.agent_id=${run}.agent_id
        AND dispatched.model_override_json->'chat_turn'->>'user_message_id'=reply.id
      WHERE reply.space_id=${message}.space_id AND reply.session_id=${message}.session_id
        AND reply.role='user' AND reply.user_id IS NOT NULL AND reply.path_depth>${message}.path_depth
        AND ${visibleRoomTranscriptSql({alias:"reply",spaceParam:`${message}.space_id`,sessionParam:`${message}.session_id`})}
    ) ELSE false END`;
}
