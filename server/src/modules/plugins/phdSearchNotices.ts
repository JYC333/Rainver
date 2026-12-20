import {createHash} from 'node:crypto';
import type {OperationActor, PluginDb, PluginOperationContext} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import {emitProjectNotification} from '../notifications/projectDelivery.js';
import {assertProjectReadableLocked} from '../projects/access.js';
import {HttpError, type Queryable} from '../routeUtils/common.js';
import {lockActivePerson} from '../access/activePerson.js';
import {operationPluginEnabled} from './operationEnablement.js';
import {recordDomainWorkEvent} from '../projectWork/domainWorkEvents.js';
import {sessionActor} from '../systemActions/operations/actor.js';
import {reminderPreference,type PendingOfficial} from './phdItemSchedule.js';
import {pluginHostWrite,withPluginDb} from './operationDb.js';

export const phdNoticeKey = (parts: unknown[]) => 'phd:' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const plugin = 'phd_application';

export async function phdRecipientAdmitted(db: Queryable, config: ServerConfig, spaceId: string, projectId: string, userId: string) {
  // The Project is already locked by the caller. Hold the recipient's active
  // membership and read authority through the same transaction as delivery.
  try {
    await lockActivePerson(db, spaceId, userId);
    await assertProjectReadableLocked(db, spaceId, projectId, userId);
  } catch (error) {
    if (error instanceof HttpError && [403, 404].includes(error.statusCode)) return false;
    throw error;
  }
  return operationPluginEnabled(db, plugin, spaceId, userId, config);
}

type Recipient = {space_id:string; project_id:string; user_id:string};
export async function applicationRecipients(db:Queryable,projectId:string|null) {
  const {rows: recipients} = await db.query<Recipient>(`
    SELECT b.space_id,b.project_id,m.user_id
      FROM official_plugin_project_bindings b
      JOIN projects p ON p.space_id=b.space_id AND p.id=b.project_id AND p.status='active' AND p.deleted_at IS NULL
      JOIN space_memberships m ON m.space_id=b.space_id AND m.status='active'
      JOIN spaces s ON s.id=b.space_id
      JOIN official_plugin_enablements e ON e.plugin_id=b.plugin_id AND e.space_id=b.space_id AND e.enabled
     WHERE b.plugin_id=$1 AND b.status='bound' AND ($2::text IS NULL OR b.project_id=$2)
       AND (s.type='personal' OR p.owner_user_id=m.user_id OR EXISTS (
         SELECT 1 FROM project_members pm WHERE pm.space_id=b.space_id AND pm.project_id=b.project_id
           AND pm.user_id=m.user_id AND pm.status='active'))
     ORDER BY b.space_id,b.project_id,m.user_id`, [plugin,projectId]);
  return recipients;
}

export async function sharedApplicationNotice(db:Queryable, config:ServerConfig, spaceId:string, projectId:string,
  applicationId:string, key:unknown[], title:string, message:string, kind:'phd_opportunity_update'|'phd_application_reminder', official?:{closed:boolean;at:string|null}) {
  for (const {user_id:userId,space_id} of await applicationRecipients(db,projectId)) {
    if (space_id!==spaceId || !await phdRecipientAdmitted(db,config,spaceId,projectId,userId)) continue;
    const muted = await withPluginDb(db,plugin,sessionActor({spaceId,userId}),async pdb=>{
      const preference = await reminderPreference(pdb,projectId);
      if (!preference) return false;
      const item = official ? (await pdb.query<{id:string}>(`SELECT id FROM application_items
        WHERE space_id=current_setting('rainver.space_id') AND project_id=$1 AND application_id=$2
        AND identity_key='submission' AND duplicate_of IS NULL`,[projectId,applicationId])).rows[0]?.id ?? null : String(key[0]);
      const paused = !preference.enabled || !!preference.snooze_until && preference.snooze_until>new Date()
        || !!item && Date.parse(preference.item_snoozes[item] ?? '')>Date.now();
      if (official && (paused || preference.pending_official[applicationId])) {
        const pending:PendingOfficial = {key,title,message,item,...official};
        await pdb.query(`UPDATE reminder_preferences SET pending_official=(pending_official-$2::text)||$3::jsonb
          WHERE space_id=current_setting('rainver.space_id') AND user_id=current_setting('rainver.user_id') AND project_id=$1`,
          [projectId,applicationId,JSON.stringify(paused ? {[applicationId]:pending} : {})]);
      }
      return paused;
    });
    if (muted) continue;
    const dedupeKey = phdNoticeKey([userId,...key]);
    await emitProjectNotification(db,{projectId,eventKey:dedupeKey,alert:{kind,spaceId,projectId,userId,title,message,
      dedupeKey,payload:{application_id:applicationId},resurface:'changed'}});
  }
}

export function phdSearchNotices(pdb: PluginDb, config: ServerConfig, actor: OperationActor, projectId: string, scheduled: boolean):
  NonNullable<PluginOperationContext['phdSearchNotices']> {
  const spaceId = actor.space_id;
  return {
    changed: change => pluginHostWrite(pdb, async db => {
      const message = change.closed
        ? `${change.title} is closed or withdrawn according to the official source. ${change.source}`
        : `${change.title}: ${change.old_at} → ${change.new_at}. Official source: ${change.source}`;
      await sharedApplicationNotice(db,config,spaceId,projectId,change.application_id,
        [change.application_id,change.checked_at,change.closed],
        change.closed ? 'PhD opportunity closed or withdrawn' : 'Official PhD deadline changed',message,'phd_opportunity_update',{closed:change.closed,at:change.new_at});
    }),
    newMatches: async (batchId, titles) => {
      const userId = actor.on_behalf_of_user_id;
      if (!scheduled || !userId) return;
      await pluginHostWrite(pdb, async db => {
        if (!await phdRecipientAdmitted(db, config, spaceId, projectId, userId)) return;
        const dedupeKey = phdNoticeKey([userId, batchId]);
        await emitProjectNotification(db, {projectId, eventKey: dedupeKey, alert: {
          kind: 'phd_opportunity_update', spaceId, projectId, userId,
          title: `New PhD opportunities (${titles.length})`, message: titles.join('\n'),
          dedupeKey,
          payload: {batch_id: batchId},
          resurface: 'changed',
        }});
        const {rows: [notice]} = await db.query<{id: string; occurred_at: Date}>(
          'SELECT id,occurred_at FROM activity_records WHERE space_id=$1 AND project_id=$2 AND owner_user_id=$3 AND aggregate_key=$4',
          [spaceId, projectId, userId, `operational_alert:${dedupeKey}`],
        );
        if (!notice) throw new Error('PhD match notification was not recorded');
        await recordDomainWorkEvent(db, {
          spaceId, projectId, userId, subjectType: 'activity', subjectId: notice.id,
          eventKind: 'opportunity.matched', occurredAt: notice.occurred_at.toISOString(),
          idempotencySuffix: batchId, data: {},
          ...(actor.agent_id ? {provenance: {agentId: actor.agent_id}} : {}),
        });
      });
    },
  };
}
