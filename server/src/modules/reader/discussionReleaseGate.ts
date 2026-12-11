import type { Queryable } from "../routeUtils/common.js";

/**
 * Which delivered discussion threads (`reader_comment_thread`) and comments (`reader_comment`) of annotations
 * (`reader.annotations.threads`) are still what that read gives, as `PgCommentRepository.listThreads` lists them — a
 * thread not archived, and a comment still active in a thread not archived — each with its generation now
 * (`access_revision`, migration 0055: a thread's archive and restore, a comment's text and status). The annotation each
 * is on and its document are pinned beside them through their own gates, so this judges the discussion alone. The
 * release's final judgement pins each given thread and comment to the generation it was given under, and a continuation
 * at the queue, the bind and history requires that same generation (`deliveredRootsUnreadable`): archiving one thread, or
 * one comment, through its writer (`updateThread`, `updateComment`) stops exactly the contexts given it, and so does a
 * thread or comment restored since — or a comment whose text was rewritten — even when no check ran in between.
 *
 * With `lock`, the threads named directly and those holding the named comments, then the comments, are held `FOR SHARE`
 * in id order — after the annotations they are on, the order their writers take them (`lockReaderWriteTarget`: the
 * annotation, its thread, then the comment): one committed after a REPEATABLE READ caller's snapshot fails the caller
 * with 40001 (it reads again), and one committing later waits for the caller.
 */
export async function readableReaderDiscussionRoots(
  db: Queryable, spaceId: string,
  roots: { threads: readonly string[]; comments: readonly string[] }, lock: boolean,
): Promise<{ threads: Map<string, string>; comments: Map<string, string> }> {
  const threads = [...new Set(roots.threads)].sort();
  const comments = [...new Set(roots.comments)].sort();
  if (!threads.length && !comments.length) return { threads: new Map(), comments: new Map() };
  if (lock) {
    const held = (await db.query<{ id: string }>(
      `SELECT id FROM reader_comment_threads WHERE space_id=$1 AND id=ANY($2::varchar[])
       UNION SELECT thread_id FROM reader_comments WHERE space_id=$1 AND id=ANY($3::varchar[]) ORDER BY 1`,
      [spaceId, threads, comments])).rows.map(row => row.id);
    await db.query("SELECT id FROM reader_comment_threads WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, held]);
    if (comments.length) await db.query("SELECT id FROM reader_comments WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, comments]);
  }
  const readableThreads = threads.length ? (await db.query<{ id: string; generation: string }>(
    "SELECT id, access_revision::text AS generation FROM reader_comment_threads WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status <> 'archived'",
    [spaceId, threads])).rows : [];
  const readableComments = comments.length ? (await db.query<{ id: string; generation: string }>(
    `SELECT comment.id, comment.access_revision::text AS generation FROM reader_comments comment
       JOIN reader_comment_threads thread ON thread.id=comment.thread_id AND thread.space_id=comment.space_id
      WHERE comment.space_id=$1 AND comment.id=ANY($2::varchar[]) AND comment.status='active' AND thread.status <> 'archived'`,
    [spaceId, comments])).rows : [];
  return {
    threads: new Map(readableThreads.map(row => [row.id, row.generation])),
    comments: new Map(readableComments.map(row => [row.id, row.generation])),
  };
}
