import { projectReadAccessSql } from '../access/contentAccessSql.js';
import { taskReadableSql } from '../tasks/releaseGate.js';
import { randomUUID } from 'node:crypto';
import { BrowserManagementSchema, type BrowserConnectorState } from '@rainver/protocol';
import type { FastifyInstance } from 'fastify';
import type { ServerConfig } from '../../config.js';
import {
  dbPool,
  HttpError,
  jsonBody,
  parseBody,
  resolvePerson,
  sendRouteError,
  withQueryableTransaction,
} from '../routeUtils/common.js';
import { sharedHostConnectionRegistry as hosts } from '../hosts/connectionRegistry.js';

const path = '/api/v1/me/connectors/browser';
const owned = "owner_user_id=$1 AND kind='remote' AND status IN ('online','offline')";
export function registerBrowserConnectorRoutes(app: FastifyInstance, config: ServerConfig) {
  app.get(path, async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    const db = dbPool(config);
    const args = [person.userId];
    const devices = await db.query(`SELECT id,name FROM hosts WHERE ${owned} ORDER BY name`, args);
    return {
      hosts: devices.rows.map((h) => ({ id: h.id, name: h.name, online: hosts.isOnline(h.id) })),
      agents: (await db.query('SELECT id,name,space_id FROM agents WHERE owner_user_id=$1 ORDER BY name', args)).rows,
      projects: (
        await db.query(
          `SELECT p.id,p.name,p.space_id FROM projects p
          JOIN space_memberships m ON m.space_id=p.space_id AND m.user_id=$1 AND m.status='active'
          WHERE p.status='active' AND ${projectReadAccessSql('p.space_id', 'p.id', '$1')} ORDER BY p.name,p.id`,
          args,
        )
      ).rows,
      automations: (
        await db.query(
          `SELECT id,name,agent_id FROM automations WHERE owner_user_id=$1
        AND trigger_type='schedule' AND status='active' AND coalesce(config_json->>'target_type','agent_run')='agent_run'`,
          args,
        )
      ).rows,
      tasks: (
        await db.query(
          `SELECT t.id,t.title,(t.visibility='private' AND t.project_id IS NULL) AS private_tab FROM tasks t WHERE t.owner_user_id=$1
        AND t.status NOT IN ('done','cancelled') AND ${taskReadableSql('t', '$1')}
        ORDER BY t.updated_at DESC LIMIT 100`,
          args,
        )
      ).rows,
      runs: (
        await db.query(
          `SELECT r.id,r.agent_id,r.created_at,(
          r.visibility='private' AND r.project_id IS NULL AND r.trigger_origin='manual'
          AND s.room_id IS NULL AND s.project_id IS NULL AND s.user_id=$1
          AND s.agent_id=r.agent_id AND s.status='active'
          AND r.contract_snapshot_json#>>'{source,kind}' IS DISTINCT FROM 'task'
        ) AS private_tab FROM runs r LEFT JOIN sessions s ON (s.id,s.space_id)=(r.session_id,r.space_id)
        WHERE r.instructed_by_user_id=$1 AND r.owner_user_id=$1
        AND r.status='running' AND r.run_type='agent' ORDER BY r.created_at DESC LIMIT 100`,
          args,
        )
      ).rows,
      grants: (
        await db.query(
          "SELECT id,host_id,agent_id,task_key,paused,settings FROM browser_grants WHERE user_id=$1 AND settings ? 'origin' ORDER BY created_at DESC",
          args,
        )
      ).rows,
    } satisfies BrowserConnectorState;
  });

  app.post(path, async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    const db = dbPool(config);
    const user = person.userId;
    try {
      const input = parseBody(BrowserManagementSchema, jsonBody(request));
      if (input.action === 'detect') {
        if (
          !(await db.query(`SELECT id FROM hosts WHERE ${owned} AND id=$2`, [user, input.host_id])).rowCount
        )
          throw new HttpError(404, 'Host unavailable');
        const result = await hosts.browser({ kind: 'detect', host: input.host_id });
        return result.status === 'detected' ? result : { status: 'unavailable' };
      }
      if ('browser' in input) {
        if (
          !(await db.query(`SELECT id FROM hosts WHERE ${owned} AND id=$2`, [user, input.host_id])).rowCount
        )
          throw new HttpError(404, 'Host unavailable');
        const result = await hosts.browser({
          kind: input.action,
          host: input.host_id,
          browser: input.browser,
        });
        // Never pass arbitrary Host replies through the personal status endpoint.
        switch (result.status) {
          case 'connected':
          case 'connecting':
          case 'busy':
          case 'waiting_for_browser':
          case 'disconnected':
            return result;
          default:
            return { status: 'unavailable' };
        }
      }
      if (input.action === 'grant') {
        if ([input.run_id, input.task_id, input.project_id].filter(Boolean).length > 1) throw new HttpError(422, 'Choose one scope');
        const s = input.settings;
        if (
          input.project_id &&
          (s.sites?.length || s.scheduled || s.delegated || s.automation_id ||
            s.share_counts || s.summary || s.shared_controls?.length)
        )
          throw new HttpError(422, 'A Project grant covers one site in your own turns');
        if (
          input.settings.shared_controls?.length &&
          !(input.settings.summary && input.settings.share_counts)
        )
          throw new HttpError(422, 'Shared controls require summary consent');
        if (input.settings.catch_up_minutes && !input.settings.automation_id)
          throw new HttpError(422, 'Select a schedule');
        if (
          input.settings.automation_id &&
          (!input.settings.scheduled ||
            input.task_id ||
            input.run_id ||
            !(
              await db.query(
                `SELECT FROM automations WHERE owner_user_id=$1 AND agent_id=$2 AND id=$3 AND status='active'
          AND trigger_type='schedule'`,
                [user, input.agent_id, input.settings.automation_id],
              )
            ).rowCount)
        )
          throw new HttpError(422, 'Schedule unavailable');
        if (input.settings.existing_tab && !input.task_id && !input.run_id && !input.project_id)
          throw new HttpError(422, 'Select one private task, Run or Project for the locally approved tab');
        const settings = { ...input.settings, task_scope: !!input.task_id, project_scope: input.project_id ? true : undefined };
        const created = await db.query(
          `INSERT INTO browser_grants(id,user_id,host_id,agent_id,task_key,settings)
          SELECT $2::varchar,$1::varchar,h.id,a.id,coalesce($5::varchar,'*'),$6::jsonb FROM hosts h JOIN agents a ON a.owner_user_id=h.owner_user_id
          WHERE h.owner_user_id=$1 AND h.kind='remote' AND h.status IN ('online','offline') AND h.id=$3 AND a.id=$4
            AND ($5::varchar IS NULL OR ($9 AND EXISTS (SELECT FROM projects p
              JOIN space_memberships m ON m.space_id=p.space_id AND m.user_id=$1 AND m.status='active'
              WHERE p.id=$5 AND p.space_id=a.space_id AND p.status='active' AND ${projectReadAccessSql('p.space_id', 'p.id', '$1')}))
              OR ($7 AND EXISTS (SELECT FROM tasks t WHERE t.id=$5 AND t.owner_user_id=$1
              AND t.status NOT IN ('done','cancelled') AND ${taskReadableSql('t', '$1')}
              AND (NOT $8 OR (t.visibility='private' AND t.project_id IS NULL))))
              OR (NOT $7 AND NOT $9 AND EXISTS (SELECT FROM runs r
                LEFT JOIN sessions s ON (s.id,s.space_id)=(r.session_id,r.space_id)
                WHERE r.id=$5 AND r.agent_id=a.id AND r.instructed_by_user_id=$1 AND r.owner_user_id=$1
                  AND r.status='running' AND (NOT $8 OR (
                    r.visibility='private' AND r.project_id IS NULL AND r.trigger_origin='manual'
                    AND s.room_id IS NULL AND s.project_id IS NULL AND s.user_id=$1
                    AND s.agent_id=r.agent_id AND s.status='active'
                    AND r.contract_snapshot_json#>>'{source,kind}' IS DISTINCT FROM 'task'
                  )))))
          ON CONFLICT (user_id,agent_id,task_key) DO UPDATE SET id=excluded.id,host_id=excluded.host_id,
            settings=excluded.settings,paused=false,control_revision=0,created_at=now() WHERE browser_grants.settings='{}'`,
          [
            user,
            randomUUID(),
            input.host_id,
            input.agent_id,
            input.project_id ?? input.task_id ?? input.run_id,
            JSON.stringify(settings),
            !!input.task_id,
            !!input.settings.existing_tab,
            !!input.project_id,
          ],
        );
        if (!created.rowCount)
          throw new HttpError(409, 'Check ownership and revoke conflicting grants first.');
      } else {
        // Commit the gate before contacting the Host. The same revision orders
        // the Host controls and fences the final compare-and-set on resume.
        const selected = await withQueryableTransaction(db, async (tx) => {
          const row = (await tx.query<{ task_key: string; host_id: string; control_revision: number }>(
            `UPDATE browser_grants SET paused=true,control_revision=control_revision+1
             WHERE user_id=$1 AND id=$2 AND settings ? 'origin'
             RETURNING task_key,host_id,control_revision`,
            [user, input.id],
          )).rows[0];
          if (row && input.action === 'revoke') {
            await tx.query(
              row.task_key === '*'
                ? 'DELETE FROM browser_grants WHERE id=$1'
                : "UPDATE browser_grants SET settings='{}' WHERE id=$1",
              [input.id],
            );
          }
          return row;
        });
        if (!selected) throw new HttpError(404, 'Grant unavailable');
        const result = await hosts.browser({
          kind: input.action === 'revoke' || input.action === 'takeover' ? 'stop' : input.action,
          host: selected.host_id,
          grant: input.id,
          revision: selected.control_revision,
        }, undefined, 4500);
        if (input.action !== 'resume')
          return { status: result.status === 'released' ? 'ok' : 'control_unconfirmed' };
        if (result.status !== 'resumed' && result.status !== 'authorization_resumed')
          return { status: 'resume_refused' };
        const resumed = await db.query(
          `UPDATE browser_grants SET paused=false
           WHERE user_id=$1 AND id=$2 AND control_revision=$3 AND paused AND settings ? 'origin'`,
          [user, input.id, selected.control_revision],
        );
        return { status: resumed.rowCount ? result.status === 'resumed' ? 'ok' : result.status : 'resume_refused' };
      }
      return { status: 'ok' };
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
}
