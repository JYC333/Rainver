import type {CalendarRange, PhdCalendarTask} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import {operationTransaction} from '../../db/operationTransaction.js';
import {contentDecisionFromDb} from '../access/contentAccessQuery.js';
import {ContentAccessAuditService} from '../contentAccess/audit.js';
import {assertProjectReadableLocked} from '../projects/access.js';
import {HttpError, type Queryable} from '../routeUtils/common.js';
import {sessionActor} from '../systemActions/operations/actor.js';
import {withPluginDb} from './operationDb.js';
import {operationPluginEnabled} from './operationEnablement.js';
import {isPluginProjectBound} from './projectBindings.js';
import {reopenedTaskAt} from './taskReopening.js';
import {activeItem, openTask, phdScheduleItems, scheduledDate, type PhdScheduleItem, type ScheduledTask} from './phdItemSchedule.js';

const plugin = 'phd_application';

/** Agenda entries reference canonical Task dates and the live Project audience. */
export async function readPhdCalendarTasks(db: Queryable, config: ServerConfig,
  identity: {spaceId: string; userId: string}, range: CalendarRange): Promise<PhdCalendarTask[]> {
  const {spaceId, userId} = identity;
  if (!await operationPluginEnabled(db, plugin, spaceId, userId, config)) return [];
  const {rows: projects} = await db.query<{project_id: string}>(`
    SELECT b.project_id FROM official_plugin_project_bindings b JOIN projects p
      ON p.id=b.project_id AND p.space_id=b.space_id
    WHERE b.plugin_id=$1 AND b.space_id=$2 AND b.status='bound' AND p.deleted_at IS NULL AND p.status='active'
    ORDER BY b.project_id`, [plugin, spaceId]);
  const out: PhdCalendarTask[] = [];
  const readTasks: string[] = [];
  const day = new Intl.DateTimeFormat('en-CA', {timeZone: range.time_zone, year: 'numeric', month: '2-digit', day: '2-digit'});
  for (const {project_id: projectId} of projects) {
    try {
      await assertProjectReadableLocked(db, spaceId, projectId, userId);
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 404) continue;
      throw error;
    }
    if (!await isPluginProjectBound(db, plugin, spaceId, projectId, true)) continue;
    const port = operationTransaction(db);
    let items: PhdScheduleItem[];
    try {
      items = await withPluginDb(port.db, plugin, sessionActor(identity), pdb => phdScheduleItems(pdb, projectId));
    } finally { port.close(); }
    const visible = items.filter(item => item.visible);
    const {rows: tasks} = await db.query<ScheduledTask & {id: string; title: string}>(`
      SELECT id,title,status,due_at,due_date_only,${reopenedTaskAt} FROM tasks
      WHERE space_id=$1 AND project_id=$2 AND deleted_at IS NULL AND id=ANY($3::text[])`,
    [spaceId, projectId, visible.flatMap(item => item.task_id ? [item.task_id] : [])]);
    const taskById = new Map(tasks.map(task => [task.id, task]));
    for (const item of visible) {
      const linked = item.task_id ? taskById.get(item.task_id) : undefined;
      const task = linked && await contentDecisionFromDb(db, identity, 'task', linked.id, {includeOversight: false}) === 'full' ? linked : undefined;
      if (!activeItem(item, task)) continue;
      const date = scheduledDate(item, task);
      if (!date) continue;
      const taskTarget = task && openTask(task) ? task : undefined;
      const inRange = (when: typeof date) => {
        const localDay = when.day ?? day.format(when.at);
        return localDay >= range.start_date && localDay < range.end_date;
      };
      if ((task || item.task_id || item.effective_state === 'review' || date.official) && inRange(date)) {
        out.push({id: taskTarget?.id ?? item.id, project_id: projectId, title: taskTarget?.title ?? item.title,
          due_at: date.at.toISOString(), due_date_only: !!date.day, ...(!taskTarget && {application_id: item.application_id})});
      }
      const recorded = item.effective_state === 'review' && taskTarget ? scheduledDate(item) : null;
      if (recorded && recorded.at.getTime() !== date.at.getTime() && inRange(recorded)) {
        out.push({id: item.id, project_id: projectId, title: item.title, due_at: recorded.at.toISOString(),
          due_date_only: !!recorded.day, application_id: item.application_id});
      }
      if (task) readTasks.push(task.id);
    }
  }
  out.sort((a,b) => a.project_id.localeCompare(b.project_id) || a.due_at.localeCompare(b.due_at) || a.id.localeCompare(b.id));
  await new ContentAccessAuditService(db).recordReads({spaceId, viewerUserId: userId, resourceType: 'task',
    resourceIds: readTasks, accessType: 'calendar', reason: 'application_task_dates'});
  return out;
}
