import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { BROWSER_INTERACTION_ACTION, BROWSER_PAGE_ACTION } from '@rainver/protocol';
import { PgHostRepository } from '../src/modules/hosts/repository.js';
import {
  sharedHostConnectionRegistry as hosts,
  type HostFrameSink,
} from '../src/modules/hosts/connectionRegistry.js';
import { loadConfig } from '../src/config.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { notificationsModule } from '../src/modules/notifications/index.js';
import { PgRunRepository } from '../src/modules/runs/repository.js';
import { PgRouteDecisionRepository } from '../src/modules/routing/repository.js';
import { PgTaskRepository } from '../src/modules/tasks/repository.js';
import { PgRunToolIdentityRepository } from '../src/modules/runs/runToolIdentityRepository.js';
import { buildRunToolGrants } from '../src/modules/systemActions/runToolGrants.js';
import { conversationToolGrantInput } from '../src/modules/systemActions/scenarioToolAllowance.js';
import { ensureDefaultRuntimeProfile, seedAgentWithVersion, seedRun, seedServerRuntimeProfile, seedSpaceMember, seedSpaceOwnerProject } from './support/domainSeeds.js';
import { buildModuleServer } from './support/moduleServer.js';
import { resetTables } from './support/resetTables.js';
import { runTool } from './support/runTool.js';
import { conversationInheritance, hasSensitivePluginRead, persistConversationInheritance, readRunContextTaint } from '../src/modules/runs/contextTaint.js';
import { useTestDatabase } from './support/testDatabase.js';

const db = useTestDatabase(import.meta.filename);
const origin = 'https://page.example';
const rainver = 'https://rainver.example';
const connector = '/api/v1/me/connectors/browser';
const outcome = {
  status: 'page',
  page: { title: 'Fixture', text: 'Tab content', links: [{ number: 1, label: 'Next' }] },
};
let ids: { space: string; admin: string; owner: string; project: string };
let config: ReturnType<typeof loadConfig>;
let app: ReturnType<typeof buildModuleServer>;

function actor(user: string) {
  __setAuthIdentityForTests({ spaceId: ids.space, userId: user });
}

beforeEach(async () => {
  await resetTables(db.pool, ['spaces', 'users'], { cascade: true });
  ids = { space: randomUUID(), admin: randomUUID(), owner: randomUUID(), project: randomUUID() };
  await seedSpaceOwnerProject(db.pool, {
    space: ids.space,
    owner: ids.admin,
    project: ids.project,
    spaceType: 'team',
  });
  await seedSpaceMember(db.pool, { space: ids.space, user: ids.owner });
  config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, PUBLIC_BASE_URL: rainver });
  app = buildModuleServer(config, [notificationsModule]);
  actor(ids.owner);
});

afterEach(async () => {
  if (app) await app.close();
  __setAuthIdentityForTests(null);
});

it.each(['manual', 'automation'])(
  'binds a live %s Run to its owner, audience and Host and rechecks revocation before release',
  async (trigger) => {
    const scheduled = trigger === 'automation';
    const session = randomUUID(),
      version = randomUUID(),
      agent = randomUUID(),
      run = randomUUID(),
      launch = randomUUID();
    const repo = new PgHostRepository(db.pool);
    const remote = await repo.issuePairingCode(ids.owner, 'Browser');
    if (!('host_id' in remote)) throw Error(remote.detail);
    const host = remote.host_id;
    await db.pool.query("UPDATE hosts SET status='online' WHERE id=$1", [host]);
    await seedRun(db.pool, { id: run, space: ids.space, owner: ids.owner, agent, version });
    await db.pool.query(
      `INSERT INTO sessions(id,space_id,user_id,agent_id,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'active',now(),now())`,
      [session, ids.space, ids.owner, agent],
    );
    const scenario = conversationToolGrantInput({ direct_chat: true });
    const grants = await buildRunToolGrants(scenario.capabilities_json, {
      allowed_tools: [...scenario.scenario_tool_allowance],
    });
    await db.pool.query(
      `UPDATE runs SET session_id=$2,instructed_by_user_id=$3,status='running',visibility='private',
    capabilities_json=$4,permission_snapshot_json=$5 WHERE id=$1`,
      [
        run,
        session,
        ids.owner,
        JSON.stringify(scenario.capabilities_json),
        JSON.stringify({ tool_grants: grants }),
      ],
    );
    await db.pool.query(
      `INSERT INTO run_attempts(id,space_id,run_id,launch_id,attempt_number,status,created_at,updated_at,launch_isolation_json)
    VALUES($1,$2,$3,$4,1,'running',now(),now(),$5)`,
      [randomUUID(), ids.space, run, launch, JSON.stringify({ launch_id: launch, host_id: host })],
    );
    const automation = randomUUID();
    if (scheduled) {
      await db.pool.query("UPDATE runs SET session_id=NULL,trigger_origin='automation' WHERE id=$1", [run]);
      await db.pool.query(
        `INSERT INTO automations(id,space_id,owner_user_id,agent_id,name,trigger_type,created_at,updated_at)
      VALUES($1,$2,$3,$4,'test','schedule',now(),now())`,
        [automation, ids.space, ids.owner, agent],
      );
      await db.pool.query(
        `INSERT INTO automation_runs(id,automation_id,target_type,run_id,trigger_type,created_at)
      VALUES($1,$2,'agent_run',$3,'schedule',now())`,
        [randomUUID(), automation, run],
      );
    }
    const token = await new PgRunToolIdentityRepository(db.pool).issue(
      { id: run, space_id: ids.space },
      60000,
      null,
      launch,
    );
    const inspect = () => runTool(config, run, token, BROWSER_PAGE_ACTION, { action: 'inspect' });
    const post = (payload: object) => app.inject({ method: 'POST', url: connector, payload });
    const input = {
      action: 'grant',
      agent_id: agent,
      host_id: host,
      run_id: run,
      settings: {
        browser: 'chrome',
        origin,
        edit: !scheduled,
        unknown_effects: false,
        sites: [{ browser: 'msedge', origin: 'https://other.example' }],
        share_counts: scheduled,
        scheduled,
        capture: !scheduled,
        navigate: false,
      },
    };
    actor(ids.admin);
    const denied = await post(input);
    expect(denied.statusCode, denied.body).toBe(409);
    actor(ids.owner);
    expect((await post({ ...input, token: 'forbidden' })).statusCode).toBe(422);
    expect((await post(input)).statusCode).toBe(200);
    const id = (await app.inject(connector)).json().grants[0].id;
    expect((await inspect()).body).toContain('waiting_for_browser');
    let allowCount = false;
    let hold = false,
      pending = '';
    let heldResume: string | undefined;
    const sink: HostFrameSink = {
      close() {},
      send(frame) {
        if (frame.type !== 'browser_request') return;
        if (frame.request.kind === 'stop' || frame.request.kind === 'pause')
          return hosts.browserReply(host, frame.request_id, { status: 'released' });
        if (frame.request.kind === 'resume') {
          if (heldResume !== undefined) { heldResume = frame.request_id; return; }
          return hosts.browserReply(host, frame.request_id, { status: allowCount ? 'resumed' : 'resume_refused' });
        }
        if (frame.request.kind === 'execute' && frame.request.command.action === 'list_controls')
          return hosts.browserReply(host, frame.request_id, {
            status: 'controls', controls: [{ kind: 'insert_text', label: 'Draft' }],
          });
        if (frame.request.kind === 'execute' && frame.request.command.action === 'capture')
          return hosts.browserReply(host, frame.request_id, {
            status: 'image', image: { mime_type: 'image/png', data: 'YQ==', width: 1, height: 1 },
            masked: 1, capture_id: randomUUID(),
          });
        hosts.browserReply(ids.admin, frame.request_id, { status: 'unavailable' });
        if (hold) pending = frame.request_id;
        else
          hosts.browserReply(host, frame.request_id, {
            status: 'page',
            page: { ...outcome.page, text: allowCount ? '125' : outcome.page.text },
          });
      },
    };
    hosts.registerConnection(host, sink);
    try {
      if (scheduled) {
        expect((await inspect()).body).not.toContain('Tab content');
        allowCount = true;
        const summary = await inspect();
        expect(summary.body).toContain('Visible characters (bounded): 125');
        expect(summary.body).not.toContain('Fixture');
        await db.pool.query("UPDATE automations SET status='paused' WHERE id=$1", [automation]);
        expect((await inspect()).body).not.toContain('Visible characters');
        return;
      }
      expect((await inspect()).body).toContain('Tab content');
      expect(
        (await db.pool.query('SELECT grant_id FROM agent_data_read_logs WHERE run_id=$1', [run])).rows,
      ).toEqual([{ grant_id: id }]);
      const controls = (site: number) => runTool(config, run, token, BROWSER_INTERACTION_ACTION, {
        action: 'list_controls', site,
      });
      expect((await controls(1)).body).toContain('Draft');
      // Each site answers to its own current grant; having read one page never closes another.
      const cross = await controls(2);
      expect(cross.statusCode, cross.body).toBe(200);
      expect(cross.body).toContain('Draft');
      expect(hasSensitivePluginRead(await readRunContextTaint(db.pool, ids.space, run))).toBe(true);
      const inherited = await conversationInheritance(db.pool, ids.space, session);
      expect(inherited.reads).toMatchObject([{ pluginId: 'core:browser_page', ownerUserId: ids.owner }]);
      const later = randomUUID();
      await seedRun(db.pool, { id: later, space: ids.space, owner: ids.owner, agent, version, existingAgent: true });
      await persistConversationInheritance(db.pool, {
        runId: later, spaceId: ids.space, instructingUserId: ids.owner, runVisibility: 'private', inherited,
      });
      const laterTaint = await readRunContextTaint(db.pool, ids.space, later);
      expect(laterTaint?.plugin_reads).toEqual([{ plugin_id: 'core:browser_page', data_class: 'sensitive', owner_user_id: ids.owner }]);
      const image = await runTool(config, run, token, BROWSER_PAGE_ACTION, { action: 'capture', site: 2 },
        randomUUID(), { imageFiles: true });
      expect(image.body).toContain('"status":"image"');
      expect(image.body).not.toContain('capture_id');
      expect((await controls(1)).body).toContain('Draft');
      expect((await post({ action: 'pause', id })).statusCode).toBe(200);
      expect((await inspect()).body).toContain('waiting_for_browser');
      expect((await post({ action: 'resume', id })).json()).toEqual({ status: 'resume_refused' });
      expect((await app.inject(connector)).json().grants[0].paused).toBe(true);
      allowCount = true;
      expect((await post({ action: 'resume', id })).json()).toEqual({ status: 'ok' });
      // A delayed resume must not hold the grant lock or reopen a newer pause.
      heldResume = '';
      const resume = post({ action: 'resume', id });
      await expect.poll(() => heldResume).not.toBe('');
      expect((await inspect()).body).toContain('waiting_for_browser');
      expect((await post({ action: 'pause', id })).json()).toEqual({ status: 'ok' });
      hosts.browserReply(host, heldResume!, { status: 'resumed' });
      heldResume = undefined;
      expect((await resume).json()).toEqual({ status: 'resume_refused' });
      expect((await app.inject(connector)).json().grants[0].paused).toBe(true);
      expect((await post({ action: 'resume', id })).json()).toEqual({ status: 'ok' });
      hold = true;
      const response = inspect();
      await expect.poll(() => pending).not.toBe('');
      heldResume = '';
      const revokedResume = post({ action: 'resume', id });
      await expect.poll(() => heldResume).not.toBe('');
      expect((await post({ action: 'revoke', id })).statusCode).toBe(200);
      hosts.browserReply(host, heldResume!, { status: 'authorization_resumed' });
      heldResume = undefined;
      expect((await revokedResume).json()).toEqual({ status: 'resume_refused' });
      hosts.browserReply(host, pending, { ...outcome, status: 'page' });
      expect((await response).body).not.toContain('Tab content');
      expect((await app.inject(connector)).json().grants).toEqual([]);
      expect((await post({ action: 'resume', id })).statusCode).toBe(404);
      expect((await post(input)).statusCode).toBe(200);
      expect((await app.inject(connector)).json().grants[0].id).not.toBe(id);
    } finally {
      hosts.unregisterConnection(host, sink);
    }
  },
);

it.each(['summary', 'existing'])('resolves two launches of the same Task with %s browser authority', async (mode) => {
  const existing = mode === 'existing';
  const site = existing ? 1 : 2;
  const agent = randomUUID(),
    version = randomUUID();
  const remote = await new PgHostRepository(db.pool).issuePairingCode(ids.owner, 'Browser');
  if (!('host_id' in remote)) throw Error(remote.detail);
  const host = remote.host_id;
  await db.pool.query("UPDATE hosts SET status='online' WHERE id=$1", [host]);
  const identity = { spaceId: ids.space, userId: ids.owner };
  const tasks = new PgTaskRepository(db.pool, config);
  const task = (await tasks.createTask(identity, {
    title: 'Browser task', visibility: existing ? 'private' : 'space_shared',
  })).id;
  await seedAgentWithVersion(db.pool, { agent, version, space: ids.space, owner: ids.owner, seedDefaultRuntimeProfile: false });
  const server = randomUUID();
  const serverProfile = await seedServerRuntimeProfile(db.pool, { space: ids.space, agent, hostId: server });
  await db.pool.query(`UPDATE agent_runtime_profiles SET is_default=false,name='Server fixture' WHERE id=$1`, [serverProfile]);
  await ensureDefaultRuntimeProfile(db.pool, {
    agent, space: ids.space, executionHostId: host, workspaceMode: 'managed', runtimeInstallation: 'own',
  });
  const launches: string[] = [];
  const target = randomUUID();
  const edits: string[] = [];
  const sink: HostFrameSink = {
    close() {},
    send(frame) {
      if (frame.type !== 'browser_request') return;
      const r = frame.request;
      if (
        r.kind === 'execute' &&
        r.task === task &&
        r.settings.browser === (existing ? 'chrome' : 'msedge') &&
        r.settings.origin === (existing ? origin : 'https://second.example') &&
        r.summary === !existing
      ) {
        if (r.command.action === 'list_controls')
          return hosts.browserReply(host, frame.request_id, {
            status: 'controls',
            controls: [
              { kind: 'insert_text', label: 'Draft' },
              { kind: 'insert_text', label: 'Secret' },
            ],
          });
        if (r.command.action === 'prepare' && r.command.label === 'Draft')
          return hosts.browserReply(host, frame.request_id, { status: 'prepared', target });
        if (r.command.action === 'insert_text' && r.command.target === target) {
          edits.push(r.command.text);
          return hosts.browserReply(host, frame.request_id, { status: 'acted', receipt: 'text_verified' });
        }
        launches.push(r.launch);
        hosts.browserReply(host, frame.request_id, {
          status: 'page',
          page: { ...outcome.page, text: existing ? outcome.page.text : '250,2,0,1,0,0' },
        });
      } else hosts.browserReply(host, frame.request_id, { status: 'unavailable' });
    },
  };
  hosts.registerConnection(host, sink);
  actor(ids.owner);
  try {
    const result = await app.inject({
      method: 'POST', url: connector,
      payload: {
        action: 'grant', host_id: host, agent_id: agent, task_id: task, run_id: null,
        settings: {
          origin, browser: 'chrome', edit: true, capture: false, unknown_effects: false, navigate: false,
          existing_tab: existing, share_counts: !existing, summary: !existing,
          shared_controls: existing ? undefined : ['Draft'],
          sites: existing ? undefined : [{ origin: 'https://second.example', browser: 'msedge' }],
        },
      },
    });
    expect(result.statusCode, result.body).toBe(200);
    expect((await app.inject(connector)).json().grants[0].settings.share_counts).toBe(!existing);
    for (const executionHost of [server, host]) {
      const local = executionHost === server;
      const dispatched = await tasks.createTaskRun(identity, task, {
        agent_id: agent, ...(local ? { runtime_profile_id: serverProfile } : {}),
      });
      const run = String(dispatched.id), launch = randomUUID();
      const record = (await db.pool.query(
        `SELECT r.visibility,r.permission_snapshot_json,p.execution_host_id
         FROM runs r JOIN agent_runtime_profiles p ON p.id=r.requested_runtime_profile_id WHERE r.id=$1`, [run],
      )).rows[0];
      expect(record.visibility).toBe(existing ? 'private' : 'space_shared');
      expect(record.execution_host_id).toBe(executionHost);
      expect(record.permission_snapshot_json.tool_grants.map((g: { action_id: string }) => g.action_id).sort())
        .toEqual(["authorization.request", BROWSER_INTERACTION_ACTION, BROWSER_PAGE_ACTION].sort());
      const runs = new PgRunRepository(db.pool, config);
      const queued = (await runs.getAgentRun(ids.space, run))!;
      const routed = await new PgRouteDecisionRepository(db.pool).routeRun(queued);
      expect(routed.runtime_profile_snapshot_json).toMatchObject({ execution_host_id: executionHost });
      expect(await runs.markRunRunning({ run_id: run, space_id: ids.space, started_at: new Date().toISOString() })).toBeTruthy();
      expect(await runs.bindAttemptLaunch({
        space_id: ids.space, run_id: run, launch_id: launch,
        isolation: { host_id: executionHost, host_kind: local ? 'server' : 'remote',
          egress_profile: 'none', sandbox_mode: 'read_write' },
      })).toBe(true);
      const token = await new PgRunToolIdentityRepository(db.pool).issue(
        { id: run, space_id: ids.space },
        60000,
        null,
        launch,
      );
      const result = await runTool(config, run, token, BROWSER_PAGE_ACTION, { action: 'inspect', site });
      expect(result.body).toContain(existing ? outcome.page.text : 'Keyword signals: completion');
      if (!existing) {
        expect(result.body).not.toContain('Fixture');
        expect(result.body).not.toContain('Next');
      }
      const controls = await runTool(config, run, token, 'browser.page.interact', {
        action: 'list_controls',
        site,
      });
      expect(controls.body).toContain('Draft');
      if (existing) {
        expect(controls.body).toContain('Secret');
        const prepared = await runTool(config, run, token, BROWSER_INTERACTION_ACTION, {
          action: 'prepare', kind: 'insert_text', label: 'Draft',
        });
        expect(prepared.body).toContain(target);
        const edited = await runTool(config, run, token, BROWSER_INTERACTION_ACTION, {
          action: 'insert_text', target, text: local ? 'Server draft' : 'Remote draft',
        });
        expect(edited.body).toContain('text_verified');
      } else expect(controls.body).not.toContain('Secret');
    }
    expect(new Set(launches).size).toBe(2);
    expect(edits).toEqual(existing ? ["Server draft", "Remote draft"] : []);
    await db.pool.query("UPDATE tasks SET status='done' WHERE id=$1", [task]);
    const finished: string[] = [];
    await hosts.browserPages.reconcile(db.pool, host, async (b, success) => {
      if (success) finished.push(b.task);
      return true;
    });
    expect(finished).toEqual([task]);
  } finally {
    hosts.unregisterConnection(host, sink);
  }
});

it('delegates only the intersection and stops when the live delegation is cancelled', async () => {
  const parent = randomUUID(),
    child = randomUUID(),
    sender = randomUUID(),
    agent = randomUUID(),
    group = randomUUID();
  const delegation = randomUUID(),
    session = randomUUID(),
    launch = randomUUID();
  const remote = await new PgHostRepository(db.pool).issuePairingCode(ids.owner, 'Delegate');
  if (!('host_id' in remote)) throw Error(remote.detail);
  const host = remote.host_id;
  const q = db.pool.query.bind(db.pool);
  await q("UPDATE hosts SET status='online' WHERE id=$1", [host]);
  actor(ids.owner);
  for (const [run, a] of [
    [parent, sender],
    [child, agent],
  ]) {
    await seedRun(db.pool, { id: run, space: ids.space, owner: ids.owner, agent: a, version: randomUUID() });
    const scenario = conversationToolGrantInput({ direct_chat: run === parent, delegated: run === child });
    const grants = await buildRunToolGrants(scenario.capabilities_json, {
      allowed_tools: [...scenario.scenario_tool_allowance],
    });
    await q(
      `UPDATE runs SET instructed_by_user_id=$2,status='running',visibility='private',
      capabilities_json=$3,permission_snapshot_json=$4 WHERE id=$1`,
      [run, ids.owner, JSON.stringify(scenario.capabilities_json), JSON.stringify({ tool_grants: grants })],
    );
    const grant = await app.inject({
      method: 'POST',
      url: connector,
      payload: {
        action: 'grant',
        host_id: host,
        agent_id: a,
        run_id: run,
        settings: {
          browser: 'chrome',
          origin,
          edit: true,
          unknown_effects: run === child,
          share_counts: true,
          capture: true,
          navigate: false,
          summary: true,
          delegated: true,
          shared_controls: run === child ? ['Draft', 'Other'] : ['Draft'],
        },
      },
    });
    expect(grant.statusCode, grant.body).toBe(200);
  }
  await q(
    `INSERT INTO sessions(id,space_id,user_id,agent_id,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'active',now(),now())`,
    [session, ids.space, ids.owner, sender],
  );
  await q(
    `INSERT INTO agent_run_groups(id,space_id,manager_user_id,title,goal,status,created_at,updated_at)
    VALUES($1,$2,$3,'group','test','active',now(),now())`,
    [group, ids.space, ids.owner],
  );
  await q(
    `INSERT INTO run_delegations(id,space_id,group_id,parent_run_id,child_run_id,requesting_agent_id,target_agent_id,
    status,instruction,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,'running','test',now(),now())`,
    [delegation, ids.space, group, parent, child, sender, agent],
  );
  await q('UPDATE runs SET session_id=$2,run_group_id=$3 WHERE id IN ($1,$4)', [
    parent,
    session,
    group,
    child,
  ]);
  await q(
    `UPDATE runs SET parent_run_id=$2,trigger_origin='delegation',delegation_id=$3,instructed_by_agent_id=$4
    WHERE id=$1`,
    [child, parent, delegation, sender],
  );
  await q(
    `INSERT INTO run_attempts(id,space_id,run_id,launch_id,attempt_number,status,created_at,updated_at,launch_isolation_json)
    VALUES($1,$2,$3,$4,1,'running',now(),now(),$5)`,
    [randomUUID(), ids.space, child, launch, JSON.stringify({ launch_id: launch, host_id: host })],
  );
  const token = await new PgRunToolIdentityRepository(db.pool).issue(
    { id: child, space_id: ids.space },
    60000,
    null,
    launch,
  );
  let calls = 0;
  const sink: HostFrameSink = {
    close() {},
    send(frame) {
      if (frame.type !== 'browser_request' || frame.request.kind !== 'execute') return;
      calls++;
      const { settings, summary, task } = frame.request;
      if (
        summary &&
        task === parent &&
        !settings.capture &&
        !settings.unknown_effects &&
        settings.shared_controls?.join() === 'Draft'
      )
        hosts.browserReply(host, frame.request_id, {
          status: 'page',
          page: { ...outcome.page, text: '100,0,1,0,0,0' },
        });
      else hosts.browserReply(host, frame.request_id, { status: 'unavailable' });
    },
  };
  hosts.registerConnection(host, sink);
  try {
    const inspect = () => runTool(config, child, token, BROWSER_PAGE_ACTION, { action: 'inspect' });
    expect((await inspect()).body).toContain('Keyword signals: error');
    await q("UPDATE run_delegations SET status='cancelled' WHERE id=$1", [delegation]);
    expect((await inspect()).body).not.toContain('Keyword signals');
    expect(calls).toBe(1);
  } finally {
    hosts.unregisterConnection(host, sink);
  }
});
