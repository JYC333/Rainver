import {createHash} from 'node:crypto';
import type {OperationActor, PluginDb, PluginOperationContext} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import {emitProjectNotification} from '../notifications/projectDelivery.js';
import {assertProjectReadableLocked} from '../projects/access.js';
import {HttpError, type Queryable} from '../routeUtils/common.js';
import {lockActivePerson} from '../access/activePerson.js';
import {operationPluginEnabled} from './operationEnablement.js';
import {recordDomainWorkEvent} from '../projectWork/domainWorkEvents.js';
import {pluginHostWrite} from './operationDb.js';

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

export function phdSearchNotices(pdb: PluginDb, config: ServerConfig, actor: OperationActor, projectId: string, scheduled: boolean):
  NonNullable<PluginOperationContext['phdSearchNotices']> {
  const spaceId = actor.space_id;
  return {
    changed: change => pluginHostWrite(pdb, async db => {
      const userId = change.recipient;
      if (!await phdRecipientAdmitted(db, config, spaceId, projectId, userId)) return;
      const message = change.closed
        ? `${change.title} is closed or withdrawn according to the official source. ${change.source}`
        : `${change.title}: ${change.old_at} → ${change.new_at}. Official source: ${change.source}`;
      const dedupeKey = phdNoticeKey([userId, change.application_id, change.checked_at, change.closed]);
      await emitProjectNotification(db, {projectId, eventKey: dedupeKey, alert: {
        kind: 'phd_opportunity_update', spaceId, projectId, userId,
        title: change.closed ? 'PhD opportunity closed or withdrawn' : 'Official PhD deadline changed',
        message, dedupeKey,
        payload: {application_id: change.application_id},
        resurface: 'changed',
      }});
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
