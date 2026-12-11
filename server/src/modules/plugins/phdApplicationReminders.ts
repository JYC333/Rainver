import type {ServerConfig} from '../../config.js';
import {operationTransaction} from '../../db/operationTransaction.js';
import {getDbPool} from '../../db/pool.js';
import {withTransaction} from '../../db/tx.js';
import {contentDecisionFromDb} from '../access/contentAccessQuery.js';
import {instanceUpdatePending} from '../deployment/drainAdmission.js';
import {emitProjectNotification} from '../notifications/projectDelivery.js';
import type {Queryable} from '../routeUtils/common.js';
import {sessionActor} from '../systemActions/operations/actor.js';
import {withPluginDb} from './operationDb.js';
import {lockOperationPluginScope} from './operationEnablement.js';
import {operationPackageFacts} from './operationRegistry.js';
import {phdNoticeKey, phdRecipientAdmitted} from './phdSearchNotices.js';
import {isPluginProjectBound} from './projectBindings.js';

const plugin = 'phd_application';
const dayMs = 86_400_000;
const currentOwnedApplications = `space_id=current_setting('rainver.space_id') AND project_id=$1
  AND user_id=current_setting('rainver.user_id') AND archived_at IS NULL
  AND status NOT IN ('accepted','declined','withdrawn','rejected')`;
type Recipient = {space_id: string; project_id: string; user_id: string};
type Reminder = {id: string; application_id: string; title: string; due_at: Date; due_on: string | null; kind: string; source: string | null};

export async function scanPhdApplicationReminders(config: ServerConfig, now = new Date()): Promise<void> {
  if (!config.databaseUrl || !operationPackageFacts(config, plugin) || await instanceUpdatePending(config)) return;
  const db = getDbPool(config.databaseUrl);
  const {rows: recipients} = await db.query<Recipient>(`
    SELECT b.space_id,b.project_id,m.user_id
      FROM official_plugin_project_bindings b
      JOIN projects p ON p.space_id=b.space_id AND p.id=b.project_id AND p.status='active' AND p.deleted_at IS NULL
      JOIN space_memberships m ON m.space_id=b.space_id AND m.status='active'
      JOIN spaces s ON s.id=b.space_id
      JOIN official_plugin_enablements e ON e.plugin_id=b.plugin_id AND e.space_id=b.space_id AND e.enabled
     WHERE b.plugin_id=$1 AND b.status='bound'
       AND (s.type='personal' OR p.owner_user_id=m.user_id OR EXISTS (
         SELECT 1 FROM project_members pm WHERE pm.space_id=b.space_id AND pm.project_id=b.project_id
           AND pm.user_id=m.user_id AND pm.status='active'))
     ORDER BY b.space_id,b.project_id,m.user_id`, [plugin]);
  const errors: unknown[] = [];
  for (const recipient of recipients) {
    try {
      await withTransaction(db, tx => remind(tx, config, recipient, now));
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'PhD application reminder delivery failed');
}

async function remind(db: Queryable, config: ServerConfig, recipient: Recipient, now: Date) {
  const {space_id: spaceId, project_id: projectId, user_id: userId} = recipient;
  const scope = {spaceId, projectId, userId};
  const project = await db.query("SELECT id FROM projects WHERE id=$1 AND space_id=$2 AND status='active' AND deleted_at IS NULL FOR UPDATE", [projectId, spaceId]);
  if (!project.rows.length) return;
  await lockOperationPluginScope(db, plugin, spaceId, userId, config);
  if (!await isPluginProjectBound(db, plugin, spaceId, projectId, true) || !await phdRecipientAdmitted(db, config, spaceId, projectId, userId)) return;
  const port = operationTransaction(db);
  let reminders: Reminder[];
  let linkedTasks: string[];
  try {
    ({reminders, linkedTasks} = await withPluginDb(port.db, plugin, sessionActor(scope), async pdb => {
      const reminders = (await pdb.query<Reminder>(`
      WITH owned AS (
        SELECT * FROM applications WHERE ${currentOwnedApplications}
      ), dates AS (
        SELECT d.id,a.id AS application_id,a.program AS title,d.kind,
               d.due_on::timestamp AT TIME ZONE 'UTC' AS due_at,NULL::text AS source,d.due_on::text AS due_on
          FROM application_deadlines d JOIN owned a
            ON a.space_id=d.space_id AND a.project_id=d.project_id AND a.user_id=d.user_id AND a.id=d.application_id
        UNION ALL
        SELECT o.id,a.id,a.program,'official',
               (o.evidence #>> '{verification,deadline,at}')::timestamptz,
               o.evidence #>> '{verification,deadline,evidence,url}',NULL::text
          FROM owned a JOIN opportunities o ON o.space_id=a.space_id AND o.project_id=a.project_id AND o.id=a.opportunity_id
         WHERE o.project_shared AND o.evidence->>'fit'<>'ineligible'
           AND o.evidence #>> '{verification,status,state}'='open'
           AND o.evidence #>> '{verification,deadline,kind}'='fixed'
           AND jsonb_array_length(o.evidence #> '{verification,conflicts}')=0
      )
      SELECT * FROM dates WHERE due_at >= $2::timestamptz AND due_at <= $3::timestamptz ORDER BY due_at,id`,
      [projectId, now.toISOString(), new Date(now.getTime() + dayMs).toISOString()])).rows;
      const {rows} = await pdb.query<{task_id: string}>(`
        WITH owned AS (
          SELECT id,outreach_task_id FROM applications WHERE ${currentOwnedApplications}
        )
        SELECT outreach_task_id AS task_id FROM owned WHERE outreach_task_id IS NOT NULL
        UNION
        SELECT d.task_id FROM application_deadlines d JOIN owned a ON a.id=d.application_id
         WHERE d.space_id=current_setting('rainver.space_id') AND d.project_id=$1
           AND d.user_id=current_setting('rainver.user_id') AND d.task_id IS NOT NULL`, [projectId]);
      return {reminders, linkedTasks: rows.map(row => row.task_id)};
    }));
  } finally {
    port.close();
  }
  for (const reminder of reminders) {
    await deliver(db, scope, [reminder.id, reminder.due_at.toISOString(), 'application'],
      reminder.kind === 'interview' ? 'PhD interview coming up'
        : reminder.kind === 'meeting' ? 'PhD meeting coming up' : 'PhD application deadline coming up',
      `${reminder.title} · ${reminder.due_on ?? reminder.due_at.toISOString()}${reminder.source ? ' · ' + reminder.source : ''}`,
      {kind: 'application', id: reminder.application_id});
  }
  const tasks = await db.query<{id: string; title: string; due_at: Date; due_date_only: boolean}>(`
    SELECT id,title,due_at,due_date_only FROM tasks WHERE space_id=$1 AND project_id=$2 AND (assigned_user_id=$3 OR (assigned_user_id IS NULL AND id=ANY($6::text[])))
      AND deleted_at IS NULL AND status NOT IN ('done','cancelled')
      AND due_at > $4::timestamptz AND due_at <= $5::timestamptz
      ORDER BY due_at,id FOR SHARE`,
    [spaceId, projectId, userId, new Date(now.getTime() - dayMs).toISOString(), now.toISOString(), linkedTasks]);
  for (const task of tasks.rows) {
    if (await contentDecisionFromDb(db, scope, 'task', task.id, {includeOversight: false}) !== 'full') continue;
    const dueAt = task.due_at.toISOString();
    await deliver(db, scope, [task.id, dueAt, 'task'], 'Project task due',
      `${task.title} · ${task.due_date_only ? dueAt.slice(0, 10) : dueAt}`, {kind: 'task', id: task.id});
  }
}

async function deliver(db: Queryable, scope: {spaceId: string; projectId: string; userId: string}, key: unknown[], title: string, message: string, target: {kind: 'application' | 'task'; id: string}) {
  const dedupeKey = phdNoticeKey([scope.userId, ...key]);
  const existing = await db.query('SELECT id FROM activity_records WHERE space_id=$1 AND aggregate_key=$2',
    [scope.spaceId, 'operational_alert:' + dedupeKey]);
  if (existing.rows.length) return;
  await emitProjectNotification(db, {projectId: scope.projectId, eventKey: dedupeKey, alert: {...scope, kind: 'phd_application_reminder', dedupeKey, title, message, sourceTaskId: target.kind === 'task' ? target.id : undefined,
    payload: target.kind === 'application' ? {application_id: target.id} : undefined}});
}
