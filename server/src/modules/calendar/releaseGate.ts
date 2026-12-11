import type { Queryable } from "../routeUtils/common.js";

/**
 * Whether the person named by `userExpr` reads the calendar event `alias` (a `calendar_events` row) as the calendar's
 * own reads do (`CalendarService.access` and `get`): an active user with an active, known role in the event's Space,
 * that Space a Household (any such role) or a Personal Space they own. Events carry no per-event grant: the Space's
 * calendar is read whole. The content-egress notice of a calendar event is judged by this predicate
 * (`egressNotificationPointers`), as is a retained context holding one (`readableCalendarEventIds`).
 */
export function calendarEventReadableSql(alias: string, userExpr: string): string {
  return `EXISTS (SELECT 1 FROM spaces calendar_space
                    JOIN space_memberships calendar_member ON calendar_member.space_id=calendar_space.id
                     AND calendar_member.user_id=${userExpr} AND calendar_member.status='active'
                    JOIN users calendar_user ON calendar_user.id=calendar_member.user_id AND calendar_user.status='active'
                   WHERE calendar_space.id=${alias}.space_id
                     AND calendar_member.role IN ('owner', 'admin', 'reviewer', 'member', 'guest')
                     AND (calendar_space.type='household' OR (calendar_space.type='personal' AND calendar_member.role='owner')))`;
}

/**
 * Which delivered calendar events (`calendar_event` roots: `calendar.events.list` / `get`) the reader still reads
 * through that gate: the release's final judgement and a retained context's continuation share this
 * (`deliveredRootsUnreadable`), so an event deleted, or a calendar the reader no longer reads, since it was read is
 * neither given nor kept. With `lock`, the readable events are held `FOR SHARE` in id order: a deletion committing
 * after a REPEATABLE READ caller's snapshot fails the caller with 40001, one committing later waits for it.
 */
export async function readableCalendarEventIds(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean,
): Promise<Set<string>> {
  const events = [...new Set(ids)].sort();
  if (!events.length) return new Set();
  return new Set((await db.query<{ id: string }>(
    `SELECT e.id FROM calendar_events e WHERE e.space_id=$1 AND e.id=ANY($2::varchar[]) AND ${calendarEventReadableSql("e", "$3")}
      ORDER BY e.id${lock ? " FOR SHARE OF e" : ""}`, [spaceId, events, userId],
  )).rows.map(row => row.id));
}
