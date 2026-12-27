import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { run, turn, work, workRun, page as attentionPage } from '../modules/agent_work/fixtures.test-support.ts'
import {workspaceChange} from '../modules/runs/workspaceFixtures.test-support.ts'

const space = 'space-recovery', now = '2026-11-05T21:00:00Z'
const project = { id: 'project-recovery', space_id: space, name: 'Recovery project', status: 'active', current_user_can_read: true, current_user_can_write: true, owner_user_id: 'user-recovery' }
const shots = process.env.RUNTIME_RECOVERY_SHOTS ?? '/tmp/rainver-acp-experience-shots'
const room = { id: 'room-recovery', space_id: space, project_id: project.id, project_folder_id: null, title: 'Recovery conversation', status: 'active', created_by_user_id: 'user-recovery', created_at: now, updated_at: now }
const session = { id: 'session-recovery', room_id: room.id, space_id: space, project_id: project.id, title: room.title, status: 'active', created_at: now, updated_at: now }
const failed = run({ id: 'run-recovery', space_id: space, agent_id: 'agent-recovery', session_id: session.id, run_type: 'conversation', status: 'failed',
  owner_user_id: 'user-recovery', instructed_by_user_id: 'user-recovery', runtime_key: 'claude_code',
  error_message: 'Claude Code ACP RPC failed: Failed to authenticate. OAuth token expired.',
  error_json: { error_code: 'runtime_auth_required', runtime_target: { host_id: 'desk', runtime_key: 'claude_code', installation: 'managed:0.101.0', backend_mode: 'runtime_native' },
    runtime_failure: { rpc_code: -32603, vendor_code: 'authentication_failed', category: 'auth', message: 'Failed to authenticate', occurred_at: now, resets_at: null, phase: 'prompt', phase_elapsed_ms: 1500 } } })
const agent = { id: failed.agent_id, space_id: space, name: 'Research assistant', status: 'active', agent_kind: 'custom', description: '', model: null }
const messages = [
  { id: 'question', session_id: session.id, space_id: space, role: 'user', sender_user_id: 'user-recovery', sender_agent_id: null, run_id: null, content: 'Please continue the investigation.', metadata_json: { run_ids: [failed.id] }, created_at: now },
  { id: 'reply', session_id: session.id, space_id: space, role: 'assistant', sender_user_id: null, sender_agent_id: agent.id, run_id: failed.id,
    // As the server stores it: the raw error is its record, never what the person reads.
    content: 'Room task failed (runtime_auth_required): ACP RPC -32603 OAuth token expired', metadata_json: { status: 'failed', error_code: 'runtime_auth_required', run_notice: 'failed' }, created_at: now },
]
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })
const definition = { runtime_key: 'claude_code', display_name: 'Claude Code', command: 'claude', capability_probe: 'claude', remote_eligible: true, reports_managed_cli_version: true, supports_runtime_native: true, supports_model_provider: false, provider_api: 'claude_compatible' }

async function fixtures(page, counts, recoveryRun = failed, liveParts = null) {
  let signedIn = false
  const runtimeKey = recoveryRun.runtime_key
  const adapter = runtimeKey === 'opencode'
    ? { ...definition, runtime_key: runtimeKey, display_name: 'OpenCode', command: 'opencode', capability_probe: 'opencode', reports_managed_cli_version: false, supports_model_provider: true, provider_api: 'openai_compatible' }
    : definition
  if (recoveryRun.status === 'running' || recoveryRun.status === 'waiting_for_dependency') await page.addInitScript(({ id, live }) => {
    const originalFetch = window.fetch.bind(window)
    window.fetch = (resource, options) => {
      const url = typeof resource === 'string' ? resource : resource.url ?? String(resource)
      if (new URL(url, location.origin).pathname !== `/api/v1/runs/${id}/turn/stream`) return originalFetch(resource, options)
      const signal = options?.signal
      let abort
      const stream = new ReadableStream({
        start(controller) {
          window.__recoveryTurnFrame = frame => controller.enqueue(new TextEncoder().encode(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`))
          controller.enqueue(new TextEncoder().encode(`event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn: live })}\n\n`))
          abort = () => controller.error(new DOMException('Aborted', 'AbortError'))
          if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
        },
        cancel() { signal?.removeEventListener('abort', abort) },
      })
      return Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))
    }
  }, { id: failed.id, live: turn({ run_id: failed.id, state: 'working', source: 'host_thread_events', parts: liveParts ?? [
    { type: 'diagnostic', index: 0, error_code: 'runtime_compacted', level: 'info', text: 'native context compacted' },
    { type: 'diagnostic', index: 1, error_code: 'runtime_subagent_running', level: 'info', text: 'Check cancellation' },
    { type: 'text', index: 2, text: 'Checking the cancellation path and usage reports.' },
  ] }) })
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
    let data
    // Reading the attention stream acknowledges its UI view independently of recovery.
    if (path === '/me/agent-attention/views' && route.request().method() === 'POST') {
      return route.fulfill({ json: { read_count: 0, read_states: [] } })
    }
    if (route.request().method() !== 'GET') { counts.writes++; counts.writePaths?.push(path) }
    if (path === '/me') data = { id: 'user-recovery', name: 'Recovery tester', email: 'recovery@example.test', default_space_id: space, instance_role: 'admin', is_instance_admin: true }
    else if (path === '/me/spaces') data = [{ id: space, name: 'Recovery Space', type: 'personal', role: 'owner' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/projects') data = pageOf([project])
    else if (path === `/projects/${project.id}`) data = project
    else if (path === `/projects/${project.id}/overview`) data = { project, brief: null, attention: [] }
    else if (path === '/rooms') data = pageOf([room])
    else if (path === '/rooms/pending-approvals') data = pageOf([])
    else if (path === `/rooms/${room.id}`) data = { room, viewer_can_write: true, other_member_names: [], agent_count: 1, agent_members: [{ agent_id: agent.id, agent_name: agent.name, status: 'active' }], user_members: [] }
    else if (path === `/rooms/${room.id}/conversations`) data = pageOf([session])
    else if (path === `/rooms/${room.id}/agent-candidates`) data = { agents: [], presets: [], total: 0, limit: 100, offset: 0 }
    else if (path === `/rooms/${room.id}/invitations`) data = pageOf([])
    // The server saves a reply only when its turn settles, so a running one has none yet.
    else if (path.endsWith('/messages')) data = { ...pageOf(liveParts || recoveryRun.status === 'running' ? messages.filter(message => message.role !== 'assistant') : messages), queued: [] }
    else if (path === `/sessions/${session.id}`) data = session
    // Conversation pending work is read through the session projection, one entry per batch with its Run.
    else if (path === `/sessions/${session.id}/workspace-changes`) data = {
      items: (recoveryRun.workspace_changes ?? []).map(change => ({ change, run: { id: recoveryRun.id, status: recoveryRun.status, agent_id: recoveryRun.agent_id } })),
      next_cursor: null,
    }
    else if (path === `/sessions/${session.id}/execution-context`) data = {
      summary: { session_id: session.id, state: 'initialized', host: null, runtime: null, runtimes: [], primary: null,
        attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: true, blocked_reason: null },
      available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
    }
    else if (path === `/runtime-context/room-conversations/${session.id}/retrieval`) data = {
      work_context_scope_id: null, enabled: false, preferred_domains: [], setup_version: null,
    }
    else if (path === '/personal-memory-grants') data = []
    else if (path === '/queries/agent_data_read.list') data = { status: 'succeeded', data: { items: [], has_more: false } }
    else if (path === '/queries/plugin_data_grant.list') data = { status: 'succeeded', data: { items: [], consentable: [] } }
    else if (path === '/agents') data = [agent]
    else if (path === `/agents/${agent.id}`) data = agent
    else if (path.endsWith('/members')) data = [{ agent_id: agent.id, agent_name: agent.name, status: 'active' }]
    else if (path.endsWith('/quota')) data = { warn_pct: 80, logins: [], holds: [] }
    // An old link to one execution leads to the conversation that owns its work.
    else if (path === '/me/agent-attention/item') data = ownedWork(new URL(route.request().url()).searchParams.get('source_id'))
    else if (path === '/me/agent-attention/conversation') data = { space_id: space, session_id: session.id, reasons: [], task_ids: [], runs: [workRun({ run_id: failed.id, agent_name: agent.name, session_id: session.id, room_id: room.id })], next_cursor: null }
    else if (path === `/runs/${failed.id}`) data = recoveryRun
    else if (path === `/runs/${failed.id}/turn/stream`) {
      const live = turn({ run_id: failed.id, state: recoveryRun.status === 'running' ? 'working' : 'error', source: 'host_thread_events', parts: liveParts ?? [
        { type: 'diagnostic', index: 0, error_code: 'runtime_compacted', level: 'info', text: 'native context compacted' },
        { type: 'diagnostic', index: 1, error_code: 'runtime_subagent_running', level: 'info', text: 'Check cancellation' },
        { type: 'text', index: 2, text: 'Checking the cancellation path and usage reports.' },
      ] })
      return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: `event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn: live })}\n\n` })
    }
    // One keyed core command persists the input; its delivery state is then read for that message.
    else if (path === '/actions/run.live_input.submit') {
      const { run_id: runId, ...input } = route.request().postDataJSON()
      counts.input = input
      data = { status: 'succeeded', data: { id: '30000000-0000-4000-8000-000000000091', space_id: space, run_id: runId, message_id: '30000000-0000-4000-8000-000000000091', binding_id: input.binding_id } }
    }
    else if (path === `/runs/${failed.id}/live-input`) {
      data = new URL(route.request().url()).searchParams.get('message_id')
        ? { available: recoveryRun.status === 'running', binding_id: '30000000-0000-4000-8000-000000000093', delivery_state: 'injected' }
        : { available: recoveryRun.status === 'running', binding_id: '30000000-0000-4000-8000-000000000093' }
    }
    else if (path === `/runs/${failed.id}/turn`) data = recoveryRun.status === 'running'
      ? turn({ run_id: failed.id, state: 'working', source: 'host_thread_events', parts: liveParts ?? [
          { type: 'diagnostic', index: 0, error_code: 'runtime_compacted', level: 'info', text: 'native context compacted' },
          { type: 'diagnostic', index: 1, error_code: 'runtime_subagent_running', level: 'info', text: 'Check cancellation' },
          { type: 'text', index: 2, text: 'Checking the cancellation path and usage reports.' },
        ] })
      : turn({ run_id: failed.id, state: 'failed', source: 'host_thread_events', parts: [{ type: 'diagnostic', index: 0, level: 'error', error_code: failed.error_json.error_code, text: failed.error_message }] })
    else if (path === `/runs/${failed.id}/attempts`) data = { attempts: [], supervisor_decisions: [] }
    else if (path === `/runs/${failed.id}/io`) data = { schema_version: 'run_io.v1', run_id: failed.id, input: {}, output: null, events: [], artifact_refs: [] }
    else if (/\/runs\/[^/]+\/(evaluations|verifications|finalizations|authorization-requests)$/.test(path)) data = []
    else if (/\/runs\/[^/]+\/(activities|artifacts|proposals)$/.test(path)) data = pageOf([])
    else if (path === '/hosts') data = { items: [{ id: 'desk', name: 'Desk workstation', kind: 'remote', status: 'online', owner_user_id: 'user-recovery', machine_id: 'm-desk', machine_name: 'Desk', platform: 'linux', arch: 'x64', daemon_version: '0.4.7', last_heartbeat_at: now,
      capabilities_json: { runtimes: [adapter.command], versions: {}, installations: { [runtimeKey]: runtimeKey === 'opencode' ? [
        { id: 'own', version: '1.0.0', logged_in: false, options: { config_options: [] } },
      ] : [
        { id: 'own', version: '2.1.232', logged_in: true, options: { config_options: [], cli_login_available: true } },
        { id: 'managed:0.101.0', version: '0.101.0', runtime_version: '2.1.232', logged_in: signedIn, options: { config_options: [], cli_login_available: true } },
      ] } } }] }
    else if (path === `/content-access/run/${failed.id}`) data = { resource_type: 'run', resource_id: failed.id, space_id: space, owner_user_id: 'user-recovery', visibility: 'private', access_level: 'full', project_id: project.id, project_folder_id: 'folder-recovery', grants: [] }
    else if (path === '/hosts/runtime-definitions') data = { items: [adapter] }
    else if (path === '/hosts/execution-targets') data = { targets: [] }
    else if (/^\/hosts\/[^/]+\/(usage|tool-operations)$/.test(path)) data = { items: [] }
    else if (path.endsWith('/login/stream')) {
      counts.logins++; signedIn = true
      return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: `data: ${JSON.stringify({ type: 'output', data: 'Offline fixture: login completed.\r\n' })}\n\ndata: ${JSON.stringify({ type: 'exit', exit_code: 0, logged_in: true })}\n\n` })
    }
    else if (path === '/acp-agents' || path === '/acp-agents/registry') data = { items: [] }
    else if (path === '/me/agent-attention/snapshot') data = { type: 'attention.snapshot', seq: 1, version: 'recovery', unread_count: 0, page: { items: [], total: 0, limit: 100, offset: 0 }, notices: [] }
    else if (path === '/me/agent-attention/stream') return route.fulfill({ status: 503, body: '' })
    else return route.fulfill({ status: 404, json: { detail: `Unavailable in recovery fixture: ${path}` } })
    return route.fulfill({ json: data })
  })
}

// A follow-up is one keyed Room command; the client then reads its turn back from the conversation page.
const sentFollowUp = { id: 'continued', session_id: session.id, space_id: space, role: 'user', sender_user_id: 'user-recovery', sender_agent_id: null, run_id: null, content: '', metadata_json: {}, created_at: now }
function fulfillRoomSend(route, path, commands) {
  if (path === '/actions/room.message.send') {
    commands.push({ path, input: route.request().postDataJSON(), key: route.request().headers()['idempotency-key'] })
    return route.fulfill({ json: { status: 'succeeded', data: { id: sentFollowUp.id, space_id: space, room_id: room.id, session_id: session.id, message_id: sentFollowUp.id, task_group_ids: ['group-continued'], run_ids: ['run-continued'] } } })
  }
  if (path.endsWith('/messages') && new URL(route.request().url()).searchParams.get('message_id') === sentFollowUp.id)
    return route.fulfill({ json: { ...pageOf([sentFollowUp]), conversation: session, queued: [] } })
  return null
}
const followedUpInOriginal = commands => commands.every(c => c.key && c.input.room_id === room.id && c.input.session_id === session.id && c.input.recipient_segments[0].recipient_agent_ids[0] === agent.id)

// A conversation shows a turn's workspace batches in one default-collapsed line; open it as a person does.
function ownedWork(runId) {
  return work({ title: session.title, space_id: space, project_id: project.id, identity: { kind: 'session', source_id: session.id }, read_states: [],
    runs: [workRun({ run_id: runId, session_id: session.id, room_id: room.id })],
    operations: [{ kind: 'open_session', space_id: space, session_id: session.id, room_id: room.id, agent_id: agent.id }] })
}

/** Follows an old execution link; it must land in the owning conversation, never on a page of its own. */
async function openLegacyLink(page, runId) {
  await page.goto(`${baseUrl}/spaces/${space}/runs/${runId}`)
  await page.waitForURL(url => !url.pathname.includes('/runs/') && url.searchParams.get('conversation') === session.id)
}

async function openTurnChanges(page) {
  const summary = page.getByTestId('turn-workspace-summary').first()
  await summary.waitFor()
  if (!await summary.evaluate(element => element.open)) await summary.locator('summary').first().click()
  return summary
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`live prose stays visible with collapsed tools: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => {
      localStorage.setItem('rainver:locale', locale)
      localStorage.setItem('rainver:theme', theme)
    }, { locale, theme })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    try {
      const tool = (index, name) => ({ type: 'tool_call', index, call_id: `c${index}`, name, kind: 'read', status: 'succeeded', input: null, output: 'Tool details stay collapsed.' })
      await fixtures(page, { writes: 0, logins: 0 }, { ...failed, status: 'running', ended_at: null, error_message: null, error_json: null }, [
        { type: 'text', index: 0, text: 'Inspecting the conversation.' },
        tool(1, 'read_file'), tool(2, 'search_code'),
        { type: 'text', index: 3, text: 'Checking how messages are displayed.' },
        tool(4, 'run_checks'),
      ])
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      await page.getByText('Inspecting the conversation.', { exact: true }).waitFor()
      await page.getByText('Checking how messages are displayed.', { exact: true }).waitFor()
      assert.equal(await page.getByText('Tool details stay collapsed.', { exact: true }).count(), 0)
      assert.equal(await page.getByText('read_file', { exact: true }).count(), 0)
      // A closed group says how its tools ended; their names are inside.
      const group = page.getByRole('button', { name: locale === 'en' ? /Tools.*2 completed/ : /工具.*2.*完成/ })
      assert.equal(await group.getAttribute('aria-expanded'), 'false')
      await capture(page, `live-prose-${locale}-${theme}-${width}`)
      await group.focus()
      await page.keyboard.press('Enter')
      await page.getByText('read_file', { exact: true }).waitFor()
      await page.getByText('Inspecting the conversation.', { exact: true }).waitFor()
      assert.equal(await page.getByText('Tool details stay collapsed.', { exact: true }).count(), 0)
      await page.getByRole('button', { name: /read_file/ }).click()
      await page.getByText('Tool details stay collapsed.', { exact: true }).waitFor()
      await capture(page, `live-prose-expanded-${locale}-${theme}-${width}`)
      const finalText = 'Final conversation conclusion.'
      await page.route('**/api/v1/**/messages*', route => route.fulfill({ json: {
        ...pageOf(messages.map(message => message.role === 'assistant' ? { ...message, content: finalText } : message)), queued: [],
      } }))
      await page.route(`**/api/v1/runs/${failed.id}`, route => route.fulfill({ json: { ...failed, status: 'succeeded', error_message: null, error_json: null } }))
      await page.evaluate(({ id, finalText }) => {
        window.__recoveryTurnFrame({ type: 'turn.part_appended', run_id: id, cursor: 6, part: { type: 'text', index: 5, text: finalText } })
        window.__recoveryTurnFrame({ type: 'turn.state_changed', run_id: id, state: 'done', blocked_on: null })
      }, { id: failed.id, finalText })
      await page.getByText(finalText, { exact: true }).waitFor()
      assert.equal(await page.getByText('Inspecting the conversation.', { exact: true }).count(), 0)
      assert.equal(await page.getByText('Checking how messages are displayed.', { exact: true }).count(), 0)
      assert.equal(await page.getByText('Tool details stay collapsed.', { exact: true }).count(), 0)
      const history = page.getByRole('button', { name: locale === 'en' ? /show work/ : /显示过程/ })
      assert.equal(await history.getAttribute('aria-expanded'), 'false')
      await page.getByText(finalText, { exact: true }).scrollIntoViewIfNeeded()
      await capture(page, `live-prose-completed-${locale}-${theme}-${width}`)
      await history.click()
      await page.getByText('Inspecting the conversation.', { exact: true }).waitFor()
      await page.getByText('Checking how messages are displayed.', { exact: true }).waitFor()
      assert.equal(await page.getByText(finalText, { exact: true }).count(), 1)
    } finally { await context.close() }
  })
}

for(const locale of ['en','zh-CN'])for(const width of [390,1280]){
 test(`final reply folds buffered progress: ${locale}/${width}`,async()=>{
  const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'});
  await context.addInitScript(locale=>localStorage.setItem('rainver:locale',locale),locale);
  const page=await context.newPage();page.setDefaultTimeout(10000);
  const finalText='Only the final answer.',progress='Checking the earlier changes.';
  const source={...failed,status:'succeeded',error_message:null,error_json:null};
  try{
   await fixtures(page,{writes:0,logins:0},source);
   await page.route('**/api/v1/**/messages*',route=>route.fulfill({json:{...pageOf(messages.map(m=>m.role==='assistant'?{...m,content:finalText}:m)),queued:[]}}));
   await page.route(`**/api/v1/runs/${failed.id}/turn`,route=>route.fulfill({json:turn({run_id:failed.id,state:'done',source:'host_thread_events',parts:[
    {type:'text',index:0,text:progress},{type:'text',index:1,text:finalText},
   ]})}));
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`);
   await page.getByText(finalText,{exact:true}).waitFor();
   assert.equal(await page.getByText(progress,{exact:true}).count(),0);
   await page.getByRole('button',{name:locale==='en'?/show work/:/显示过程/}).click();
   await page.getByText(progress,{exact:true}).waitFor();
   assert.equal(await page.getByText(finalText,{exact:true}).count(),1);
   await capture(page,`final-reply-${locale}-${width}`);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  }finally{await context.close()}
 });
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`subscription warning shows its reading time and hides for this person only: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => {
      localStorage.setItem('rainver:locale', locale)
      localStorage.setItem('rainver:theme', theme)
    }, { locale, theme })
    const page = await context.newPage(), counts = { writes: 0, logins: 0, writePaths: [] }
    page.setDefaultTimeout(10000)
    try {
      await fixtures(page, counts, { ...failed, status: 'succeeded', error_message: null, error_json: null })
      const resets = new Date(Date.now() + 2 * 3600_000).toISOString()
      await page.route(`**/api/v1/rooms/${room.id}`, route=>route.fulfill({json:{room,viewer_can_write:true,other_member_names:[],agent_count:1,agent_members:[{agent_id:agent.id,agent_name:agent.name,status:'active',role:'manager'}],user_members:[]}}))
      await page.route('**/agents/*/conversation-backends*', route => route.fulfill({ json: { options: [], binding: null } }))
      let quotaReads = 0
      await page.route('**/api/v1/rooms/*/conversations/*/quota', route => {
        quotaReads++
        return route.fulfill({ json: { warn_pct: 70, reserve_pct: 90, logins: [
          { account_label: 'Claude Code · Desk workstation', login_key: 'desk-claude', pool_key:'claude-pool', agent_ids:[agent.id], display_windows:[{id:'five_hour',label:'Session',group:'account',utilization:78,resets:resets,checked_at:new Date().toISOString()},{id:'seven_day',label:'Weekly',group:'account',utilization:62,resets:resets,checked_at:new Date().toISOString()}], windows:[{kind:'session',utilization:78,resets_at:resets,checked_at:new Date().toISOString()},{kind:'week',utilization:62,resets_at:resets,checked_at:new Date().toISOString()}], window: { kind: 'session', utilization: 78, resets_at: resets }, checked_at: new Date(Date.now() - 4 * 60_000).toISOString() },
          { account_label: 'Codex CLI · Desk workstation (managed:0.101.0)', login_key: 'desk-codex', window: { kind: 'week', utilization: 84, resets_at: null }, checked_at: new Date(Date.now() - 52 * 60_000).toISOString() },
          {account_label:'Antigravity · Desk workstation',login_key:'desk-agy',pool_key:'agy-pool',agent_ids:[],window:null,checked_at:new Date().toISOString(),display_windows:[
            {id:'gemini-weekly',label:'Gemini · Weekly',group:'native',utilization:42,resets:resets,checked_at:new Date().toISOString()},
            {id:'3p-weekly',label:'Claude / GPT · Weekly',group:'third_party',utilization:91,resets:resets,checked_at:new Date().toISOString()},
          ]},
          ...Array.from({length:5},(_,index)=>({account_label:`Additional account ${index+1}`,login_key:`extra-${index}`,agent_ids:[],window:{kind:'week',utilization:20+index,resets_at:null},checked_at:new Date().toISOString()})),
        ], holds: [{ account_label: 'Claude Code · Desk workstation', window: 'session', resets_at: resets, run_ids: [failed.id], can_continue: true }] } })
      })
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const line = page.getByTestId('conversation-quota-line')
      await line.waitFor()
      await page.getByText(locale === 'en' ? /may be out of date/ : /可能已过时/).waitFor()
      const hide = page.getByRole('button', { name: locale === 'en' ? 'Hide usage warning' : '隐藏额度提醒' })
      const composer = page.getByRole('textbox').last()
      await composer.waitFor()
      await capture(page, `quota-line-${locale}-${theme}-${width}`)
      await line.screenshot({ path: `${shots}/quota-line-crop-${locale}-${theme}-${width}.png` })
      const lineBox = await line.boundingBox(), hideBox = await hide.boundingBox()
      assert.ok(hideBox && lineBox && hideBox.x + hideBox.width <= lineBox.x + lineBox.width + 1, 'close button stays inside the line')
      // Opening the conversation independently acknowledges Agent Work attention.
      const unrelatedAttentionWrite='/me/agent-attention/views'
      const writesBefore = counts.writePaths.filter(path=>path!==unrelatedAttentionWrite).length
      await hide.focus()
      await page.keyboard.press('Enter')
      assert.equal(await page.getByTestId('conversation-quota-login').count(), 0)
      // Held turns and their recovery entry stay; hiding is display-only and writes nothing.
      await page.getByRole('button', { name: locale === 'en' ? 'continue anyway' : '仍然继续' }).waitFor()
      assert.equal(counts.writePaths.filter(path=>path!==unrelatedAttentionWrite).length, writesBefore, counts.writePaths.join(','))
      assert.ok(!counts.writePaths.some(path => path.includes('quota')), counts.writePaths.join(','))
      await capture(page, `quota-line-dismissed-${locale}-${theme}-${width}`)
      const usage=page.getByRole('button',{name:locale==='en'?/^Usage:/ : /^用量:/})
      await usage.scrollIntoViewIfNeeded()
      assert.ok(!/Usage|用量/.test(await usage.innerText()), 'the compact trigger has no visible Usage label')
      await capture(page, `usage-entry-${locale}-${theme}-${width}`)
      await usage.click()
      const usagePanel=page.getByRole('dialog',{name:locale==='en'?'Usage':'用量'})
      await usagePanel.waitFor()
      await page.waitForTimeout(300)
      await usagePanel.getByText(locale==='en'?'62% used':'已用 62%').waitFor()
      const short=locale==='en'?'Short':'短期',weekly=locale==='en'?'Weekly':'每周'
      await usagePanel.getByText(short,{exact:true}).first().waitFor()
      assert.equal(await usagePanel.getByText('Session',{exact:true}).count(),0)
      const scrollMetrics=await usagePanel.getByText('Antigravity · Desk workstation',{exact:true}).locator('xpath=ancestor::*[contains(@class,"overflow-y-auto")][1]')
        .evaluate(el=>({height:el.getBoundingClientRect().height,viewport:innerHeight}))
      assert.ok(scrollMetrics.height<=scrollMetrics.viewport*0.5+1,`accounts have a bounded internal scroller: ${JSON.stringify(scrollMetrics)}`)
      assert.equal(await usagePanel.getByRole('region',{name:'Codex CLI · Desk workstation (managed:0.101.0)',exact:true}).getByText(short,{exact:true}).count(),0)
      // Each allowance has its line; the nearly used-up one needs no click.
      const allowance=name=>usagePanel.getByText(name,{exact:true}).locator('..')
      await allowance('Gemini').getByText(weekly,{exact:true}).waitFor()
      await allowance('Claude / GPT').getByText(weekly,{exact:true}).waitFor()
      await allowance('Claude / GPT').getByText('91%',{exact:true}).scrollIntoViewIfNeeded()

      await page.screenshot({path:`${shots}/usage-rings-${locale}-${theme}-${width}.png`})
      assert.ok(await usagePanel.evaluate(el=>el.getBoundingClientRect().left>=-1&&el.getBoundingClientRect().right<=innerWidth+1&&el.getBoundingClientRect().bottom<=innerHeight+1))
      await page.keyboard.press('Escape')
      await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')?.match(/^(Usage|用量):/))
      assert.ok(await usage.evaluate(el=>document.activeElement===el), 'focus returns to Usage')
      const before = quotaReads
      await page.reload()
      await line.waitFor()
      assert.ok(quotaReads > before)
      assert.equal(await page.getByTestId('conversation-quota-login').count(), 0, 'an ordinary reload keeps the dismissal')
    } finally { await context.close() }
  })
}

for (const scenario of ['provider-auth', 'timeout', 'configuration']) for (const locale of ['en', 'zh-CN']) {
  test(`non-login recovery keeps its diagnosis through navigation: ${scenario}/${locale}`, async () => {
    const width = locale === 'en' ? 390 : 1280
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(locale => localStorage.setItem('rainver:locale', locale), locale)
    const page = await context.newPage(), counts = { writes: 0, logins: 0 }, errors = []
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    const provider = scenario === 'provider-auth'
    const recoveryRun = { ...failed, runtime_key: provider ? 'opencode' : failed.runtime_key,
      error_message: provider ? 'Provider authentication failed' : scenario === 'timeout' ? 'Request timed out' : 'Model does not exist',
      error_json: { ...failed.error_json,
        error_code: provider ? 'runtime_auth_required' : scenario === 'timeout' ? 'runtime_timeout' : 'runtime_nonzero_exit',
        runtime_target: { ...failed.error_json.runtime_target, ...(provider ? { runtime_key: 'opencode', installation: 'own', backend_mode: 'model_provider' } : {}) },
        runtime_failure: { ...failed.error_json.runtime_failure, category: provider ? 'auth' : scenario === 'timeout' ? 'unknown' : 'configuration', vendor_code: null },
      } }
    const cause = {
      'provider-auth': locale === 'en' ? 'The model provider rejected authentication' : '模型服务商拒绝了认证',
      timeout: locale === 'en' ? 'The execution reached its time limit' : '执行达到时间限制',
      configuration: locale === 'en' ? 'The runtime could not accept this configuration' : '运行时无法接受当前配置',
    }[scenario]
    try {
      await fixtures(page, counts, recoveryRun)
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      if (locale === 'zh-CN') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const notice = page.getByTestId(`runtime-failure-${failed.id}`).first()
      await notice.getByText(cause, { exact: true }).waitFor()
      assert.equal(await notice.getByRole('link', { name: /Go to login|去登录/ }).count(), 0)
      await page.getByTestId(`conversation-run-controls-${failed.id}`).evaluate(element => element.scrollIntoView({ block: 'center' }))
      await capture(page, `${scenario}-entry-${locale}-${width}`)
      await notice.getByRole('link', { name: locale === 'en' ? 'View execution Host' : '查看执行机' }).click()
      await page.locator('[data-recovery-target="true"]').waitFor()
      const banner = page.getByRole('status').filter({ hasText: locale === 'en' ? 'Recovery target:' : '已定位恢复目标：' })
      assert.match(await banner.textContent(), locale === 'en' ? /follow the original failure guidance/ : /以原请求的失败指引为准/)
      await capture(page, `${scenario}-destination-${locale}-${width}`)
      await page.goBack()
      await notice.getByText(cause, { exact: true }).waitFor()
      await notice.getByRole('button', { name: locale === 'en' ? 'Refresh Host status' : '刷新执行机状态' }).click()
      await notice.getByRole('status').filter({ hasText: provider
        ? locale === 'en' ? 'does not verify its credentials' : '不能验证服务商凭据'
        : locale === 'en' ? 'reports this copy as signed out' : '上报这份安装尚未登录' }).waitFor()
      assert.deepEqual(counts, { writes: 0, logins: 0 })
      assert.deepEqual(errors, [])
    } finally { await context.close() }
  })
}

for (const [locale, width] of [['en', 1280], ['zh-CN', 390]]) {
  test(`verification failure preserves reply · ${locale} · ${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(locale => localStorage.setItem('rainver:locale', locale), locale)
    const page = await context.newPage(), counts = { writes: 0, logins: 0, writePaths: [] }, errors = []
    page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message))
    const answer = locale === 'en' ? 'The investigation is complete and the changes are preserved.' : '调查已经完成，修改已经保留。'
    const note = locale === 'en' ? 'Run verification did not pass: the check could not start.' : '本轮校验未通过：检查未能启动。'
    const content = `${answer}\n\n${note}`
    try {
      await fixtures(page, counts, { ...failed, error_message: 'test checks could not run', error_json: { error_code: 'verification_failed' }, output_json: { schema_version: 'run_output.v1', status: 'failed', summary: answer, result: {}, output_manifest: [] } })
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf(messages.map(message => message.role === 'assistant' ? { ...message, content, metadata_json: { status: 'failed', error_code: 'verification_failed' } } : message)), queued: [] } })
        const saved = turn({ run_id: failed.id, state: 'error', source: 'host_thread_events', parts: [{ type: 'text', index: 0, text: answer }] })
        if (path === `/runs/${failed.id}/turn`) return route.fulfill({ json: saved })
        if (path === `/runs/${failed.id}/turn/stream`) return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: `event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn: saved })}\n\n` })
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      await page.getByText(answer, { exact: true }).waitFor()
      await page.getByText(note, { exact: true }).waitFor()
      assert.equal(await page.getByText('Room task failed', { exact: false }).count(), 0)
      assert.deepEqual(counts.writePaths.filter(path => path !== '/me/agent-attention/views'), [])
      assert.equal(counts.logins, 0); assert.deepEqual(errors, [])
      await capture(page, `verification-reply-${locale}-${width}`)
    } finally { await context.close() }
  })
}

let server, browser, baseUrl = process.env.LAYOUT_BASE_URL
before(async () => {
  await mkdir(shots, { recursive: true })
  if (!baseUrl) { server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } }); baseUrl = `http://127.0.0.1:${server.httpServer.address().port}` }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })
async function capture(page, path) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.deepEqual(await page.getByText('Unavailable in recovery fixture:', { exact: false }).allTextContents(), [], 'No fixture API errors on the visible surface')
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }))
  assert.ok(size.content <= size.width + 1, JSON.stringify(size))
  await page.screenshot({ path: `${shots}/${path}.png`, fullPage: true })
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 390]]) {
  test(`parked Room turn keeps earlier work expandable: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(([language, appearance]) => {
      localStorage.setItem('rainver:locale', language)
      localStorage.setItem('rainver:theme', appearance)
    }, [locale, theme])
    const page = await context.newPage()
    try {
      const earlier = 'The cancellation path is intact. I asked a reviewer to check usage.'
      await fixtures(page, { writes: 0, logins: 0, writePaths: [] }, {
        ...failed, status: 'waiting_for_dependency', ended_at: null, error_message: null, error_json: null,
      }, [{ type: 'text', index: 0, text: earlier }])
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const parent = page.getByTestId(`turn-${failed.id}`)
      const disclosure = parent.getByText(locale === 'en' ? 'Work before waiting' : '等待前的工作', { exact: true })
      const note = parent.getByText(earlier, { exact: true })
      await disclosure.waitFor()
      await parent.getByText(locale === 'en' ? 'Waiting for other Agents…' : '等待其他 Agent 返回…', { exact: true }).waitFor()
      assert.equal(await note.isVisible(), false)
      await capture(page, `parked-collapsed-${locale}-${theme}-${width}`)
      await disclosure.focus()
      await page.keyboard.press('Enter')
      await note.waitFor()
      assert.equal(await parent.getByText(locale === 'en' ? 'Working…' : '处理中…', { exact: true }).count(), 0)
      await capture(page, `parked-expanded-${locale}-${theme}-${width}`)
      await disclosure.click()
      assert.equal(await note.isVisible(), false)
    } finally { await context.close() }
  })
}

for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280]){
 test(`workspace continuation and retained actions: ${locale}/${theme}/${width}`,async()=>{
  const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'})
  await context.addInitScript(locale=>localStorage.setItem('rainver:locale',locale),locale)
  const page=await context.newPage(),counts={writes:0,logins:0,writePaths:[]},errors=[]
  page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message))
  try{
   await fixtures(page,counts,{...failed,contract_snapshot_json:{execution_workspace_version:1},
    error_message:'workspace_permission_violation_needs_review',error_json:{error_code:'execution_workspace_unavailable'},
    workspace_changes:[
     workspaceChange({workspace_id:'fresh',change_set_id:'fresh-change',generation:2,source_commit:null,integration_detail:{continuation_from_workspace_id:'retained'}}),
     workspaceChange({workspace_id:'retained',change_set_id:'retained-change',state:'blocked',workspace_state:'blocked',source_commit:null,integration_detail:{checkpoint_blocked:true}}),
    ]})
   const continuation=locale==='en'?'This turn uses a fresh workspace. Earlier changes are preserved separately.':'本轮使用新工作区继续，之前的修改单独保留。'
   const keep=locale==='en'?'Keep without merging':'保留成果，不合并'
   for(const [surface,path] of [['conversation',`/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`],['legacy',null]]){
    if(surface==='legacy')await openLegacyLink(page,failed.id)
    else await page.goto(`${baseUrl}/spaces/${space}${path}`)
    if(theme==='light')await page.evaluate(()=>document.documentElement.classList.add('theme-light'))
    const card=await openTurnChanges(page)
    await card.getByText(continuation,{exact:true}).waitFor()
    await card.scrollIntoViewIfNeeded()
    assert.equal(await card.getByRole('button',{name:keep,exact:true}).count(),0)
    await capture(page,`workspace-${surface}-${locale}-${theme}-${width}`)
    // Closure is available with the work's outputs, outside the turn summary.
    await page.getByRole('button',{name:locale==='en'?'Outputs and options':'成果与选项',exact:true}).click()
    const retained=page.locator('[data-results-drawer]').getByTestId('workspace-change-retained-change')
    assert.equal(await retained.getByRole('button',{name:keep,exact:true}).isEnabled(),true)
   }
   assert.deepEqual(counts.writePaths.filter(path=>path!=='/me/agent-attention/views'),[])
   assert.deepEqual(errors,[])
  }finally{await context.close()}
 })
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`recovery entry, exact login destination and return: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(locale => localStorage.setItem('rainver:locale', locale), locale)
    const page = await context.newPage(), counts = { writes: 0, logins: 0, writePaths: [] }, errors = []
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await fixtures(page, counts)
    const loginLabel = locale === 'en' ? 'Go to login' : '去登录'
    try {
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const notice = page.getByTestId(`runtime-failure-${failed.id}`).first()
      await notice.waitFor()
      const retry = page.getByTestId(`conversation-run-controls-${failed.id}`).getByRole('button', { name: /Retry|重试/ }).first()
      await retry.waitFor()
      assert.equal(await retry.isEnabled(), true, 'The existing retry remains available next to recovery guidance')
      await notice.scrollIntoViewIfNeeded()
      await page.getByTestId(`conversation-run-controls-${failed.id}`).evaluate(element => element.scrollIntoView({ block: 'center' }))
      assert.equal(counts.logins, 0)
      await capture(page, `conversation-${locale}-${theme}-${width}`)
      await page.getByText(locale === 'en' ? /needs to sign in again/ : /需要重新登录/).first().waitFor()
      assert.equal(await page.getByText(/Room task failed|runtime_auth_required|RPC -32603/).count(), 0)
      // The notice is the server's record: only what the person said can be picked to carry elsewhere.
      const pick = locale === 'en' ? 'Pick this message' : '选择这条消息'
      assert.equal(await page.locator('[data-message-id="question"]').getByLabel(pick, { exact: true }).count(), 1)
      assert.equal(await page.locator('[data-message-id="reply"]').getByLabel(pick, { exact: true }).count(), 0)
      await page.locator('[data-message-id="question"]').getByLabel(pick, { exact: true }).check()
      await capture(page, `pick-${locale}-${theme}-${width}`)
      await page.locator('[data-message-id="question"]').getByLabel(pick, { exact: true }).uncheck()
      // A failed request that left no file still offers its options here.
      await page.getByRole('button', { name: locale === 'en' ? 'Outputs and options' : '成果与选项', exact: true }).click()
      const drawer = page.locator('[data-results-drawer]')
      await drawer.locator('summary').click()
      await drawer.getByText(locale === 'en' ? 'You can save this work as a workflow once it finishes successfully.' : '工作成功完成后，可以把它保存为工作流。').waitFor()
      await drawer.getByRole('button', { name: locale === 'en' ? 'Access' : '访问权限', exact: true }).waitFor()
      await capture(page, `options-${locale}-${theme}-${width}`)
      await drawer.getByRole('button', { name: locale === 'en' ? 'Access' : '访问权限', exact: true }).click()
      const access = page.getByRole('dialog', { name: locale === 'en' ? 'Content access' : '内容访问权限', exact: true })
      const folderScope = access.getByText(locale === 'en' ? 'Project Folder' : '项目文件夹', { exact: true })
      await folderScope.waitFor()
      await folderScope.scrollIntoViewIfNeeded()
      assert.doesNotMatch(await access.innerText(), /folder-recovery|project-recovery/)
      await capture(page, `access-${locale}-${theme}-${width}`)
      await page.keyboard.press('Escape')
      await access.waitFor({ state: 'detached' })
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'detached' })
      await notice.getByRole('link', { name: loginLabel }).focus()
      await page.keyboard.press('Enter')
      await page.locator('[data-recovery-target="true"]').waitFor()
      const target = page.locator('[data-recovery-target="true"]')
      assert.equal(await target.getAttribute('data-runtime-installation'), 'managed:0.101.0')
      assert.equal(counts.logins, 0)
      await capture(page, `destination-${locale}-${theme}-${width}`)
      await target.getByRole('button', { name: /^Log in managed/ }).click()
      await page.getByTestId('runtime-login-terminal').getByText(locale === 'en' ? 'Logged in.' : '已登录。', { exact: true }).waitFor()
      assert.equal(counts.logins, 1)
      await page.goBack()
      await notice.waitFor()
      await notice.getByRole('button', { name: locale === 'en' ? 'Refresh Host status' : '刷新执行机状态' }).click()
      await notice.getByRole('status').filter({ hasText: locale === 'en' ? 'reports this copy as signed in' : '上报这份安装已登录' }).waitFor()
      assert.equal(counts.logins, 1)
      assert.deepEqual(counts.writePaths, [], 'Recovery guidance and Host status refresh make no writes')
      await openLegacyLink(page, failed.id)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      await notice.waitFor()
      await notice.scrollIntoViewIfNeeded()
      await capture(page, `legacy-link-${locale}-${theme}-${width}`)
      assert.deepEqual(errors, [], 'No uncaught browser errors')
    } catch (error) {
      await page.screenshot({ path: `${shots}/failure-${locale}-${theme}-${width}.png`, fullPage: true })
      throw error
    } finally { await context.close() }
  })
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`running Room activity keeps Stop beside the ordinary composer: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(locale => localStorage.setItem('rainver:locale', locale), locale)
    const page = await context.newPage(), counts = { writes: 0, logins: 0, writePaths: [] }, errors = []
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    try {
      await fixtures(page, counts, { ...failed, status: 'running', ended_at: null, error_message: null, error_json: null })
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const activity = page.getByRole('status', { name: locale === 'en' ? 'Current activity' : '当前工作状态' })
      // The strip names whose Run its Stop ends.
      const stop = activity.getByRole('button', { name: locale === 'en' ? `Stop ${agent.name}` : `停止 ${agent.name}`, exact: true })
      await stop.waitFor()
      await page.getByText(locale === 'en' ? 'Native subagent working: Check cancellation' : '原生子代理正在执行：Check cancellation', { exact: true }).first().waitFor()
      await page.locator('[data-conversation-input] [contenteditable="true"]').waitFor()
      assert.equal(await activity.getByRole('button', { name: /^(Add instruction|补充指令)$/ }).count(), 0)
      assert.deepEqual(counts.writePaths.filter(path => path !== '/me/agent-attention/views'), [])
      await stop.scrollIntoViewIfNeeded()
      await capture(page, `live-entry-${locale}-${theme}-${width}`)
      assert.deepEqual(errors, [])
    } catch (error) {
      await page.screenshot({ path: `${shots}/live-failure-${locale}-${theme}-${width}.png`, fullPage: true })
      throw error
    } finally { await context.close() }
  })
}

for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280]){
 test(`conversation conflict decisions and shared recovery: ${locale}/${theme}/${width}`,async()=>{
  const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'})
  await context.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)},{locale,theme})
  const page=await context.newPage(),counts={writes:0,logins:0,writePaths:[]},errors=[],resolutions=[]
  page.setDefaultTimeout(12000);page.on('pageerror',error=>errors.push(error.message))
  const repair=run({...failed,id:'repair-decision',status:'waiting_for_review',contract_snapshot_json:{execution_workspace_version:1,workspace_integration_id:'fixture-integration'},error_message:'Conflict repair process exited with code 1.',error_json:{supervisor_review:true,error_code:'runtime_nonzero_exit'}})
  const source={...failed,status:'succeeded',error_message:null,error_json:null,contract_snapshot_json:{execution_workspace_version:1},workspace_changes:[
   workspaceChange({change_set_id:'repair-change',state:'integrating',integration_status:'resolving',resolution_run_id:repair.id}),
   workspaceChange({change_set_id:'conflict-change',state:'blocked',integration_id:'conflict-integration',integration_revision:9,integration_status:'conflict',integration_detail:{error:'integration_requires_semantic_decision',conflicted_files:['plan.md']}}),
  ]}
  const item=work({title:'Conflict recovery conversation',space_id:space,project_id:project.id,identity:{kind:'session',source_id:session.id},group:'needs_you',read_states:[],runs:[workRun({run_id:repair.id,status:'waiting_for_review',turn_state:'blocked',blocked_on:'run_decision',session_id:session.id,room_id:room.id})],reasons:[{kind:'run_decision',run_id:repair.id,responsible:{kind:'user',id:'user-recovery',display_name:'Recovery tester'}}],operations:[{kind:'open_session',space_id:space,session_id:session.id,room_id:room.id,agent_id:agent.id}]})
  const items=attentionPage([item],{counts:{needs_you:1,recently_finished:0,working:0,waiting:0,idle:0}})
  try{
   await fixtures(page,counts,source)
   await page.route('**/api/v1/**',async route=>{
    const path=new URL(route.request().url()).pathname.replace('/api/v1','')
    if(path===`/runs/${repair.id}`)return route.fulfill({json:repair})
    if(path===`/runs/${repair.id}/turn`)return route.fulfill({json:turn({run_id:repair.id,state:'blocked',blocked_on:'run_decision'})})
    if(path===`/runs/${repair.id}/route-decision`)return route.fulfill({json:null})
    if(path===`/runs/${repair.id}/io`)return route.fulfill({json:{schema_version:'run_io.v1',run_id:repair.id,input:{},output:null,events:[],artifact_refs:[]}})
    if(path==='/actions/run.resume'){counts.writePaths.push(path);assert.deepEqual(route.request().postDataJSON(),{run_id:repair.id});assert.ok(route.request().headers()['idempotency-key']);repair.status='queued';return route.fulfill({json:{status:'succeeded',data:{id:repair.id,space_id:space,run_id:repair.id,status:'queued',resumed_at:now,resume_kind:'new_attempt'}}})}
    if(path==='/actions/workspace.integration.retry'){
     resolutions.push(route.request().postDataJSON());assert.ok(route.request().headers()['idempotency-key']);
     source.workspace_changes[1]={...source.workspace_changes[1],state:'integrating',integration_status:'queued'}
     return route.fulfill({json:{status:'completed',data:{change_set_id:'conflict-change',revision:3,state:'integrating',integration_id:'conflict-integration'}}})
    }
    if(path==='/me/agent-attention')return route.fulfill({json:items})
    if(path==='/me/agent-attention/item')return route.fulfill({json:item})
    if(path==='/me/agent-attention/snapshot')return route.fulfill({json:{type:'attention.snapshot',seq:1,version:'decisions',unread_count:1,page:items,notices:[]}})
    if(path==='/me/agent-attention/views')return route.fulfill({json:{read_count:0,read_states:[]}})
    if(path===`/runs/${repair.id}/attempts`)return route.fulfill({json:{attempts:[],supervisor_decisions:[]}})
    return route.fallback()
   })
   const retry=locale==='en'?'Try again':'重试',resolve=locale==='en'?'Resolve conflict':'处理冲突'
   await page.goto(`${baseUrl}/agent-work`)
   if(theme==='light')await page.evaluate(()=>document.documentElement.classList.add('theme-light'))
   await page.getByRole('button',{name:/Conflict recovery conversation/}).click()
   await page.getByRole('button',{name:retry,exact:true}).waitFor()
   assert.equal(await page.getByRole('button',{name:retry,exact:true}).count(),1)
   await page.getByRole('button',{name:retry,exact:true}).scrollIntoViewIfNeeded()
   await capture(page,`decision-work-${locale}-${theme}-${width}`)
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
   if(theme==='light')await page.evaluate(()=>document.documentElement.classList.add('theme-light'))
   await openTurnChanges(page)
   await page.getByRole('button',{name:retry,exact:true}).waitFor()
   await page.getByText(locale==='en'?'This background task handles an earlier code change. You can continue chatting independently.':'这是处理之前代码修改的后台任务，你可以继续在原对话中发消息。',{exact:true}).waitFor()
   assert.equal(await page.getByRole('button',{name:locale==='en'?'Abandon this work':'放弃这项工作',exact:true}).isEnabled(),true)
   await page.getByRole('button',{name:resolve,exact:true}).scrollIntoViewIfNeeded()
   await capture(page,`decision-conversation-${locale}-${theme}-${width}`)
   await page.getByRole('button',{name:resolve,exact:true}).click()
   const dialog=page.getByRole('dialog'),confirm=dialog.getByRole('button',{name:locale==='en'?'Confirm':'确认',exact:true})
   assert.equal(await confirm.isEnabled(),false)
   const instruction=locale==='en'?'Keep the dev version of plan.md.':'保留 dev 中的 plan.md。'
   await dialog.getByRole('textbox',{name:locale==='en'?'Conflict resolution instruction':'冲突处理说明'}).fill(instruction)
   await dialog.evaluate(async element=>{await Promise.all(element.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})))})
   const bounds=await dialog.boundingBox();assert.ok(bounds&&bounds.x>=-1&&bounds.x+bounds.width<=width+1,JSON.stringify(bounds))
   await dialog.getByRole('textbox').press('Tab');await page.keyboard.press('Tab')
   assert.equal(await confirm.evaluate(element=>element===document.activeElement),true)
   await capture(page,`decision-dialog-${locale}-${theme}-${width}`)
   await confirm.press('Enter');await dialog.waitFor({state:'hidden'})
   assert.deepEqual(resolutions,[{integration_id:'conflict-integration',expected_revision:9,resolution:instruction}])
   await openLegacyLink(page,repair.id)
   if(theme==='light')await page.evaluate(()=>document.documentElement.classList.add('theme-light'))
   await openTurnChanges(page)
   await page.getByRole('button',{name:retry,exact:true}).waitFor()
   await capture(page,`decision-legacy-${locale}-${theme}-${width}`)
   await page.getByRole('button',{name:retry,exact:true}).click()
   await page.getByRole('button',{name:retry,exact:true}).waitFor({state:'hidden'})
   assert.deepEqual(counts.writePaths.filter(path=>path!=='/me/agent-attention/views'),['/actions/run.resume'])
   assert.deepEqual(errors,[])
  }finally{await context.close()}
 })
}

const unconfiguredNoticeDetails = {
 schema_version:'workspace_integration_notice.v1',run_id:failed.id,integration_id:'notice-integration',
 attempt_id:'notice-attempt',change_set_id:'change',target_ref:'refs/heads/dev',outcome:'verification_failed',
 reason:'verification_unconfigured',repair_status:'not_needed',verification_status:'unconfigured',
 checks_passed:0,checks_failed:0,candidate_ready:true,preserved:true,
}

for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280]){
 test(`integration outcome in original conversation: ${locale}/${theme}/${width}`,async()=>{
  const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'})
  await context.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)},{locale,theme})
  const page=await context.newPage(),counts={writes:0,logins:0,writePaths:[]},errors=[]
  page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(10000)
  const source={...failed,status:'succeeded',error_json:null,error_message:null,contract_snapshot_json:{execution_workspace_version:1},workspace_changes:[workspaceChange({integration_id:'notice-integration',attempt_id:'notice-attempt',state:'blocked',integration_status:'verification_failed',candidate_commit:'c'.repeat(40),integration_detail:{error:'verification_unconfigured'}})]}
  const notice={id:'outcome-notice',session_id:session.id,space_id:space,role:'system',user_id:null,sender_agent_id:null,run_id:null,content:'The isolated change is preserved.',created_at:'2026-11-07T16:28:51Z',metadata_json:{room_display:'system_notice',execution_event:'workspace_integration',execution_event_key:'notice-integration:notice-attempt:verification_failed',execution_details:unconfiguredNoticeDetails}}
  try{
   await fixtures(page,counts,source)
   await page.route('**/api/v1/**',async route=>{
    const path=new URL(route.request().url()).pathname.replace('/api/v1','')
    if(path.endsWith('/messages'))return route.fulfill({json:path.startsWith('/sessions/')?[...messages,notice]:{...pageOf([...messages,notice]),queued:[]}})
    if(path===`/agents/${agent.id}/conversation-backends`)return route.fulfill({json:{options:[{runtime_profile_id:'runtime-1',name:'Managed',runtime_key:'opencode',model_name:'gpt-test'}],binding:null}})
    if(path===`/runtime-context/work-contexts/${session.id}/retrieval`)return route.fulfill({json:{work_context_scope_id:session.id,enabled:false,preferred_domains:[],setup_version:null}})
    return route.fallback()
   })
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
   if(theme==='light')await page.evaluate(()=>document.documentElement.classList.add('theme-light'))
   const result=page.getByTestId('integration-notice-outcome-notice')
   await result.getByText(locale==='en'?'Verification incomplete · not integrated into dev':'验证未完成 · 未合入 dev',{exact:true}).waitFor()
   await result.getByText(locale==='en'?'No verification checks ran: this project folder has no configured test/build checks.':'尚未执行任何验证检查：这个项目文件夹没有配置测试或构建验证命令。',{exact:true}).waitFor()
   await result.getByText(locale==='en'?'An isolated candidate version has been built.':'已构建隔离的候选版本。',{exact:true}).waitFor()
   await result.scrollIntoViewIfNeeded();await capture(page,`integration-outcome-${locale}-${theme}-${width}`)
   assert.equal(await page.locator('a[href*="/runs/"]').count(),0,'the outcome is acted on here, not on a page of one execution')
   await page.goto(`${baseUrl}/spaces/${space}/agents/${agent.id}/chat?session=${session.id}`)
   if(theme==='light')await page.evaluate(()=>document.documentElement.classList.add('theme-light'))
   await result.getByText(locale==='en'?'Verification incomplete · not integrated into dev':'验证未完成 · 未合入 dev',{exact:true}).waitFor()
   await result.scrollIntoViewIfNeeded();await capture(page,`integration-direct-${locale}-${theme}-${width}`)
   assert.deepEqual(counts.writePaths.filter(path=>path!=='/me/agent-attention/views'),[]);assert.deepEqual(errors,[])
  }finally{await context.close()}
 })
}

// Agent verification acceptance: no human command or internal-ID form.
for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280]){
 test(`Agent verification without human configuration: ${locale}/${theme}/${width}`,async()=>{
  const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'})
  await context.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)},{locale,theme})
  const page=await context.newPage(),counts={writes:0,logins:0,writePaths:[]},errors=[],commands=[]
  page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message))
  const source={...failed,status:'succeeded',error_json:null,error_message:null,contract_snapshot_json:{execution_workspace_version:1},workspace_changes:[workspaceChange({integration_id:'notice-integration',attempt_id:'notice-attempt',state:'blocked',integration_status:'verification_failed',candidate_commit:'c'.repeat(40),integration_detail:{error:'verification_unconfigured'}})]}
  const notice={id:'configure-notice',session_id:session.id,space_id:space,role:'system',user_id:null,sender_agent_id:null,run_id:null,content:'The isolated change is preserved.',created_at:now,metadata_json:{room_display:'system_notice',execution_event:'workspace_integration',execution_event_key:'notice-integration:notice-attempt:verification_failed',execution_details:unconfiguredNoticeDetails}}
  const config={integration_id:'notice-integration',change_set_id:'change',project_id:project.id,folder_id:'folder',folder_name:'Rainver Dev Folder',config_version:null,test_commands:[],build_commands:[],validation_recipe_id:null,integration_revision:9,can_retry:true,conversation_id:session.id,room_id:room.id,agent_id:agent.id,source_commit:'b'.repeat(40)}
  const title=locale==='en'?'Let Agent verify and integrate':'让 Agent 验证并合并'
  try{
   await fixtures(page,counts,source)
   await page.route('**/api/v1/**',async route=>{
    const path=new URL(route.request().url()).pathname.replace('/api/v1','')
    const sent=fulfillRoomSend(route,path,commands);if(sent)return sent
    if(path.endsWith('/messages'))return route.fulfill({json:path.startsWith('/sessions/')?[...messages,notice]:{...pageOf([...messages,notice]),queued:[]}})
    if(path==='/queries/workspace.integration.verification.get')return route.fulfill({json:{status:'succeeded',data:config}})
    if(path==='/actions/workspace.integration.retry'){
     commands.push({path,input:route.request().postDataJSON(),key:route.request().headers()['idempotency-key']})
     return route.fulfill({json:{status:'succeeded',data:{change_set_id:'change',revision:10,state:'integrating',integration_id:'notice-integration'}}})
    }
    if(path==='/actions/workspace.integration.verification.configure'||path==='/actions/workspace.integration.retry')throw new Error('Users must not configure commands')
    return route.fallback()
   })
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
   const parent=page.getByTestId('integration-notice-configure-notice')
   await parent.getByRole('button',{name:title,exact:true}).waitFor();await parent.scrollIntoViewIfNeeded();await capture(page,`agent-verification-entry-${locale}-${theme}-${width}`)
   assert.deepEqual(commands,[]);assert.equal(await page.getByRole('dialog').count(),0)
   const action=parent.getByRole('button',{name:title,exact:true});await action.focus();await action.press('Enter')
   await parent.getByRole('status').first().waitFor();assert.equal(await page.getByRole('dialog').count(),0)
   await capture(page,`agent-verification-queued-${locale}-${theme}-${width}`)
   await openLegacyLink(page,failed.id)
   const runAction=page.getByTestId('integration-notice-configure-notice').getByRole('button',{name:title,exact:true});await runAction.waitFor();await runAction.scrollIntoViewIfNeeded()
   await capture(page,`agent-verification-legacy-${locale}-${theme}-${width}`)
   await runAction.click();await page.getByRole('status').filter({hasText:locale==='en'?'original conversation':'原对话'}).first().waitFor()
   assert.equal(await page.getByRole('dialog').count(),0)
   assert.deepEqual(commands.map(c=>c.path),Array(2).fill('/actions/room.message.send'))
   assert.ok(followedUpInOriginal(commands));assert.deepEqual(errors,[])
  }finally{await context.close()}
 })
}

// Workspace publication recovery acceptance.
for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280]){
 test(`finish changes and reconcile without manual IDs: ${locale}/${theme}/${width}`,async()=>{
  const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'})
  await context.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)},{locale,theme})
  const page=await context.newPage(),counts={writes:0,logins:0,writePaths:[]},errors=[],commands=[]
  page.setDefaultTimeout(10000);page.on('pageerror',e=>errors.push(e.message))
  const source={...failed,status:'succeeded',error_json:null,error_message:null,contract_snapshot_json:{execution_workspace_version:1},workspace_changes:[
   workspaceChange({change_set_id:'new-change',state:'open',base_commit:'a'.repeat(40),source_commit:'b'.repeat(40),integration_id:null}),
   workspaceChange({change_set_id:'old-change',state:'blocked',integration_id:'old-integration',integration_revision:9,integration_status:'conflict',integration_detail:{error:'integration_requires_semantic_decision',conflicted_files:['plan.md']}}),
  ]}
  try{
   await fixtures(page,counts,source)
   await page.route('**/api/v1/actions/**',async route=>{
    const path=new URL(route.request().url()).pathname.replace('/api/v1',''),input=route.request().postDataJSON()
    commands.push({path,input,key:route.request().headers()['idempotency-key']})
    return route.fulfill({json:{status:'succeeded',data:{change_set_id:input.change_set_id??'old-change',state:'ready',revision:10,integration_id:input.integration_id??null}}})
   })
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
   const card=await openTurnChanges(page),submit=card.getByRole('button',{name:locale==='en'?'Finish changes':'完成修改',exact:true})
   await submit.waitFor();await submit.scrollIntoViewIfNeeded();await capture(page,`publication-entry-${locale}-${theme}-${width}`)
   await submit.focus();await submit.press('Enter')
   const dialog=page.getByRole('dialog');await dialog.getByRole('button',{name:locale==='en'?'Confirm':'确认',exact:true}).waitFor();assert.equal(await dialog.getByLabel(/commit ID|提交 ID/).count(),0)
   await dialog.evaluate(async el=>{await Promise.all(el.getAnimations().map(a=>a.finished.catch(()=>{})))})
   const box=await dialog.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width&&box.y>=0)
   await capture(page,`publication-dialog-${locale}-${theme}-${width}`)
   const confirm=dialog.getByRole('button',{name:locale==='en'?'Confirm':'确认',exact:true});await confirm.focus();await confirm.press('Enter');await dialog.waitFor({state:'hidden'})
   assert.equal(commands[0].path,'/actions/workspace.change.complete');assert.equal(Object.hasOwn(commands[0].input,'commit'),false);assert.equal(commands[0].input.change_set_id,'new-change')
   const reconcile=card.getByRole('button',{name:locale==='en'?'Check whether already integrated':'核对是否已合入',exact:true});await reconcile.focus();await reconcile.press('Enter')
   await page.waitForFunction(()=>!document.querySelector('[role=dialog]'))
   await card.getByRole('status').filter({hasText:locale==='en'?'Checking saved changes against the target. This comparison does not call a model.':'正在比较保存的修改与目标分支；这项检查不会调用模型。'}).waitFor()
   assert.equal(commands[1].path,'/actions/workspace.integration.retry');assert.deepEqual(commands[1].input,{integration_id:'old-integration',expected_revision:9,reconcile_only:true});assert.ok(commands.every(c=>c.key));assert.deepEqual(errors,[])
  }finally{await context.close()}
 })
}

for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280]){
 test(`native workspace merge follows the original conversation: ${locale}/${theme}/${width}`,async()=>{
  const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'});
  await context.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)},{locale,theme});
  const page=await context.newPage(),counts={writes:0,logins:0,writePaths:[]},commands=[],errors=[];
  page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message));
  const source={...failed,status:'succeeded',error_json:null,error_message:null,contract_snapshot_json:{execution_workspace_version:1},workspace_changes:[workspaceChange({native_integration:true})]};
  const status={change_set_id:'change',revision:2,state:'open',integration_id:null,progress:null,can_retry:true,integration_status:null,folder_name:'Rainver Dev Folder',source_commit:'b'.repeat(40),conversation_id:session.id,room_id:room.id,agent_id:agent.id};
  const label=locale==='en'?'Merge into dev':'合并到 dev',queued=locale==='en'?'Merge queued':'已加入合并队列';
  // The entry stands beside the collapsed batch, not inside it.
  const entry=async()=>(await openTurnChanges(page)).locator('xpath=..');
  try{
   await fixtures(page,counts,source);
   await page.route('**/api/v1/**',async route=>{
    const path=new URL(route.request().url()).pathname.replace('/api/v1','');
    if(path==='/queries/workspace.change.get')return route.fulfill({json:{status:'succeeded',data:status}});
    if(path==='/actions/workspace.change.complete'){
     commands.push({path,input:route.request().postDataJSON(),key:route.request().headers()['idempotency-key']});
     return route.fulfill({json:{status:'succeeded',data:{change_set_id:'change',state:'ready',revision:3,integration_id:null}}});
    }
    return route.fallback();
   });
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`);
   for(const surface of ['conversation','legacy']){
    if(surface==='legacy')await openLegacyLink(page,failed.id);
    const card=await entry(),action=card.getByRole('button',{name:label,exact:true});
    await action.waitFor();await action.scrollIntoViewIfNeeded();await capture(page,`native-merge-${surface}-${locale}-${theme}-${width}`);
    await action.focus();await action.press('Enter');
    await card.getByRole('status').filter({hasText:queued}).first().waitFor();
    assert.equal(await page.getByRole('dialog').count(),0);
   }
   assert.equal(commands.length,2);
   for(const {path,input,key} of commands){
    assert.equal(path,'/actions/workspace.change.complete');assert.ok(key);
    assert.equal(input.change_set_id,'change');assert.equal(input.expected_revision,2);assert.equal(input.background,true);
   }
   assert.notEqual(commands[0].key,commands[1].key);
   // The merge is its own command: nothing is said in the conversation, and nothing else is written.
   assert.ok(!(counts.writePaths??[]).some(path=>path!=='/me/agent-attention/views'),JSON.stringify(counts.writePaths));
   assert.deepEqual(errors,[]);
  }finally{await context.close();}
 });
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`quota model-switch consent: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => {
      localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme)
    }, { locale, theme })
    const page = await context.newPage(), counts = { writes: 0, logins: 0 }
    const recoveryRun = { ...failed, status: 'queued', output_json: { waiting_for_quota: { resets_at: null, recovery: {
      auto_continue: false, can_switch_model: true, refused_at: now, intent_at: now, next_check_at: now,
      expires_at: '2026-12-01T00:00:00Z', pause_reason: 'user',
    } } } }
    try {
      await fixtures(page, counts, recoveryRun)
      let consent
      // One keyed Run command records the choice; the new state is read back with the Run.
      await page.route('**/api/v1/actions/run.quota_recovery.update', async route => {
        const { run_id: runId, ...input } = route.request().postDataJSON()
        assert.equal(runId, failed.id); assert.ok(route.request().headers()['idempotency-key'])
        consent = input
        recoveryRun.output_json.waiting_for_quota.recovery = {
          ...recoveryRun.output_json.waiting_for_quota.recovery, auto_continue: true, can_switch_model: false,
          switched_model: 'sonnet', pause_reason: null,
        }
        await route.fulfill({ json: { status: 'succeeded', data: { id: failed.id, space_id: space, run_id: failed.id } } })
      })
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const button = page.getByRole('button', { name: locale === 'en' ? 'Allow another model on this CLI and continue' : '同意自动换用此 CLI 的其他模型并继续', exact: true }).first()
      await button.waitFor()
      assert.equal(consent, undefined)
      await button.scrollIntoViewIfNeeded()
      await capture(page, `quota-switch-${locale}-${theme}-${width}`)
      await button.focus(); await page.keyboard.press('Enter')
      await page.getByText(locale === 'en' ? 'Continuing with sonnet' : '将使用 sonnet 继续', { exact: true }).first().waitFor()
      assert.deepEqual(consent, { auto_continue: true, switch_model: true })
      await capture(page, `quota-switched-${locale}-${theme}-${width}`)
    } finally { await context.close() }
  })
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`saved quota settings: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => {
      localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme)
    }, { locale, theme })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    let enabled = false, saves = 0, autoContinue = false, continuationSaves = 0
    let dispatchLocked = true
    const selections = [{ id: 'model', category: 'model', type: 'select', value: 'opus' }]
    try {
      await fixtures(page, { writes: 0, logins: 0 })
      await page.route('**/agents/*/conversation-backends*', route => route.fulfill({ json: {
        binding: { runtime_profile_id: 'profile-recovery', runtime_key: 'claude_code' },
        session_config: selections, allow_quota_model_switch: enabled, allow_quota_auto_continue: autoContinue,
        options: [{ runtime_profile_id: 'profile-recovery', runtime_key: 'claude_code', name: 'Claude Code', usable: true,
          host_bound: true, host_id: 'desk', host_online: true, host_owner_is_me: true,
          session_config_options: [{ id: 'model', category: 'model', name: 'Model', description: null, type: 'select', current_value: 'opus',
            options: ['opus', 'sonnet'].map(value => ({ value, name: value, description: null })) }] }],
      } }))
      // One keyed core command saves the setting; the catalog read then shows the persisted choice.
      await page.route('**/api/v1/actions/conversation.session_config.save', async route => {
        const body = route.request().postDataJSON()
        if (body.allow_quota_auto_continue !== undefined) {
          assert.deepEqual(Object.keys(body).sort(), ['agent_id', 'allow_quota_auto_continue', 'session_id'])
          assert.equal(body.session_id, session.id)
          autoContinue = body.allow_quota_auto_continue
          continuationSaves++
        } else {
          assert.equal(body.runtime_profile_id, 'profile-recovery')
          enabled = body.allow_quota_model_switch; saves++
        }
        await route.fulfill({ json: { status: 'succeeded', data: { id: body.session_id, space_id: space, agent_id: body.agent_id, session_id: body.session_id } } })
      })
      // An initialized conversation reports its participants; this Agent's runtime is pinned on the Host it last ran on.
      const pin = { agent_id: agent.id, runtime_profile_id: 'profile-recovery', runtime_key: 'claude_code', runtime_installation: 'managed:0.101.0' }
      await page.route(`**/api/v1/sessions/${session.id}/execution-context`, route => route.fulfill({ json: {
        summary: { session_id: session.id, state: 'initialized', participant_agent_ids: [agent.id], host: null, runtime: pin, runtimes: [pin], primary: null,
          attachments: [], dispatch_locked: dispatchLocked, queue_paused_at: null, can_send: true, blocked_reason: null },
        available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
      } }))
      const url = `${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`
      // Settings live behind the composer's one closed Conversation settings entry.
      const openSettings = async () => {
        await page.getByRole('button', { name: locale === 'en' ? 'Conversation settings · 1' : '对话设置 · 1', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: locale === 'en' ? 'Conversation settings' : '对话设置', exact: true })
        await dialog.waitFor()
        await dialog.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {}))))
        assert.ok(await dialog.evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }))
        return dialog
      }
      const quota = dialog => dialog.getByRole('checkbox', { name: locale === 'en' ? /Automatically switch models when quota runs out/ : /模型额度耗尽时自动切换其他模型/ })
      const continueName = locale === 'en' ? 'Automatically continue after quota resets' : '额度恢复后自动继续'
      const save = dialog => dialog.getByRole('button', { name: locale === 'en' ? 'Save' : '保存', exact: true })
      await page.goto(url)
      let dialog = await openSettings()
      const addAgent = dialog.getByRole('button', { name: locale === 'en' ? 'Add Agent from Room' : '从Room添加Agent', exact: true })
      await addAgent.waitFor()
      assert.equal(await addAgent.isDisabled(), true)
      await dialog.getByRole('checkbox', { name: continueName, checked: false }).click()
      await dialog.getByRole('checkbox', { name: continueName, checked: true }).waitFor()
      assert.equal(continuationSaves, 1)
      await capture(page, `saved-quota-during-run-${locale}-${theme}-${width}`)
      dispatchLocked = false
      await page.reload()
      dialog = await openSettings()
      await dialog.getByRole('checkbox', { name: continueName, checked: true }).waitFor()
      let checkbox = quota(dialog)
      await checkbox.waitFor()
      assert.equal(await checkbox.isChecked(), false)
      await checkbox.check()
      assert.equal(saves, 0)
      await checkbox.scrollIntoViewIfNeeded()
      await capture(page, `saved-quota-choice-${locale}-${theme}-${width}`)
      await save(dialog).click()
      // A saved choice matches its readback: Save and the unsaved status go away, with no error.
      await save(dialog).waitFor({ state: 'hidden' })
      assert.equal(await dialog.getByRole('alert').count(), 0)
      assert.equal(enabled, true)
      await page.reload()
      dialog = await openSettings(); checkbox = quota(dialog)
      await dialog.getByRole('checkbox', { name: continueName, checked: true }).waitFor()
      await checkbox.waitFor()
      assert.equal(await checkbox.isChecked(), true)
      await checkbox.scrollIntoViewIfNeeded()
      await capture(page, `saved-quota-reloaded-${locale}-${theme}-${width}`)
      await checkbox.uncheck()
      await save(dialog).click()
      await save(dialog).waitFor({ state: 'hidden' })
      assert.equal(await dialog.getByRole('alert').count(), 0)
      assert.equal(enabled, false)
      assert.equal(saves, 2)
      await dialog.getByRole('checkbox', { name: continueName, checked: true }).click()
      await dialog.getByRole('checkbox', { name: continueName, checked: false }).waitFor()
      assert.equal(autoContinue, false)
      assert.equal(continuationSaves, 2)
    } finally { await context.close() }
  })
}

test('native subagents show separate results on a narrow Room conversation', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 880 }, serviceWorkers: 'block' })
  await context.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const a = 'a'.repeat(64), b = 'b'.repeat(64)
  const children = [
    { type: 'subagent', index: 0, key: a, title: 'Calculate', state: 'completed', output: '42' },
    { type: 'subagent', index: 1, key: b, title: 'Reverse', state: 'ended', output: 'PCA' },
    { type: 'tool_call', index: 2, call_id: 'read', name: 'Read input', kind: 'read', status: 'succeeded', input: 'test.txt', output: null, details: { subagent_key: a } },
  ]
  try {
    await fixtures(page, { writes: 0, logins: 0 }, { ...failed, status: 'running', ended_at: null, error_message: null, error_json: null }, children)
    const url = `${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`
    await page.goto(url)
    const group = page.getByRole('region', { name: 'Subagents' })
    const calculate = group.getByRole('button', { name: 'Calculate Completed' })
    const reverse = group.getByRole('button', { name: 'Reverse Ended' })
    await calculate.waitFor()
    assert.equal(await group.getByRole('listitem').count(), 2)
    await calculate.focus()
    await page.keyboard.press('Enter')
    await group.getByText('42', { exact: true }).waitFor()
    await group.getByRole('button', { name: /Read input/ }).waitFor()
    assert.equal(await group.getByText('PCA', { exact: true }).count(), 0)
    await reverse.click()
    await group.getByText('PCA', { exact: true }).waitFor()
    await capture(page, 'native-subagents-mobile')
    await page.reload()
    await reverse.waitFor()
    if (await reverse.getAttribute('aria-expanded') !== 'true') await reverse.click()
    await group.getByText('PCA', { exact: true }).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  } finally {
    await context.close()
  }
})

for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280]){
 test(`quarantine cleanup attention: ${locale}/${theme}/${width}`,async()=>{
  const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'})
  await context.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)},{locale,theme})
  const page=await context.newPage(),counts={writes:0,logins:0,writePaths:[]},errors=[]
  page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message))
  const source={...failed,status:'succeeded',error_json:null,error_message:null,contract_snapshot_json:{execution_workspace_version:1},workspace_changes:[workspaceChange({state:'no_changes',cleanup_state:'blocked',cleanup_retryable:false,
   lifecycle:{operation_id:'cleanup',phase:'blocked',workspace_id:'workspace',generation:1,base_commit:'a'.repeat(40),source_commit:'b'.repeat(40),
    target_ref:'refs/heads/dev',landed_commit:null,publication_status:'no_changes',cleanup_key:'cleanup'},
   inventory:{quarantined_whole:1,retained_quarantine:0},retention:{state:'retained',reason:'primary_conversation',reclaim_after:null,hold_until:null,reclaimed_at:null,assessed_at:now,retained_refs:0,unclaimed_refs:0}})]}
  const explanation=locale==='en'?'An old workspace folder is protected. Dependency remnants are checked automatically; other contents need inspection before removal.':'旧工作区目录已被保护保留。依赖残留会自动核查，其他内容需检查后才能移除。'
  try{
   await fixtures(page,counts,source)
   for(const [surface,path] of [['conversation',`/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`],['legacy',null]]){
    if(surface==='legacy')await openLegacyLink(page,failed.id)
    else await page.goto(`${baseUrl}/spaces/${space}${path}`)
    const card=await openTurnChanges(page)
    await card.getByText(explanation,{exact:true}).waitFor();await card.scrollIntoViewIfNeeded()
    assert.equal(await card.getByRole('button',{name:locale==='en'?'Retry cleanup':'重试清理',exact:true}).count(),0)
    await capture(page,`quarantine-${surface}-${locale}-${theme}-${width}`)
   }
   assert.deepEqual(counts.writePaths.filter(path=>path!=='/me/agent-attention/views'),[]);assert.deepEqual(errors,[])
  }finally{await context.close()}
 })
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`a quota recovery tells an automatic wait, a paused wait and a queue behind the current turn apart: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => {
      localStorage.setItem('rainver:locale', locale)
      localStorage.setItem('rainver:theme', theme)
    }, { locale, theme })
    const page = await context.newPage(), counts = { writes: 0, logins: 0 }
    page.setDefaultTimeout(10000)
    const at = minutes => new Date(Date.now() + minutes * 60_000).toISOString()
    const marker = (recovery) => ({
      window: 'session', resets_at: at(recovery.turn_busy ? -1 : 120), utilization: 100,
      account_label: 'Claude Code · Desk workstation',
      login: { host_id: 'desk', runtime_key: 'claude_code', installation: 'managed:0.101.0' },
      held_at: at(-60), job: { user_id: 'user-recovery', agent_id: agent.id, project_folder_id: null, payload: { run_id: failed.id } },
      recovery,
    })
    const recovery = (extra) => ({
      auto_continue: true, refused_at: at(-60), intent_at: at(-60), next_check_at: at(15),
      expires_at: at(7 * 24 * 60), pause_reason: null, ...extra,
    })
    const labels = locale === 'en'
      ? { waiting: /Waiting for quota · automatic continuation enabled/, paused: /Paused · manual continuation required/,
          busy: /Quota recovered · continues after the current reply in this conversation/, check: /next check/, reset: /expected reset/, unknown: /reset time unknown/ }
      : { waiting: /等待额度恢复 · 已开启自动继续/, paused: /已暂停 · 需手动选择继续/,
          busy: /额度已恢复 · 等本对话当前的回复结束后继续/, check: /复查/, reset: /预计 .* 恢复/, unknown: /恢复时间未知/ }
    const states = [
      { key: 'waiting', recovery: recovery({}), label: labels.waiting, shows: [labels.check, labels.reset] },
      { key: 'paused', recovery: recovery({ auto_continue: false, pause_reason: 'user' }), label: labels.paused, shows: [labels.reset] },
      { key: 'busy', recovery: recovery({ turn_busy: true, next_check_at: at(-1) }), label: labels.busy, shows: [] },
      { key: 'estimated', recovery: recovery({ resets_estimated: true }), label: labels.waiting, shows: [labels.check, labels.unknown] },
    ]
    try {
      for (const state of states) {
        const source = run({ id: failed.id, space_id: space, agent_id: agent.id, session_id: session.id, run_type: 'conversation',
          status: 'queued', owner_user_id: 'user-recovery', instructed_by_user_id: 'user-recovery',
          ended_at: null, error_message: null, error_json: null,
          output_json: { waiting_for_quota: marker(state.recovery) } })
        await fixtures(page, counts, source)
        const blocked = turn({ run_id: failed.id, state: 'blocked', blocked_on: 'quota', source: 'host_thread_events', parts: [] })
        await page.route(`**/api/v1/runs/${failed.id}/turn`, route => route.fulfill({ json: blocked }))
        await page.route(`**/api/v1/runs/${failed.id}/turn/stream`, route => route.fulfill({
          headers: { 'content-type': 'text/event-stream' },
          body: `event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn: blocked })}\n\n`,
        }))
        // A Run that has not run again has published no reply.
        await page.route('**/api/v1/**/messages*', route => route.fulfill({ json: {
          ...pageOf(messages.filter(message => message.role === 'user')), queued: [],
        } }))
        await page.goto(`${baseUrl}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
        // The same line is in the turn's transcript and in the bottom activity bar.
        const line = `quota-recovery-${failed.id}`
        const places = {
          transcript: page.getByTestId(`conversation-run-controls-${failed.id}`).getByTestId(line),
          activity: page.locator('[data-activity-quota]').getByTestId(line),
        }
        for (const [place, entry] of Object.entries(places)) {
          await entry.waitFor()
          const text = await entry.innerText(), context = `${state.key}/${place}: ${text}`
          assert.match(text, state.label, context)
          for (const time of [labels.check, labels.reset, labels.unknown]) {
            if (state.shows.includes(time)) assert.match(text, time, context)
            else assert.doesNotMatch(text, time, context)
          }
          // The states never read as one another.
          for (const other of states.filter(other => other.label !== state.label)) assert.doesNotMatch(text, other.label, context)
          await entry.scrollIntoViewIfNeeded()
          await entry.screenshot({ path: `${shots}/quota-recovery-${state.key}-${place}-${locale}-${theme}-${width}.png` })
        }
        assert.equal(await page.getByTestId(line).count(), 2)
        await capture(page, `quota-recovery-${state.key}-${locale}-${theme}-${width}`)
      }
    } finally { await context.close() }
  })
}
