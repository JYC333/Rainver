import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { BROWSER_INTERACTION_ACTION, BROWSER_PAGE_ACTION, BROWSER_PAGE_EXCHANGE, BROWSER_PAGE_READ } from '@rainver/protocol';
import { loadConfig } from '../src/config.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { contentDecisionFromDb } from '../src/modules/access/contentAccessQuery.js';
import { notificationsModule } from '../src/modules/notifications/index.js';
import { PgRunToolIdentityRepository } from '../src/modules/runs/runToolIdentityRepository.js';
import { browserPageBridge } from '../src/modules/runs/browserPageBridge.js';
import { inheritedReads, persistRunContextTaint, sensitiveConversationReads } from '../src/modules/runs/contextTaint.js';
import { buildRunToolGrants } from '../src/modules/systemActions/runToolGrants.js';
import { conversationToolGrantInput } from '../src/modules/systemActions/scenarioToolAllowance.js';
import { seedRun, seedSpaceMember, seedSpaceOwnerProject } from './support/domainSeeds.js';
import { buildModuleServer } from './support/moduleServer.js';
import { resetTables } from './support/resetTables.js';
import { runTool } from './support/runTool.js';
import { useTestDatabase } from './support/testDatabase.js';

const db = useTestDatabase(import.meta.filename);
const origin = 'https://page.example';
const rainver = 'https://rainver.example';
const connector = '/api/v1/me/connectors/browser';
const outcome = { status: 'page', page: { title: 'Fixture', text: 'Tab content', links: [{ number: 1, label: 'Next' }] } };
let ids: { space: string; admin: string; owner: string; project: string; tab: string };
let config: ReturnType<typeof loadConfig>;
let app: ReturnType<typeof buildModuleServer>;

function actor(user: string) {
  __setAuthIdentityForTests({ spaceId: ids.space, userId: user });
}

beforeEach(async () => {
  await resetTables(db.pool, ['spaces', 'users'], { cascade: true });
  ids = { space: randomUUID(), admin: randomUUID(), owner: randomUUID(), project: randomUUID(), tab: randomUUID() };
  await seedSpaceOwnerProject(db.pool, { space: ids.space, owner: ids.admin, project: ids.project, spaceType: 'team' });
  await seedSpaceMember(db.pool, { space: ids.space, user: ids.owner });
  config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, PUBLIC_BASE_URL: rainver });
  app = buildModuleServer(config, [notificationsModule]);
  actor(ids.owner);
});

afterEach(async () => {
  if (app) {
    actor(ids.owner);
    await app.inject({ method: 'DELETE', url: connector });
    await app.close();
  }
  __setAuthIdentityForTests(null);
});

const state = async () => (await app.inject(connector)).json();
const issue = () => app.inject({ method: 'POST', url: connector + '/binding' });
const readConnector = () => app.inject({ method: 'POST', url: connector + '/page', payload: { action: 'inspect' } });
const poll = (token: string, data: object = {}, headers: Record<string, string> = {}, wait = false) =>
  app.inject({
    method: 'POST', url: BROWSER_PAGE_EXCHANGE + (wait ? '?wait=1' : ''),
    headers: { origin: rainver, 'sec-fetch-site': 'same-origin', ...headers },
    payload: { token, origin, tab_id: ids.tab, ...data },
  });

async function commandFrom(token: string, contextId: string, cursor?: string) {
  let command: { id: string } | undefined;
  await expect.poll(async () => {
    command = (await poll(token)).json().command;
    return command;
  }, { timeout: 5_000 }).toMatchObject({ id: expect.any(String), context_id: contextId, input: { action: 'inspect', ...(cursor ? { cursor } : {}) } });
  return command!.id;
}

it('pairs through the signed-in Rainver account and reuses the binding until revoked', async () => {
  const invite = await issue();
  expect(invite.statusCode).toBe(200);
  expect(invite.headers['cache-control']).toContain('no-store');
  expect(await state()).toEqual({ paired: false, pairing: true, tab_origin: null, share_id: null });
  const { token } = invite.json();
  expect((await poll(token, { select: true }, {
    origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'sec-fetch-site': 'cross-site',
    authorization: `Bearer ${token}`,
  })).statusCode).toBe(403);
  __setAuthIdentityForTests(null);
  expect((await poll(token, { select: true })).statusCode).toBe(401);
  actor(ids.admin);
  expect((await poll(token, { select: true })).statusCode).toBe(403);
  actor(ids.owner);
  const firstSelection = (await poll(token, { select: true })).json();
  expect(firstSelection.supports_continuation).toBe(true);
  expect(firstSelection.supports_wait).toBe(true);
  expect(firstSelection.supports_interaction_feedback).toBe(true);
  expect(firstSelection.supports_focused_field).toBe(true);
  // Advertised separately: a server with only supports_focused_field (741a96907) rejects the poll field and
  // occurrences beyond 60, so extension 0.7.0 sends or returns them only after these.
  expect(firstSelection.supports_focused_field_poll).toBe(true);
  expect(firstSelection.supports_wide_occurrence).toBe(true);
  expect(firstSelection.supports_capture).toBe(true);
  // Captures go only to extension 0.8.2, which verifies its masks against the captured frame.
  expect(firstSelection.supports_masked_capture).toBe(true);
  const connected = firstSelection.session_token;
  expect(connected).toMatch(/^[a-f0-9]{64}$/);
  expect((await poll(token, { select: true })).statusCode).toBe(403);
  expect((await poll(connected, { origin: 'https://other.example' })).statusCode).toBe(410);
  const active = await state();
  expect(active).toEqual({ paired: true, pairing: false, tab_origin: origin, share_id: expect.any(String) });

  actor(ids.admin);
  expect((await poll(connected, { select: true })).statusCode).toBe(403);
  expect((await readConnector()).json()).toEqual({ status: 'waiting_for_browser' });
  actor(ids.owner);
  const read = readConnector();
  const command = await commandFrom(connected, 'connector');
  expect((await poll(connected)).json()).toEqual({ command: null });
  await poll(connected, { result: { id: command, outcome } });
  expect((await read).json()).toEqual(outcome);

  const cursor = randomUUID();
  const next = app.inject({ method: 'POST', url: connector + '/page?share_id=' + active.share_id, payload: { action: 'inspect', cursor } });
  const nextCommand = await commandFrom(connected, 'connector', cursor);
  const lastPage = { status: 'page', page: { title: 'Fixture', text: 'Section two', links: [], truncated: true } };
  await poll(connected, { result: { id: nextCommand, outcome: lastPage } });
  expect((await next).json()).toEqual(lastPage);

  expect((await poll(connected, { disconnect: true })).statusCode).toBe(200);
  expect(await state()).toEqual({ paired: true, pairing: false, tab_origin: null, share_id: null });
  const oldTab = ids.tab;
  ids.tab = randomUUID();
  expect((await poll(connected, { select: true })).statusCode).toBe(200);
  expect((await state()).share_id).not.toBe(active.share_id);
  const stale = await app.inject({ method: 'POST', url: connector + '/page?share_id=' + active.share_id,
    payload: { action: 'follow_link', link: 1 } });
  expect(stale.json()).toEqual({ status: 'disconnected' });
  expect((await poll(connected)).json()).toEqual({ command: null });
  expect((await poll(connected, { tab_id: oldTab })).statusCode).toBe(410);
  expect((await app.inject({ method: 'DELETE', url: connector })).statusCode).toBe(204);
  expect((await poll(connected, { select: true })).statusCode).toBe(403);
});

it('wakes an idle exchange for a command and rechecks the binding when it is revoked', async () => {
  const { token } = (await issue()).json();
  const connected = (await poll(token, { select: true })).json().session_token;
  const wait = () => poll(connected, {}, {}, true).then(response => response);
  const waiting = () => expect.poll(() => !!browserPageBridge.lookup(ids.owner)?.wakePoll).toBe(true);
  const first = wait();
  await waiting();
  const read = readConnector();
  const { command } = (await first).json();
  expect(command.input).toEqual({ action: 'inspect' });
  await poll(connected, { result: { id: command.id, outcome } });
  expect((await read).json()).toEqual(outcome);
  const second = wait();
  await waiting();
  await app.inject({ method: 'DELETE', url: connector });
  expect((await second).statusCode).toBe(403);
});

it.each(['inspection and read-back', 'replacement share', 'other source'])('lets the instructing person interact in a shared Room across %s', async boundary => {
  const session = randomUUID(), agent = randomUUID(), version = randomUUID(), outsider = randomUUID();
  const room = (await db.pool.query<{ id: string }>('SELECT id FROM rooms WHERE project_id=$1 AND is_mainline', [ids.project])).rows[0]!.id;
  await seedSpaceMember(db.pool, { space: ids.space, user: outsider });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), ids.space, ids.project, ids.owner]);
  await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), ids.space, room, ids.owner]);
  await db.pool.query(`INSERT INTO sessions (id,space_id,project_id,room_id,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, ids.space, ids.project, room]);
  const scenario = conversationToolGrantInput({ room_id: room, project_id: ids.project });
  const grants = await buildRunToolGrants(scenario.capabilities_json, { allowed_tools: [...scenario.scenario_tool_allowance] });
  async function manualRun(existingAgent = false) {
    const run = randomUUID(), launch = randomUUID();
    // A later message of the same conversation inherits its earlier reads, as the Run repository does.
    const inherited = inheritedReads(await sensitiveConversationReads(db.pool, ids.space, session));
    await seedRun(db.pool, { id: run, space: ids.space, owner: ids.owner, agent, version, existingAgent });
    await db.pool.query(`UPDATE runs SET session_id=$2,instructed_by_user_id=$3,project_id=$4,status='running',visibility='selected_users',
      capabilities_json=$5,permission_snapshot_json=$6 WHERE id=$1`,
    [run, session, ids.owner, ids.project, JSON.stringify(scenario.capabilities_json), JSON.stringify({ tool_grants: grants })]);
    if (inherited.length) {
      await persistRunContextTaint(db.pool, {
        runId: run, spaceId: ids.space, instructingUserId: ids.owner, runVisibility: 'selected_users',
        items: [{ ownerUserId: ids.owner, visibility: 'private' }],
        pluginReads: inherited.map(read => ({ plugin_id: read.pluginId, data_class: 'sensitive', owner_user_id: read.ownerUserId })),
      });
    }
    await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
      VALUES ($1,$2,'run',$3,$4,$5,'full',now(),now())`, [randomUUID(), ids.space, run, ids.admin, ids.owner]);
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,launch_id,attempt_number,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,1,'running',now(),now())`, [randomUUID(), ids.space, run, launch]);
    const toolToken = await new PgRunToolIdentityRepository(db.pool).issue({ id: run, space_id: ids.space }, 60_000, null, launch);
    return { run, launch, toolToken };
  }
  const original = await manualRun();
  const { run, launch, toolToken } = original;
  const connected = (await poll((await issue()).json().token, { select: true })).json().session_token;
  const inspect = (cursor?: string, caller = original) =>
    runTool(config, caller.run, caller.toolToken, BROWSER_PAGE_ACTION, { action: 'inspect', ...(cursor ? { cursor } : {}) });
  const prepare = {action: 'prepare', kind: 'click', label: 'New note'};
  const interact = (input: object, caller = original) => runTool(config, caller.run, caller.toolToken, BROWSER_INTERACTION_ACTION, input);
  const undelivered = async () => expect((await poll(connected)).json().command).toBeNull();
  const refused = async (input: object, code: string, caller = original) => {
    const response = await interact(input, caller);
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain(code);
    await undelivered();
  };
  async function exchange(response: ReturnType<typeof runTool>, input: object, result: object, caller = original) {
    let commandId: string | undefined;
    await expect.poll(async () => {
      // Like extension 0.7.0 after the server advertised focused fields.
      const next = (await poll(connected, { focused_field: true })).json().command;
      commandId = next?.id;
      return next;
    }).toMatchObject({ input, context_id: caller.launch });
    await poll(connected, { result: { id: commandId, outcome: result } });
    expect((await response).json().data).toEqual(result);
  }
  const exchangeInteraction = (input: object, result: object, caller = original) =>
    exchange(interact(input, caller), input, result, caller);
  const exchangeRead = (caller = original) => exchange(inspect(undefined, caller), { action: 'inspect' }, outcome, caller);
  expect((await interact(prepare)).json().data).toEqual({status: 'interaction_disabled'});
  expect((await interact({...prepare, interactive: true})).statusCode).toBeGreaterThanOrEqual(400);
  expect((await poll(connected, {interactive: true})).statusCode).toBe(422);

  if (boundary === 'other source') {
    // Interaction never carries another source's or another person's data into the page.
    ids.tab = randomUUID();
    expect((await poll(connected, {select: true, interactive: true})).statusCode).toBe(200);
    await exchangeRead();
    const mail = await manualRun(true);
    await persistRunContextTaint(db.pool, { runId: mail.run, spaceId: ids.space, instructingUserId: ids.owner, runVisibility: 'selected_users',
      items: [{ ownerUserId: ids.owner, visibility: 'private' }],
      pluginReads: [{ plugin_id: 'core:gmail', data_class: 'sensitive', owner_user_id: ids.owner }] });
    await refused(prepare, 'browser_interaction_other_source', mail);
    await persistRunContextTaint(db.pool, { runId: run, spaceId: ids.space, instructingUserId: ids.owner, runVisibility: 'selected_users',
      items: [{ ownerUserId: outsider, visibility: 'private' }],
      pluginReads: [{ plugin_id: BROWSER_PAGE_READ, data_class: 'sensitive', owner_user_id: outsider }] });
    await refused({action: 'list_controls'}, 'browser_interaction_other_source');
    return;
  }

  // The person's own earlier ordinary browsing in this conversation stays usable after enabling interaction.
  await exchangeRead();
  ids.tab = randomUUID();
  expect((await poll(connected, {select: true, interactive: true})).statusCode).toBe(200);
  const logs = async () => Object.fromEntries((await db.pool.query<{ action_id: string; count: number }>(
    `SELECT action_id,count(*)::int AS count FROM agent_data_read_logs WHERE run_id=$1 AND launch_id=$2 AND resource_ids_json='[]'::jsonb
     GROUP BY action_id`, [run, launch])).rows.map(row => [row.action_id, row.count]));
  // The focused field is listed first with its document-order occurrence, which can exceed the 60-item list.
  const controls = { status: 'controls', controls: [{ kind: 'insert_text', label: 'Field', occurrence: 62, focused: true },
    { kind: 'click', label: 'New note' }, { kind: 'click', label: 'Search', occurrence: 1 },
    { kind: 'click', label: 'Search', occurrence: 2 }] };
  await exchangeInteraction({action: 'list_controls'}, controls);
  expect(await logs()).toEqual({ [BROWSER_PAGE_ACTION]: 1, [BROWSER_INTERACTION_ACTION]: 1 });
  const write = await runTool(config, run, toolToken, 'task.create', {title: 'Match result'});
  expect(write.statusCode).toBe(404);
  expect((await db.pool.query('SELECT policy_rule_id FROM policy_decision_records WHERE id=$1',
    [write.json().policy_decision_record_id])).rows).toEqual([{policy_rule_id: 'hard_invariant_sensitive_plugin_read_egress'}]);
  await exchangeInteraction({...prepare, label: 'Search'}, {status: 'ambiguous'});
  // Clear misses are still direct observations of this share and are audited like hits.
  await exchangeInteraction({...prepare, label: 'Missing'}, {status: 'no_match'});
  await exchangeInteraction({...prepare, label: 'Search', occurrence: 2}, {status: 'controls_changed'});
  const wide = {status: 'prepared', target: randomUUID()};
  await exchangeInteraction({action: 'prepare', kind: 'insert_text', label: 'Field', occurrence: 62}, wide);
  // Beyond the extension's 1,000-node scan limit no occurrence exists.
  expect((await interact({action: 'prepare', kind: 'insert_text', label: 'Field', occurrence: 1001})).statusCode).toBeGreaterThanOrEqual(400);
  await exchangeInteraction({action: 'click', target: randomUUID()}, {status: 'target_expired'});
  // An outcome that does not belong to the command is not relayed.
  const mismatched = interact({action: 'list_controls'});
  let mismatchedId: string | undefined;
  await expect.poll(async () => (mismatchedId = (await poll(connected)).json().command?.id)).toBeTruthy();
  await poll(connected, { result: { id: mismatchedId, outcome: {status: 'target_expired'} } });
  expect((await mismatched).json().data).toEqual({status: 'unavailable'});
  const prepared = {status: 'prepared', target: randomUUID()};
  await exchangeInteraction(prepare, prepared);
  await exchangeInteraction({action: 'click', target: prepared.target}, {status: 'acted'});
  const field = {status: 'prepared', target: randomUUID()};
  await exchangeInteraction({action: 'prepare', kind: 'insert_text', label: 'Title'}, field);
  await exchangeInteraction({action: 'insert_text', target: field.target, text: 'Draft'}, {status: 'acted'});
  // The focused field is bound without a name, audited like other prepare outcomes, and can take text with one Enter.
  const focused = {status: 'prepared', target: randomUUID()};
  await exchangeInteraction({action: 'prepare_focused'}, focused);
  await exchangeInteraction({action: 'insert_text_and_enter', target: focused.target, text: 'Entropy'}, {status: 'acted'});
  // Extension 0.6.1 never declares focused fields and would answer page_changed, so neither action reaches it.
  for (const input of [{action: 'prepare_focused'}, {action: 'insert_text_and_enter', target: focused.target, text: 'Again'}]) {
    let settled = false;
    const older = interact(input).finally(() => { settled = true; });
    await expect.poll(async () => {
      expect((await poll(connected)).json().command).toBeNull();
      return settled;
    }).toBe(true);
    expect((await older).json().data).toEqual({status: 'unavailable'});
  }
  // A mismatched reply to a delivered focused-field action is not relayed as a prepare outcome.
  const focusMismatch = interact({action: 'prepare_focused'});
  let focusMismatchId: string | undefined;
  await expect.poll(async () => (focusMismatchId = (await poll(connected, { focused_field: true })).json().command?.id)).toBeTruthy();
  await poll(connected, { result: { id: focusMismatchId, outcome: {status: 'target_expired'} } });
  expect((await focusMismatch).json().data).toEqual({status: 'unavailable'});
  expect((await poll(connected, {select: true, focused_field: true})).statusCode).toBe(422);
  const save = {status: 'prepared', target: randomUUID()};
  await exchangeInteraction({...prepare, label: 'Save'}, save);
  await exchangeInteraction({action: 'click', target: save.target}, {status: 'acted'});
  // Reading the saved page back is an ordinary read and leaves interaction available.
  await exchangeRead();
  expect(await logs()).toEqual({ [BROWSER_PAGE_ACTION]: 2, [BROWSER_INTERACTION_ACTION]: 9 });
  await exchangeInteraction(prepare, {status: 'prepared', target: randomUUID()});

  // A capture is released only through a Host that keeps the image as a private file.
  const capture = (imageFiles = true) =>
    runTool(config, run, toolToken, BROWSER_PAGE_ACTION, {action: 'capture'}, randomUUID(), {imageFiles});
  expect((await capture(false)).json().data).toEqual({status: 'capture_refused', reason: 'host_update_required'});
  await undelivered();
  // Extension 0.7.0 never declares capture and would answer it as a failed navigation, so it never receives one.
  let olderSettled = false;
  const older = capture().finally(() => { olderSettled = true; });
  await expect.poll(async () => {
    expect((await poll(connected, {focused_field: true})).json().command).toBeNull();
    return olderSettled;
  }).toBe(true);
  expect((await older).json().data).toEqual({status: 'capture_refused', reason: 'extension_update_required'});
  // Extensions 0.8.0/0.8.1 declare only `capture`: their polls are still accepted, but no capture reaches them.
  let unverifiedSettled = false;
  const unverified = capture().finally(() => { unverifiedSettled = true; });
  await expect.poll(async () => {
    const response = await poll(connected, {focused_field: true, capture: true});
    expect(response.statusCode).toBe(200);
    expect(response.json().command).toBeNull();
    return unverifiedSettled;
  }).toBe(true);
  expect((await unverified).json().data).toEqual({status: 'capture_refused', reason: 'extension_update_required'});
  async function captureExchange(result: object) {
    const response = capture();
    let commandId: string | undefined;
    await expect.poll(async () => {
      const next = (await poll(connected, {focused_field: true, masked_capture: true})).json().command;
      commandId = next?.id;
      return next;
    }).toMatchObject({input: {action: 'capture'}, context_id: launch});
    await poll(connected, {result: {id: commandId, outcome: result}});
    return (await response).json().data;
  }
  const image = {status: 'image', masked: 1,
    image: {mime_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ', width: 1, height: 1}};
  expect(await captureExchange(image)).toEqual(image);
  // The image is a sensitive read of this share, like a text inspection; refusals and mismatches release nothing.
  expect(await logs()).toEqual({ [BROWSER_PAGE_ACTION]: 3, [BROWSER_INTERACTION_ACTION]: 10 });
  expect(await captureExchange({status: 'capture_refused', reason: 'tab_not_visible'}))
    .toEqual({status: 'capture_refused', reason: 'tab_not_visible'});
  expect(await captureExchange(outcome)).toEqual({status: 'unavailable'});
  expect(await logs()).toEqual({ [BROWSER_PAGE_ACTION]: 3, [BROWSER_INTERACTION_ACTION]: 10 });
  expect((await poll(connected, {select: true, capture: true})).statusCode).toBe(422);
  expect((await poll(connected, {select: true, masked_capture: true})).statusCode).toBe(422);
  // The Connectors page cannot request images.
  expect((await app.inject({ method: 'POST', url: connector + '/page', payload: { action: 'capture' } })).statusCode).toBe(422);

  if (boundary === 'replacement share') {
    ids.tab = randomUUID();
    expect((await poll(connected, {select: true, interactive: true})).statusCode).toBe(200);
    // This Run's matches belong to the earlier share; a later message continues on the new one.
    await refused(prepare, 'browser_interaction_other_share');
    const next = await manualRun(true);
    await exchangeRead(next);
    await exchangeInteraction({action: 'list_controls'}, controls, next);
    const title = {status: 'prepared', target: randomUUID()};
    await exchangeInteraction({action: 'prepare', kind: 'insert_text', label: 'Title'}, title, next);
    await exchangeInteraction({action: 'insert_text', target: title.target, text: 'SPA draft'}, {status: 'acted'}, next);
    await refused(prepare, 'browser_interaction_other_share');
    expect(await contentDecisionFromDb(db.pool, { userId: outsider, spaceId: ids.space }, 'run', next.run)).toBe('deny');
    return;
  }
  const read = inspect();
  const command = await commandFrom(connected, launch);
  const cursor = randomUUID();
  const firstPart = { ...outcome, page: { ...outcome.page, next_cursor: cursor } };
  await poll(connected, { result: { id: command, outcome: firstPart } });
  expect((await read).json().data).toEqual(firstPart);
  expect(await contentDecisionFromDb(db.pool, { userId: ids.admin, spaceId: ids.space }, 'run', run)).toBe('full');
  expect(await contentDecisionFromDb(db.pool, { userId: outsider, spaceId: ids.space }, 'run', run)).toBe('deny');
  const lateRead = inspect(cursor);
  const lateCommand = await commandFrom(connected, launch, cursor);
  await db.pool.query('UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1', [run, randomUUID()]);
  await poll(connected, { result: { id: lateCommand, outcome } });
  expect((await lateRead).json().data).toEqual({ status: 'disconnected' });
  expect((await inspect()).statusCode).toBe(404);
  expect((await interact(prepare)).statusCode).toBe(404);
  expect(await state()).toEqual({ paired: true, pairing: false, tab_origin: origin, share_id: expect.any(String) });
});
