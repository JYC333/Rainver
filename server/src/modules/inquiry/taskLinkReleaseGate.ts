import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentAccessLevelSql, contentReadSql, projectReadAccessSql } from "../access/contentAccessSql.js";
import type { Queryable } from "../routeUtils/common.js";

/** A Task–Inquiry Thread link (`task_entity_links`, `entity_type='inquiry_thread'`) by its two ends. */
export interface TaskInquiryLink { task: string; thread: string }

/** The shared reads whose rows are Task–Inquiry Thread links (`PersonReadEntry.taskInquiryLink`). */
export const TASK_INQUIRY_LINK_READS: ReadonlySet<string> = new Set(["tasks.inquiry_threads", "inquiry.threads.tasks", "inquiry.threads.tasks.result"]);

/**
 * The shared reads whose row carries such links beside its own Task (`PersonReadEntry.taskInquiryLinks`): a Task's work
 * view, which names the Threads its Task is linked to and recent events, and its history, whose events name the Thread
 * each link event records (`task.entity_linked`) or refers to. Each such event tells its link, so it is given only as
 * that whole link is; a member notice of one splits each link into its own group (`storedNoticeGroups`).
 */
export const TASK_INQUIRY_LINK_BESIDE_READS: ReadonlySet<string> = new Set(["tasks.work", "tasks.work_history"]);

/**
 * Every shared read whose rows are or carry such links: the link reads and those carrying links beside their Task
 * (`TASK_INQUIRY_LINK_BESIDE_READS`). Their receipts pin each link (`task_inquiry_link_projection`), and a member notice
 * of one is judged link by link.
 */
export const TASK_INQUIRY_LINK_CARRYING_READS: ReadonlySet<string> = new Set([...TASK_INQUIRY_LINK_READS, ...TASK_INQUIRY_LINK_BESIDE_READS]);

export const taskInquiryLinkKey = (link: TaskInquiryLink) => `task_inquiry_link\u0000${link.task}\u0000${link.thread}`;

/**
 * The Task–Inquiry Thread links one Space member reads whole now, as the browser's link reads serve them
 * (`InquiryTaskAssociationService`), by `taskInquiryLinkKey`: the member active in the Space, the link still recorded,
 * its Project readable, the Thread live (not deleted) and its content read at full, and the Task live and read in full
 * in that Project, each through the member's own reads — oversight lends no link. A member who holds the Task or the
 * Thread only at summary reads no link.
 *
 * One judgement for a link announced to members (`visibleEgressGroups`, when a notice is written and read back) and a
 * link given to the personal Assistant's model (`personalSourceRelease`, when it is released and whenever its context
 * is continued). With `lock`, the link rows are held `FOR SHARE` in id order first and judged in a later statement, so a
 * link removed before the lock is seen even in a READ COMMITTED caller and one removed later waits for the caller.
 */
export async function readableTaskInquiryLinks(
  db: Queryable, spaceId: string, userId: string, links: readonly TaskInquiryLink[], options: { lock?: boolean } = {},
): Promise<Set<string>> {
  if (!links.length) return new Set();
  const wanted = JSON.stringify([...new Map(links.map(link => [taskInquiryLinkKey(link), { task: link.task, thread: link.thread }])).values()]);
  if (options.lock) {
    await db.query(
      `SELECT link.id FROM task_entity_links link
         JOIN jsonb_to_recordset($2::jsonb) AS wanted(task text, thread text)
           ON link.task_id=wanted.task AND link.entity_id=wanted.thread
        WHERE link.space_id=$1 AND link.entity_type='inquiry_thread' ORDER BY link.id FOR SHARE OF link`, [spaceId, wanted]);
  }
  const { rows } = await db.query<{ task: string; thread: string }>(
    `SELECT DISTINCT link.task_id AS task, link.entity_id AS thread
       FROM jsonb_to_recordset($3::jsonb) AS wanted(task text, thread text)
       JOIN task_entity_links link ON link.space_id=$1 AND link.task_id=wanted.task
        AND link.entity_type='inquiry_thread' AND link.entity_id=wanted.thread
       JOIN tasks task ON task.id=link.task_id AND task.space_id=link.space_id AND task.deleted_at IS NULL
       JOIN inquiry_threads thread ON thread.object_id=link.entity_id AND thread.space_id=link.space_id
        AND thread.project_id=task.project_id
       JOIN space_objects thread_root ON thread_root.id=thread.object_id AND thread_root.space_id=thread.space_id
        AND thread_root.deleted_at IS NULL
      WHERE EXISTS (SELECT 1 FROM space_memberships m WHERE m.space_id=$1 AND m.user_id=$2 AND m.status='active')
        AND ${projectReadAccessSql("task.space_id", "task.project_id", "$2")}
        AND ${contentReadSql("task", "task", "$2", { includeOversight: false })}
        AND ${contentAccessLevelSql({ definition: contentResourceDefinition("task")!, alias: "task", userExpr: "$2", includeOversight: false })}='full'
        AND ${contentReadSql("space_object", "thread_root", "$2", { includeOversight: false })}
        AND ${contentAccessLevelSql({ definition: contentResourceDefinition("space_object")!, alias: "thread_root", userExpr: "$2", includeOversight: false })}='full'`,
    [spaceId, userId, wanted],
  );
  return new Set(rows.map(taskInquiryLinkKey));
}
