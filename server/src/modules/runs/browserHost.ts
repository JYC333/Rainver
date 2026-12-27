import { taskReadableSql } from '../tasks/releaseGate.js';
import {
  type BrowserSettings,
  browserAllows,
  BrowserSettingsSchema,
  BrowserInteractionOutputSchema,
  BrowserPageOutputSchema,
  BROWSER_PAGE_ACTION,
  type BrowserInteraction,
  type BrowserPageCommand,
} from '@rainver/protocol';
import type { Queryable } from '../routeUtils/common.js';
import { sharedHostConnectionRegistry as hosts } from '../hosts/connectionRegistry.js';
import type { BrowserPageRun } from './browserPageAuthority.js';

// A Project grant serves only a conversation turn its owner started themselves.
// Delegated, scheduled and Task Runs never select one, so it cannot displace the
// grant they already use.
const projectTurn = `(r.trigger_origin='manual' AND r.session_id IS NOT NULL AND r.delegation_id IS NULL
        AND r.instructed_by_agent_id IS NULL AND r.contract_snapshot_json#>>'{source,kind}' IS DISTINCT FROM 'task')`;

async function resolveGrant(db: Queryable, user: string, id: string, lock: boolean, delegating = false) {
  // Only a server-authored Task source with a matching link can select a Task grant.
  // A later association (e.g. reporting work) cannot change the browser identity.
  const row = (
    await db.query(
      `SELECT g.*,h.status,r.trigger_origin,r.parent_run_id,r.project_id,t.id AS task
    FROM runs r
    LEFT JOIN tasks t ON t.id=r.contract_snapshot_json#>>'{source,id}'
      AND r.contract_snapshot_json#>>'{source,kind}'='task' AND t.space_id=r.space_id
      AND EXISTS (SELECT FROM task_runs tr WHERE tr.run_id=r.id AND tr.task_id=t.id)
    JOIN browser_grants g ON g.agent_id=r.agent_id AND g.user_id=$1
      AND (g.task_key IN (r.id,t.id) OR (NOT $3::boolean AND g.task_key=r.project_id AND ${projectTurn})
        OR (g.task_key='*' AND g.created_at<=r.created_at))
    LEFT JOIN hosts h ON h.id=g.host_id AND h.owner_user_id=g.user_id AND h.kind='remote'
    WHERE r.id=$2 AND r.instructed_by_user_id=$1 AND r.owner_user_id=$1
      AND (r.contract_snapshot_json#>>'{source,kind}' IS DISTINCT FROM 'task' OR t.id IS NOT NULL)
      AND (t.id IS NULL OR (t.status NOT IN ('done','cancelled') AND ${taskReadableSql('t', '$1')}))
    ORDER BY CASE g.task_key WHEN r.id THEN 1 WHEN t.id THEN 2 WHEN r.project_id THEN 3 ELSE 4 END LIMIT 1
    ${lock ? 'FOR SHARE OF g' : ''}`,
      [user, id, delegating],
    )
  ).rows[0];
  if (!row || row.paused || row.status !== 'online' || !hosts.isOnline(String(row.host_id))) return;
  const parsed = BrowserSettingsSchema.safeParse(row.settings);
  if (!parsed.success) return;
  // Hosts validate settings strictly and may predate Project grants.
  const { project_scope, ...settings } = parsed.data;
  const project = row.task_key === row.project_id;
  if (project !== !!project_scope) return;
  if (row.trigger_origin === 'automation' && !settings.scheduled) return;
  if (
    row.trigger_origin === 'automation' &&
    settings.automation_id &&
    !(
      await db.query('SELECT FROM automation_runs WHERE run_id=$1 AND automation_id=$2', [
        id,
        settings.automation_id,
      ])
    ).rowCount
  )
    return;
  return {
    id: String(row.id),
    revision: Number(row.control_revision),
    host: String(row.host_id),
    agent: String(row.agent_id),
    // The Host lends the selected tab to one task. Every turn under a Project grant is
    // that same task, so the next turn can use the tab again.
    task: String(project && settings.existing_tab ? row.id : (row.task ?? id)),
    parent: row.trigger_origin === 'delegation' ? String(row.parent_run_id) : null,
    settings,
    project,
    scope: String(row.task_key),
  };
}

function selectSite(settings: BrowserSettings, index: number) {
  const site = [settings, ...(settings.sites ?? [])][index - 1];
  if (!site) return;
  return { ...settings, browser: site.browser, origin: site.origin, start_path: site.start_path, sites: undefined };
}

export async function browserGrant(db: Queryable, run: BrowserPageRun, lock = false, site = 1) {
  const grant = await resolveGrant(db, run.userId, run.runId, lock);
  if (!grant) return;
  const settings = selectSite(grant.settings, site);
  if (!settings || (settings.existing_tab && (grant.scope === '*' || grant.parent))) return;
  if (!grant.parent) return { ...grant, settings, parentGrant: undefined, parentRevision: undefined };
  const parent = await resolveGrant(db, run.userId, grant.parent, lock, true);
  if (!parent || parent.host !== grant.host || !parent.settings.delegated || !settings.delegated) return;
  const limit = parent.settings;
  if (
    ![limit, ...(limit.sites ?? [])].some(
      (s) => s.browser === settings.browser && s.origin === settings.origin,
    )
  )
    return;
  for (const key of [
    'share_counts',
    'summary',
    'navigate',
    'edit',
    'unknown_effects',
    'launch_browser',
    'forms',
  ] as const)
    settings[key] = Boolean(settings[key] && limit[key]);
  settings.shared_controls = settings.shared_controls?.filter((label) =>
    limit.shared_controls?.includes(label),
  );
  settings.capture = false;
  settings.retain ||= limit.retain;
  return { ...grant, task: parent.task, parentGrant: parent.id, parentRevision: parent.revision, settings };
}

function sharedSummary(text: string, details: boolean) {
  if (/^\d{1,5}$/.test(text)) return 'Visible characters (bounded): ' + Number(text);
  if (!details || !/^\d{1,5},(?:[0-9]|[1-3][0-9]|40)(?:,[01]){4}$/.test(text)) return;
  const [size, links, ...flags] = text.split(',').map(Number);
  const hints = ['error', 'completion', 'sign-in', 'pending'].filter((_, i) => flags[i]);
  return `Visible characters (bounded): ${size}. Same-site links: ${links}. Keyword signals: ${hints.join(', ') || 'none'}. Signals do not confirm an outcome.`;
}

export async function sendBrowser(
  run: BrowserPageRun,
  grant: NonNullable<Awaited<ReturnType<typeof browserGrant>>>,
  command: BrowserPageCommand | BrowserInteraction,
  summary: boolean,
  signal?: AbortSignal,
) {
  if (summary && grant.settings.existing_tab) return { status: 'unavailable' } as const;
  if (!browserAllows(grant.settings, command.action, summary)) return { status: 'unavailable' } as const;
  if (summary && command.action === 'prepare' && !grant.settings.shared_controls?.includes(command.label))
    return { status: 'unavailable' } as const;
  const result = await hosts.browser(
    {
      kind: 'execute',
      host: grant.host,
      grant: grant.id,
      agent: grant.agent,
      task: grant.task,
      parent_grant: grant.parentGrant,
      revision: grant.revision || undefined,
      parent_revision: grant.parentRevision || undefined,
      launch: run.launchId,
      expires: Date.now() + 30_000,
      settings: grant.settings,
      summary,
      command,
    },
    signal,
  );
  const parsed = (
    run.actionId === BROWSER_PAGE_ACTION ? BrowserPageOutputSchema : BrowserInteractionOutputSchema
  ).safeParse(result);
  if (['disconnected', 'timed_out'].includes(result.status) &&
      ['click', 'click_point', 'insert_text', 'insert_text_and_enter'].includes(command.action))
    return { status: 'effect_uncertain' } as const;
  if (!parsed.success || signal?.aborted) return { status: 'unavailable' } as const;
  const output = parsed.data;
  if (output.status === 'image' && command.action !== 'capture') return { status: 'unavailable' } as const;
  if (output.status === 'page' && command.action !== 'inspect') return { status: 'unavailable' } as const;
  if (output.status === 'controls' && command.action !== 'list_controls')
    return { status: 'unavailable' } as const;
  if (output.status === 'prepared' && !['prepare', 'prepare_focused'].includes(command.action))
    return { status: 'unavailable' } as const;
  if (summary && output.status === 'page') {
    // Reconstruct on the server. No Host text or links enter a shared audience.
    const text = sharedSummary(output.page.text, !!grant.settings.summary);
    if (!text) return { status: 'unavailable' } as const;
    return { status: 'page', page: { title: '', text, links: [] } } as const;
  }
  if (summary && output.status === 'controls') {
    const controls = output.controls.filter((c) => grant.settings.shared_controls?.includes(c.label));
    return { status: 'controls', controls } as const;
  }
  return output;
}
