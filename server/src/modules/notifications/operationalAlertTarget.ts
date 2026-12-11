import type {ServerConfig} from '../../config.js';
import {operationTransaction} from '../../db/operationTransaction.js';
import {getDbPool} from '../../db/pool.js';
import {withTransaction} from '../../db/tx.js';
import {contentDecisionFromDb} from '../access/contentAccessQuery.js';
import {withPluginDb} from '../plugins/operationDb.js';
import {pluginRoleNames} from '../plugins/roleReconcile.js';
import {sessionActor} from '../systemActions/operations/actor.js';
import {operationPluginEnabled} from '../plugins/operationEnablement.js';
import {isPluginProjectBound} from '../plugins/projectBindings.js';
import {canReadProject} from '../projects/access.js';
import type {Queryable, SpaceUserIdentity} from '../routeUtils/common.js';

const plugin = 'phd_application';
const {schema} = pluginRoleNames(plugin);
const objectId = (value: unknown): string | null =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : null;

export function isPhdOperationalAlert(payload: unknown): payload is Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return false;
  const data = payload as Record<string, unknown>;
  return data.pointer_type === 'operational_alert'
    && (data.alert_kind === 'phd_opportunity_update' || data.alert_kind === 'phd_application_reminder');
}

/** SQL predicate for the private informational notices emitted for a saved search batch. */
export const phdMatchNotificationSql = (alias: string) => `COALESCE((
  ${alias}.activity_type = 'operational_alert' AND ${alias}.source_trust = 'internal_system'
  AND ${alias}.payload_json->>'alert_kind' = 'phd_opportunity_update'
  AND ${alias}.payload_json->>'batch_id' IS NOT NULL
), false)`;

export interface OperationalAlertTargetRow {
  project_id: string | null;
  owner_user_id: string | null;
  source_trust: string | null;
  source_task_id: string | null;
  payload_json: unknown;
}

function alertPointer(identity: SpaceUserIdentity, row: OperationalAlertTargetRow) {
  const project = row.project_id;
  const payload = row.payload_json;
  if (!project || row.source_trust !== 'internal_system' || row.owner_user_id !== identity.userId
    || !isPhdOperationalAlert(payload)) return null;

  const prefix = `/projects/${encodeURIComponent(project)}`;
  const task = objectId(row.source_task_id);
  const application = objectId(payload.application_id);
  const batch = objectId(payload.batch_id);
  const schedule = payload.search_schedule === true && payload.alert_kind === 'phd_opportunity_update';
  if (Number(!!task) + Number(!!application) + Number(!!batch) + Number(schedule) !== 1) return null;
  return {project, prefix, task, application, batch, schedule};
}

/** Resolve one Inbox page or Pulse snapshot with at most one plugin transaction. */
export async function operationalAlertTargets<T extends OperationalAlertTargetRow>(
  db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, rows: readonly T[],
): Promise<Map<T, string>> {
  const paths = new Map<T, string>();
  const projects = new Map<string, Array<{row: T; pointer: NonNullable<ReturnType<typeof alertPointer>>}>>();
  for (const row of rows) {
    const pointer = alertPointer(identity, row);
    if (!pointer) continue;
    const items = projects.get(pointer.project) ?? [];
    items.push({row, pointer});
    projects.set(pointer.project, items);
  }

  const pluginTargets = new Map<string, NonNullable<ReturnType<typeof projects.get>>>();
  for (const [project, items] of projects) {
    if (!await canReadProject(db, identity.spaceId, project, identity.userId)) continue;
    const tasks = new Map<string, boolean>();
    const pluginItems = [];
    for (const {row, pointer} of items) {
      const {task, prefix} = pointer;
      if (!task) {
        pluginItems.push({row, pointer});
        continue;
      }
      if (!tasks.has(task)) {
        const exists = await db.query('SELECT id FROM tasks WHERE space_id=$1 AND project_id=$2 AND id=$3 AND deleted_at IS NULL',
          [identity.spaceId, project, task]);
        tasks.set(task, !!exists.rows.length
          && await contentDecisionFromDb(db, identity, 'task', task, {includeOversight: false}) === 'full');
      }
      if (tasks.get(task)) paths.set(row, `${prefix}/tasks/${task}`);
    }
    if (pluginItems.length && config.databaseUrl
      && await isPluginProjectBound(db, plugin, identity.spaceId, project)) pluginTargets.set(project, pluginItems);
  }

  if (!config.databaseUrl || !pluginTargets.size
    || !await operationPluginEnabled(db, plugin, identity.spaceId, identity.userId, config)) return paths;
  await withTransaction(getDbPool(config.databaseUrl), async tx => {
    const port = operationTransaction(tx);
    try {
      await withPluginDb(port.db, plugin, sessionActor(identity), async pdb => {
        for (const [project, items] of pluginTargets) {
          const applications = items.flatMap(({pointer}) => pointer.application ? [pointer.application] : []);
          const batches = items.flatMap(({pointer}) => pointer.batch ? [pointer.batch] : []);
          const {rows: found} = await pdb.query<{id: string; kind: 'application' | 'batch'}>(`
            SELECT id, 'application' AS kind FROM ${schema}.applications
            WHERE space_id=current_setting('rainver.space_id') AND project_id=$1 AND id=ANY($2::text[])
              AND (project_shared OR user_id=current_setting('rainver.user_id'))
            UNION ALL
            SELECT id, 'batch' AS kind FROM ${schema}.opportunity_searches
            WHERE space_id=current_setting('rainver.space_id') AND project_id=$1 AND id=ANY($3::text[])`,
          [project, applications, batches]);
          const visible = new Set(found.map(({id, kind}) => `${kind}:${id}`));
          for (const {row, pointer: {prefix, application, batch, schedule}} of items) {
            if (schedule) paths.set(row, `${prefix}/plugins/${plugin}/opportunities`);
            if (application && visible.has(`application:${application}`))
              paths.set(row, `${prefix}/plugins/${plugin}/board?record=${application}`);
            if (batch && visible.has(`batch:${batch}`))
              paths.set(row, `${prefix}/plugins/${plugin}/opportunities?batch=${batch}`);
          }
        }
      });
    } finally {
      port.close();
    }
  });
  return paths;
}
