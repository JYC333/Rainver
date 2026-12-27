import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { serveBytes } from './file-serving.fixture.mjs'
import { phdPluginId, phdDescriptor } from './phd-plugin-fixture.mjs'
import { work as attentionWork, page as attentionPage, statusPage } from '../modules/agent_work/fixtures.test-support.ts'
import { conversationUiEn } from '../i18n/conversationUi.en.ts'
import { conversationUiZhCN } from '../i18n/conversationUi.zh-CN.ts'

// The built app's Project Agents and Rooms entries, with synthetic APIs only.
// Each surface is opened from the Project navigation, in both themes and both
// bundled locales, at a phone and a desktop width. Screenshots go to
// COLLAB_SHOTS (default /tmp/rainver-collab-shots) for visual inspection;
// the assertions only guard overflow and the presence of each entry.
const shots = process.env.COLLAB_SHOTS ?? '/tmp/rainver-collab-shots'
mkdirSync(shots, { recursive: true })
const now = '2026-11-10T09:00:00.000Z'
const space = { id: 'space-collab', name: 'Team Space', type: 'team', role: 'owner' }
const project = { id: 'project-collab', space_id: space.id, name: 'Atlas research', status: 'active', current_user_can_read: true, current_user_can_write: true }
const room = (id, title, mainline) => ({ id, space_id: space.id, project_id: project.id, project_folder_id: null, created_by_user_id: 'user-collab',
  title, status: 'active', created_at: now, updated_at: now, archived_at: null, is_mainline: mainline, roster_revision: 1 })
const mainline = room('room-main', 'Project conversation', true)
const limited = room('room-review', 'Paper review with a deliberately long Room name', false)
const conversation = { id: 'session-1', space_id: space.id, room_id: mainline.id, project_id: project.id, project_folder_id: null,
  title: 'Plan the literature sweep', status: 'active', created_at: now, updated_at: now }
const runningConversation = { ...conversation, id: 'session-running', title: 'Running review',
  created_at: '2026-11-09T09:00:00.000Z', last_message_at: '2026-11-11T09:00:00.000Z', is_running: true }
const unreadWork = attentionWork({ identity: { kind: 'session', source_id: runningConversation.id },
  space_id: space.id, project_id: project.id, unread_session_ids: [runningConversation.id] })
/** Its unread reply is real throughout; the other Agent is what ends. */
const workFor = activity => activity.finished ? unreadWork : { ...unreadWork, group: 'working', activity: 'executing' }
const frameFor = activity => ({ type: 'attention.snapshot', seq: 1, version: `fixture-${activity.finished}`, unread_count: activity.finished ? 1 : 0,
  notices: [], page: attentionPage([workFor(activity)]) })
const pageOf = items => ({ items, total: items.length, limit: 50, offset: 0 })
const members = [
  { id: 'm-1', space_id: space.id, room_id: mainline.id, user_id: 'user-collab', role: 'owner', status: 'active', created_at: now, updated_at: now },
  { id: 'm-2', space_id: space.id, room_id: mainline.id, user_id: 'user-dana', role: 'member', status: 'active', created_at: now, updated_at: now },
]
const agentMember = (agentId, name, role) => ({ id: `am-${agentId}`, space_id: space.id, room_id: mainline.id, agent_id: agentId, agent_name: name,
  agent_kind: role === 'manager' ? 'system_assistant' : 'standard', role, status: 'active', trigger_policy: 'owner_only', created_at: now, updated_at: now })
const detail = { room: mainline, viewer_can_write: true, other_member_names: ['Dana Li'], agent_count: 2,
  user_members: members.map(member => ({ ...member, role: member.user_id === 'user-collab' ? 'member' : 'owner' })), agent_members: [agentMember('assistant', 'Project Assistant', 'manager'), agentMember('agent-reviewer', 'Critical Reviewer', 'member'), agentMember('agent-room-only','Room-authorized Codex','member')] }
const projectAgents = {
  items: [
    { agent_id: 'agent-reviewer', name: 'Critical Reviewer', description: 'Reads drafts and diffs and names the weakest claim first.', agent_kind: 'standard',
      visibility: 'space_shared', status: 'active', private: false, viewer_is_owner: true, added_at: now,
      rooms: [{ room_id: mainline.id, title: mainline.title, is_mainline: true }] },
    { agent_id: 'agent-scout', name: 'Literature Scout', description: null, agent_kind: 'standard', visibility: 'private', status: 'active',
      private: true, viewer_is_owner: true, added_at: now, rooms: [] },
  ], total: 2, limit: 50, offset: 0, viewer_can_write: true,
}
const roomsIndex = { items: [
  { room: mainline, other_member_names: ['Dana Li'], person_count: 2, agent_count: 2, conversation_count: 1, last_activity_at: now },
  { room: limited, other_member_names: [], person_count: 1, agent_count: 0, conversation_count: 0, last_activity_at: null },
], total: 2, limit: 50, offset: 0, viewer_can_write: true }

async function mockApi(page) {
  const activity = { finished: false, added: [], emptyRooms: false }
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname.replace('/api/v1', '')
    let data
    if (path === '/me') data = { id: 'user-collab', name: 'Avery', email: 'avery@example.test', default_space_id: space.id, instance_role: 'member' }
    else if (path === '/me/agent-attention/conversation-status') data = statusPage(url.searchParams.getAll('conversation'), [workFor(activity)])
    else if (path === '/me/agent-attention') data = attentionPage([workFor(activity)])
    else if (path === '/me/agent-attention/snapshot') data = frameFor(activity)
    else if (path === '/me/agent-attention/stream') return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(frameFor(activity))}\n\n` })
    else if (path === '/me/spaces') data = [space]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === `/knowledge/block-backlinks/conversation/${conversation.id}`) data = [
      { note_id: 'citing-note', block_id: 'conversation-paragraph', title: 'Discussion notes', excerpt: 'Citing the conversation' },
    ]
    else if (path === '/projects') data = pageOf([project])
    else if (path === `/projects/${project.id}`) data = project
    else if (path === `/projects/${project.id}/overview`) data = { project, brief: null, attention: [] }
    else if (path === `/projects/${project.id}/agents`) data = { ...projectAgents, total: 3, items: [...projectAgents.items,
      { agent_id: 'agent-room-only', name: 'Room-authorized Codex', description: null, agent_kind: 'standard', visibility: 'space_shared', status: 'active',
        private: true, viewer_is_owner: false, room_only: true, added_at: now, rooms: activity.emptyRooms ? [] : [{room_id:mainline.id,title:mainline.title,is_mainline:true}] }] }
    // The single-entry read the chat page asks; the list above is never consulted for it.
    else if (path === `/projects/${project.id}/agents/agent-reviewer`) data = projectAgents.items[0]
    else if (path === '/agents/agent-reviewer') data = { id: 'agent-reviewer', space_id: space.id, name: 'Critical Reviewer', description: null,
      agent_kind: 'standard', status: 'active', visibility: 'space_shared', owner_user_id: 'user-collab', created_at: now, updated_at: now }
    else if (path === `/projects/${project.id}/agent-candidates`) data = pageOf([
      { agent_id: 'agent-reviewer', name: 'Critical Reviewer', description: null, visibility: 'space_shared', private: false, linked: true },
      { agent_id: 'agent-analyst', name: 'Data Analyst', description: 'Checks numbers against their sources.', visibility: 'space_shared', private: false, linked: false },
      { agent_id: 'agent-mine', name: 'My drafting helper', description: null, visibility: 'private', private: true, linked: false },
    ])
    else if (path === `/projects/${project.id}/rooms`) data = roomsIndex
    else if (path === `/projects/${project.id}/conversations` && url.searchParams.get('limit') === '3') data = pageOf([
      { ...runningConversation, room_title: mainline.title },
    ])
    else if (path === `/projects/${project.id}/conversations`) data = { items: [{ id: conversation.id, room_id: mainline.id, room_title: mainline.title, room_is_mainline: true,
      room_other_member_names: ['Dana Li'], room_agent_count: 2, title: conversation.title, created_at: now, last_message_at: now, last_message_role: 'user',
      last_message_preview: 'Start with the 2024 surveys', message_count: 3 }], empty_rooms: [], total: 1, limit: 3, offset: 0, viewer_can_write: true }
    else if (path === `/projects/${project.id}/mainline-room`) data = { room: mainline, joined: false, viewer_can_write: true }
    else if (path === `/projects/${project.id}/readers`) data = { readers: [{ user_id: 'user-dana', display_name: 'Dana Li', email: null, avatar_url: null }] }
    else if (path === '/actions/room.agent.add' && route.request().method() === 'POST') {
      activity.added.push(route.request().postDataJSON())
      data = {status:'succeeded',data:{room_id:mainline.id,space_id:space.id}}
    }
    else if (path === `/rooms/${mainline.id}`) data = detail
    else if (path === `/rooms/${mainline.id}/conversations`) {
      const status = url.searchParams.get('status')
      data = pageOf(status === 'deleted'
        ? [{ ...conversation, id: 'session-deleted', title: 'Deleted literature notes', status, deleted_at: now, purge_after: '2026-12-10T09:00:00.000Z' }]
        : status === 'archived' ? [] : [conversation, { ...runningConversation, is_running: !activity.finished }])
    }
    else if (path.endsWith('/messages')) data = { ...pageOf([]), task_group_ids: [], queued: [] }
    else if (path.endsWith('/agent-candidates')) data = { agents: [
      {agent_id:'agent-room-only',name:'Room-authorized Codex',agent_kind:'standard',owner_user_id:'user-collab',visibility:'space_shared',in_room:true,in_project:true,private:true,shared_with_user_ids:['user-collab']},
      { agent_id: 'agent-scout', name: 'Literature Scout', agent_kind: 'standard', owner_user_id: 'user-collab', visibility: 'space_shared', in_room: false, in_project: true, member_status: null, private: true, shared_with_user_ids: [] },
      { agent_id: 'agent-analyst', name: 'Data Analyst', agent_kind: 'standard', owner_user_id: null, visibility: 'space_shared', in_room: false, in_project: false, member_status: null, private: false, shared_with_user_ids: [] },
    ], presets: [{ preset_id: 'reviewer', name: 'Reviewer', description: 'Reviews the work' }], total: 2, limit: 100, offset: 0 }
    // One invitation waiting on this person's private Agent, without the Room's history.
    else if (path.endsWith('/invitations')) data = pageOf(path === `/rooms/${mainline.id}/invitations` ? [{ id: 'inv-1', space_id: space.id, room_id: mainline.id,
      invitee_user_id: 'user-dana', invited_by_user_id: 'user-dana', status: 'pending', required_roster_revision: 1, share_history: false,
      expires_at: '2026-12-10T09:00:00.000Z', created_at: now, updated_at: now, can_decide: true,
      approvals: [{ agent_id: 'agent-room-only', owner_user_id: 'user-collab', status: 'pending' }] }] : [])
    else if (path === '/agents') data = []
    else if (path.endsWith('/members')) data = [{ user_id: 'user-collab', display_name: 'Avery', email: 'avery@example.test' }, { user_id: 'user-dana', display_name: 'Dana Li', email: null }]
    else if (path.endsWith('/quota')) data = { warn_pct: 80, reserve_pct: 90, logins: [], holds: [] }
    else if (path === '/rooms/pending-approvals' || path === '/proposals') data = pageOf([])
    else return route.fulfill({ status: 404, json: { detail: 'Unavailable in collaboration fixture' } })
    return route.fulfill({ json: data })
  })
  return activity
}

let server, browser
let baseUrl = process.env.LAYOUT_BASE_URL
// The browser fetches a download itself, past any interception, so the server that has the app answers it.
const downloads = new Map()
const downloadServer = { name: 'downloads', configurePreviewServer: ({ middlewares }) => { middlewares.use('/api/v1', (request, response, next) => {
  const { pathname, searchParams } = new URL(request.url, 'http://fixture')
  const file = searchParams.get('project_id') === project.id && downloads.get(pathname)
  if (!file) return next()
  response.writeHead(200, file.headers); response.end(file.body)
}) } }
before(async () => {
  if (!baseUrl) {
    server = await preview({ configFile: false, plugins: [downloadServer], preview: { host: '127.0.0.1', port: 0 } })
    baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 390]]) {
  test(`Projects browse all spaces and open the owning space (${locale}, ${width})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(7000)
    const personal = { ...space, id: 'space-personal', name: 'Personal Space', type: 'personal' }
    const projectDetails = { description: 'Compare the survey results', current_focus: 'Check source quality', updated_at: now }
    const personalProject = { ...project, ...projectDetails, id: 'personal-project', space_id: personal.id }
    try {
      await page.addInitScript(([nextLocale, nextTheme]) => {
        localStorage.setItem('rainver:locale', nextLocale)
        localStorage.setItem('rainver:theme', nextTheme)
      }, [locale, theme])
      await mockApi(page)
      await page.route('**/api/v1/me/spaces', route => route.fulfill({ json: [personal, space] }))
      await page.route(/\/api\/v1\/projects\?/, route => {
        const source = route.request().headers()['x-rainver-space-id']
        return route.fulfill({ json: pageOf(source === personal.id ? [personalProject] : [
          { ...project, ...projectDetails }, { ...project, id: 'listed-only', name: 'Listed only', current_user_can_read: false, current_user_can_write: false },
        ]) })
      })
      const listPath = `/spaces/${personal.id}/projects`
      await page.goto(baseUrl + listPath)
      // The header's Space switcher decides whose Projects the list shows.
      const allSpaces = locale === 'en' ? 'All spaces' : '所有空间'
      const switcher = page.getByRole('button', { name: locale === 'en' ? 'Switch space' : '切换空间' })
      await switcher.waitFor()
      assert.equal(await switcher.innerText(), personal.name)
      const currentCard = page.getByRole('link', { name: project.name, exact: true })
      await currentCard.waitFor()
      const currentCardText = await currentCard.innerText()
      assert.match(currentCardText, /Compare the survey results/)
      assert.match(currentCardText, /Check source quality/)
      await page.screenshot({ path: `${shots}/projects-current-space-${locale}.png`, animations: 'disabled' })
      await switcher.click()
      await page.getByRole('menuitem', { name: allSpaces }).click()
      await page.waitForURL(`${baseUrl}/projects`)
      const team = page.getByRole('region', { name: space.name, exact: true })
      const destination = team.getByRole('link', { name: project.name, exact: true })
      await destination.waitFor()
      assert.equal(await destination.innerText(), currentCardText)
      await page.getByRole('region', { name: personal.name, exact: true }).getByRole('link', { name: project.name }).waitFor()
      assert.equal(await team.getByText('Listed only').count(), 0)
      assert.equal(await switcher.innerText(), allSpaces)
      await page.screenshot({ path: `${shots}/projects-all-spaces-${locale}.png`, animations: 'disabled' })
      await destination.click()
      await page.waitForURL(baseUrl + base)
      const header = page.locator('header').filter({ has: page.locator('[data-project-header-slot]') })
      await header.getByText(space.name, { exact: true }).locator('visible=true').first().waitFor()
      await header.getByText(project.name, { exact: true }).waitFor()
      await page.screenshot({ path: `${shots}/projects-owning-space-${locale}.png`, animations: 'disabled' })
    } finally {
      await page.close()
    }
  })
}

async function assertRunningCentered(row, locale) {
  const spinner = row.getByRole('status', { name: locale === 'en' ? 'Conversation running' : '对话运行中' })
  await spinner.waitFor()
  const offset = await spinner.evaluate(element => {
    const { top, height } = element.getBoundingClientRect()
    const row = element.parentElement.getBoundingClientRect()
    return Math.abs(top + height / 2 - (row.top + row.height / 2))
  })
  assert.ok(offset <= 0.5, `Running indicator is ${offset}px from the row center`)
}

const base = `/spaces/${space.id}/projects/${project.id}`
const surfaces = [
  { name: 'agents', path: `${base}/agents`, ready: '[data-testid="project-agent-agent-reviewer"]', dialog: 'main button:has(svg.lucide-plus)' },
  { name: 'rooms', path: `${base}/rooms`, ready: '[data-testid="room-card-room-main"]' },
  { name: 'room-conversations', path: `${base}/rooms?room=${mainline.id}`, ready: '[role="tablist"]' },
  { name: 'room-members', path: `${base}/rooms?room=${mainline.id}&view=members`, ready: 'text=Critical Reviewer', dialog: 'button:has(svg.lucide-user-plus)' },
  { name: 'conversation', path: `${base}/rooms?room=${mainline.id}&conversation=${conversation.id}`, ready: '[aria-label="Conversation"]' },
  { name: 'agent-chat', path: `${base}/agents/agent-reviewer/chat`, ready: 'h1:has-text("Critical Reviewer")', noWarning: true },
]

test('Project direct chat Send stays reachable beside the floating capture control', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.route('**/api/v1/agents/agent-reviewer/conversation-backends*', route => route.fulfill({
      json: { options: [{ runtime_profile_id: 'runtime-1', runtime_key: 'opencode', name: 'Managed', usable: true }], binding: null },
    }))
    await page.goto(baseUrl + base + '/agents/agent-reviewer/chat')
    await page.locator('[data-conversation-input] textarea').fill('Check the project')
    const composer = page.locator('[data-conversation-input]').filter({ has: page.locator('textarea') })
    await composer.getByRole('button', { name: 'Send', exact: true }).click({ trial: true, timeout: 5000 })
  } finally {
    await page.close()
  }
})

for (const [locale, theme, width] of [['en', 'dark', 1280], ['en', 'light', 390], ['zh-CN', 'dark', 1280], ['zh-CN', 'light', 390]]) {
  test(`Project default model can be saved and is shown in a new direct chat (${locale}, ${width})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(7000)
    const en = locale === 'en'
    const model = { id: 'model', category: 'model', type: 'select', value: 'preferred' }
    const option = { runtime_profile_id: 'runtime-1', runtime_key: 'opencode', name: 'opencode · own · Location b0c373d1 · 392d425d', runtime_name: 'OpenCode', host_name: 'Studio laptop', runtime_installation: 'own', usable: true,
      session_config_options: [{ id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'default',
        options: [{ value: 'default', name: null }, { value: 'preferred', name: 'Preferred model' }] }] }
    const defaultOption = { runtime_profile_id: 'runtime-default', runtime_key: 'claude_code', name: 'Default', is_default: true, runtime_name: 'Claude Code', usable: true }
    const lastUsed = width === 390 ? { runtime_profile_id: option.runtime_profile_id, session_config: [model] } : undefined
    let saved = null
    try {
      await page.addInitScript(([nextLocale, nextTheme]) => {
        localStorage.setItem('rainver:locale', nextLocale)
        localStorage.setItem('rainver:theme', nextTheme)
      }, [locale, theme])
      await mockApi(page)
      await page.route(`**/api/v1/projects/${project.id}/agents/agent-reviewer/default-model`, route =>
        route.fulfill({ json: { conversation_default: saved, options: [defaultOption, option], last_used_selection: lastUsed } }))
      await page.route('**/api/v1/actions/project.agent.default_model.save', route => {
        const payload = route.request().postDataJSON()
        assert.equal(payload.project_id, project.id)
        assert.equal(payload.agent_id, 'agent-reviewer')
        saved = payload.conversation_default
        return route.fulfill({ json: { status: 'succeeded', data: { id: 'link-1', space_id: space.id, project_id: project.id, agent_id: 'agent-reviewer' } } })
      })
      await page.route('**/api/v1/agents/agent-reviewer/conversation-backends*', route =>
        route.fulfill({ json: { options: [option], binding: null, session_config: saved?.session_config ?? [] } }))
      await page.goto(baseUrl + base + '/agents')
      const agent = page.getByTestId('project-agent-agent-reviewer')
      await agent.getByRole('button', { name: en ? 'More actions for Critical Reviewer' : 'Critical Reviewer 的更多操作' }).click()
      await page.getByRole('menuitem', { name: en ? 'Set Project model' : '设置项目模型' }).click()
      const dialog = page.getByRole('dialog')
      const save = dialog.getByRole('button', { name: en ? 'Save model' : '保存模型' })
      if (lastUsed) {
        await dialog.getByText(en
          ? 'Preselected from your last use in this Project. Save to use this choice for new conversations.'
          : '已预选你在本项目上次使用的选项。保存后才会应用到新对话。', { exact: true }).waitFor()
        assert.equal(saved, null)
        await dialog.getByRole('button', { name: 'Model', exact: true }).getByText('Preferred model').waitFor()
      } else {
        await dialog.getByText(en ? 'Choose an execution instance' : '请选择执行实例', { exact: true }).waitFor()
        assert.equal(await save.isDisabled(), true)
        await dialog.getByRole('button', { name: en ? 'Execution instance' : '执行实例' }).click()
        await dialog.getByRole('option', { name: 'Claude Code', exact: true }).waitFor()
        const runtimeOption = dialog.getByRole('option', { name: en
          ? 'OpenCode · Host: Studio laptop · Existing installation'
          : 'OpenCode · 执行设备：Studio laptop · 设备上已有的安装' })
        await runtimeOption.waitFor()
        assert.doesNotMatch(await dialog.textContent(), /b0c373d1|392d425d|Agent default setup|Agent 默认配置/)
        await page.screenshot({ path: `${shots}/agent-default-runtime-${locale}-${width}.png`, animations: 'disabled' })
        await runtimeOption.click()
        assert.equal(await save.isDisabled(), true)
        await dialog.getByRole('button', { name: 'Model', exact: true }).click()
        assert.equal(await dialog.getByRole('option').count(), 2)
        await dialog.getByRole('option', { name: 'Preferred model' }).click()
      }
      await page.screenshot({ path: `${shots}/agent-default-model-${locale}-${width}.png`, animations: 'disabled' })
      await save.click()
      await dialog.waitFor({ state: 'hidden' })
      assert.deepEqual(saved, { runtime_profile_id: 'runtime-1', session_config: [model] })
      await agent.getByRole('button', { name: en ? 'Use in this Project' : '在本项目中独立使用' }).click()
      await page.getByRole('button', { name: en ? 'Conversation settings · 1' : '对话设置 · 1' }).click()
      await page.getByRole('dialog').getByText('Preferred model', { exact: true }).waitFor()
    } finally {
      await page.close()
    }
  })
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 390]]) {
  test(`Project chat and Rooms show the actual names of message authors (${locale}, ${theme}, ${width})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(7000)
    try {
      await page.addInitScript(([nextLocale, nextTheme, projectId]) => {
        localStorage.setItem('rainver:locale', nextLocale)
        localStorage.setItem('rainver:theme', nextTheme)
        localStorage.setItem(`project.sidecar.${projectId}.open`, String(!location.pathname.endsWith('/rooms')))
      }, [locale, theme, project.id])
      await mockApi(page)
      const messages = [
        { id: 'author-1', user_id: 'user-collab', author_display_name: 'Avery', content: 'I will review the applications.' },
        { id: 'author-2', user_id: 'user-earlier-member', author_display_name: '周然', content: 'The next deadline is Monday.' },
      ].map(message => ({ ...message, role: 'user', space_id: space.id, session_id: conversation.id, created_at: now }))
      await page.route(`**/api/v1/rooms/${mainline.id}/conversations/${conversation.id}/messages?*`, route => route.fulfill({
        json: { ...pageOf(messages), conversation, task_group_ids: [], queued: [] },
      }))
      await page.goto(`${baseUrl}${base}/board`)
      if (width < 1024) await page.getByRole('button', { name: /打开.*对话/ }).first().click()
      const sidecar = page.getByTestId('project-chat-sidecar')
      for (const message of messages) {
        const bubble = sidecar.locator('[data-role="user"]').filter({ hasText: message.content })
        await bubble.getByText(message.author_display_name, { exact: true }).waitFor()
      }
      await page.screenshot({ path: `${shots}/author-names-sidecar-${locale}-${theme}.png`, animations: 'disabled' })
      await sidecar.getByRole('link', { name: locale === 'en' ? 'Open in Room' : '在 Room 中打开' }).click()
      await page.waitForURL(url => url.pathname.endsWith('/rooms') && url.searchParams.get('conversation') === conversation.id)
      await page.reload()
      await sidecar.waitFor({ state: 'hidden' })
      const timeline = page.getByRole('main', { name: 'Conversation' }).getByRole('log')
      for (const message of messages) {
        const bubble = timeline.locator('[data-role="user"]').filter({ hasText: message.content })
        await bubble.getByText(message.author_display_name, { exact: true }).waitFor()
      }
      await page.screenshot({ path: `${shots}/author-names-room-${locale}-${theme}.png`, animations: 'disabled' })
    } finally { await page.close() }
  })
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 390]]) {
  test(`Long conversation drafts open in an editor (${locale}, ${theme}, ${width})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(7000)
    try {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      await page.addInitScript(([nextLocale, nextTheme]) => {
        localStorage.setItem('rainver:locale', nextLocale)
        if (nextTheme === 'light') localStorage.setItem('rainver:theme', 'light')
      }, [locale, theme])
      await mockApi(page)
      await page.route('**/api/v1/agents/agent-reviewer/conversation-backends*', route => route.fulfill({
        json: { options: [{ runtime_profile_id: 'runtime-1', runtime_key: 'opencode', name: 'Managed', usable: true }], binding: null },
      }))
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR5sAAAAASUVORK5CYII=', 'base64')
      await page.route('**/api/v1/conversation-inputs/media', route => route.fulfill({
        json: { media_id: 'draft-image', filename: 'draft.png', media_type: 'image/png',
          byte_size: png.length, sha256: 'a'.repeat(64), expires_at: '2099-01-01T00:00:00Z' },
      }))
      await page.route('**/api/v1/conversation-inputs/media/draft-image', route => route.fulfill({
        contentType: 'image/png', body: png,
      }))
      const editLabel = locale === 'en' ? 'Edit message draft' : '编辑消息草稿'
      // 16 lines: the length at which a paste becomes a separate draft instead of editor text.
      const text = Array.from({ length: 16 }, (_, index) => `Pasted line ${index + 1}: notes to review before sending.`).join('\n')
      for (const surface of surfaces.filter(({ name }) => name === 'conversation' || name === 'agent-chat')) {
        await page.goto(baseUrl + surface.path)
        const fieldSelector = surface.name === 'conversation' ? '[contenteditable="true"]' : 'textarea:enabled'
        const composer = page.locator('[data-conversation-input]').filter({ has: page.locator(fieldSelector) })
        const field = composer.locator(fieldSelector)
        await field.waitFor()
        await field.click()
        if (surface.name === 'conversation') {
          for (let line = 0; line < 12; line += 1) {
            await page.keyboard.insertText('Typed line')
            await page.keyboard.press('Shift+Enter')
          }
          const { clientHeight, scrollHeight } = await field.evaluate(element => ({
            clientHeight: element.clientHeight, scrollHeight: element.scrollHeight,
          }))
          assert.ok(clientHeight <= 160 && scrollHeight > clientHeight, 'Room text scrolls inside the capped editor')
          await field.fill('')
        }
        await page.evaluate(value => navigator.clipboard.writeText(value), text)
        await page.keyboard.press('Control+v')

        const preview = composer.getByRole('button', { name: editLabel })
        await preview.waitFor()
        assert.match(await preview.innerText(), /Pasted line 1/)
        await composer.locator('input[type=file]').setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer: png })
        const attachment = composer.getByAltText('draft.png')
        await attachment.waitFor()
        await composer.getByRole('button', { name: locale === 'en' ? 'Remove draft.png' : '移除 draft.png' }).waitFor()
        assert.equal(await composer.locator('[data-conversation-attachments]').getByRole('button', { name: editLabel }).count(), 1)
        assert.equal(await field.isVisible(), true)
        await field.click()
        await page.keyboard.insertText('Separate message')
        assert.match(await field.evaluate(element => element.value ?? element.innerText), /Separate message/)
        assert.doesNotMatch(await field.evaluate(element => element.value ?? element.innerText), /Pasted line/)
        assert.ok(await composer.getByRole('button', { name: locale === 'en' ? 'Send' : '发送', exact: true }).isVisible())
        await page.screenshot({ path: `${shots}/${surface.name}-long-draft-${locale}-${theme}-${width}.png` })

        await preview.click()
        const dialog = page.getByRole('dialog', { name: editLabel })
        const expanded = dialog.locator('textarea, [contenteditable="true"]')
        await expanded.waitFor()
        assert.match(await expanded.evaluate(element => element.value ?? element.innerText), /Pasted line 15/)
        await page.waitForFunction(() => document.activeElement?.matches('[role="dialog"] textarea, [role="dialog"] [contenteditable="true"]'))
        await page.screenshot({ path: `${shots}/${surface.name}-draft-editor-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        await page.keyboard.press('Control+End')
        await page.keyboard.press('Enter')
        await page.keyboard.insertText('Revised in the dialog')
        assert.match(await expanded.evaluate(element => element.value ?? element.innerText), /\nRevised in the dialog$/)
        await dialog.getByRole('button', { name: locale === 'en' ? 'Done' : '完成' }).click()
        await dialog.waitFor({ state: 'hidden' })
        await preview.click()
        await expanded.waitFor()
        assert.match(await expanded.evaluate(element => element.value ?? element.innerText), /Revised in the dialog$/)
        await dialog.getByRole('button', { name: locale === 'en' ? 'Done' : '完成' }).click()
        if (surface.name === 'conversation') {
          await page.goto(baseUrl + surface.path.replace(conversation.id, runningConversation.id))
          await field.waitFor()
          assert.equal(await attachment.count(), 0)
          await page.goto(baseUrl + surface.path)
          await attachment.waitFor()
          await preview.waitFor()
          assert.match(await field.evaluate(element => element.innerText), /Separate message/)
        }
      }
    } finally {
      await page.close()
    }
  })
}

for (const locale of ['en', 'zh-CN']) {
  for (const theme of ['dark', 'light']) {
    test(`Project Agents and Rooms render without overflow (${locale}, ${theme})`, async () => {
      for (const width of [390, 1280]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
        try {
          await page.addInitScript(([nextLocale, nextTheme]) => {
            localStorage.setItem('rainver:locale', nextLocale)
            if (nextTheme === 'light') localStorage.setItem('rainver:theme', 'light')
          }, [locale, theme])
          const activity = await mockApi(page)
          for (const surface of surfaces) {
            await page.goto(baseUrl + surface.path)
            await page.locator(surface.ready).first().waitFor({ timeout: 15_000 })
            await page.evaluate(() => document.fonts.ready)
            const overflow = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }))
            assert.ok(overflow.document <= overflow.viewport + 1, JSON.stringify({ surface: surface.name, width, locale, theme, ...overflow }))
            if (surface.name === 'rooms') {
              await assertRunningCentered(page.getByRole('link', { name: /Running review/ }), locale)
            }
            if (surface.name === 'room-conversations') {
              await assertRunningCentered(page.getByRole('button', { name: /Running review/ }), locale)
            }
            await page.screenshot({ path: `${shots}/${surface.name}-${locale}-${theme}-${width}.png`, fullPage: false })
            if (surface.name === 'room-conversations') {
              const rows = page.getByRole('navigation', { name: locale === 'en' ? 'Conversations' : '对话' }).getByRole('button')
              assert.match(await rows.first().innerText(), /Running review/)
              const cardBounds = await page.getByRole('navigation', { name: locale === 'en' ? 'Conversations' : '对话' })
                .locator(':scope > div').evaluateAll(cards => cards.map(card => card.getBoundingClientRect().toJSON()))
              assert.ok(cardBounds.length >= 2)
              assert.ok(cardBounds[1].top - cardBounds[0].bottom >= 8, 'Conversation cards should have visible spacing')
              assert.equal(await rows.first().getByRole('status').count(), 1)
              assert.equal(await rows.first().getByRole('status', { name: locale === 'en' ? 'Unread conversation' : '对话有未读内容' }).count(), 0)
              activity.finished = true
              await page.getByRole('button', { name: locale === 'en' ? 'Refresh' : '刷新', exact: true }).click()
              await rows.first().getByRole('status', { name: locale === 'en' ? 'Unread conversation' : '对话有未读内容' }).waitFor()
              assert.equal(await rows.first().getByRole('status').count(), 1)
              await page.screenshot({ path: `${shots}/completed-unread-${locale}-${theme}-${width}.png`, fullPage: false })
              activity.finished = false

              const tabs = page.getByRole('tablist').getByRole('tab')
              assert.equal(await tabs.count(), 4)
              const bounds = await tabs.evaluateAll(elements => elements.map(element => {
                const { top, right, bottom, left } = element.getBoundingClientRect()
                return { top, right, bottom, left }
              }))
              assert.ok(bounds.every(tab => tab.left >= 0 && tab.right <= width), JSON.stringify(bounds))
              assert.equal(bounds[0].top, bounds[1].top)
              assert.equal(bounds[2].top, bounds[3].top)
              if (width === 390) assert.ok(bounds[2].top >= bounds[0].bottom)
              else assert.equal(bounds[0].top, bounds[2].top)

              const recycleBin = page.getByRole('tab', { name: locale === 'en' ? 'Recycle bin' : '回收站' })
              await tabs.nth(1).focus()
              await page.keyboard.press('ArrowRight')
              await page.getByText('Deleted literature notes', { exact: true }).waitFor()
              assert.equal(await recycleBin.getAttribute('aria-selected'), 'true')
              assert.ok(await recycleBin.evaluate(tab => tab === document.activeElement))
              await page.screenshot({ path: `${shots}/room-recycle-bin-${locale}-${theme}-${width}.png` })
              await tabs.first().click()
              await rows.first().waitFor()
            }
            if (surface.name === 'room-members') {
              // The Members view's own approval says whether the invitee is given the earlier conversations.
              const notice = page.getByText(locale === 'en' ? 'Earlier conversations stay with the current members; a new shared conversation opens.' : '之前的对话仍只对现有成员可见；将开启一个新的共享对话。')
              await notice.waitFor()
              await notice.scrollIntoViewIfNeeded()
              await page.screenshot({ path: `${shots}/room-members-approval-${locale}-${theme}-${width}.png`, fullPage: false })
            }
            // An Agent on the Project's list (answered by its single-entry read) gets no "not on the list" notice.
            if (surface.noWarning) assert.equal(await page.getByTestId('not-in-project').count(), 0, `${surface.name} ${locale} ${theme} ${width}`)
            if (surface.dialog) {
              await page.locator(surface.dialog).first().click()
              await page.getByRole('dialog').waitFor()
              await page.waitForTimeout(300)
              await page.screenshot({ path: `${shots}/${surface.name}-dialog-${locale}-${theme}-${width}.png`, fullPage: false })
              if (surface.name === 'room-members') {
                const add = page.getByRole('dialog').getByText('Literature Scout').locator('../../..').getByRole('button', {name: locale === 'en' ? 'Add' : '添加', exact:true})
                await add.click()
                const confirmation = page.getByRole('dialog').filter({hasText: locale === 'en' ? 'Original Project instructions' : '跨项目运行不带入'})
                await confirmation.waitFor()
                await page.screenshot({path:`${shots}/room-use-confirm-${locale}-${theme}-${width}.png`,fullPage:false,animations:'disabled'})
                const submitted = page.waitForResponse(response => response.url().endsWith('/actions/room.agent.add'))
                await confirmation.getByRole('button',{name:locale==='en'?'Share and add':'共享并添加',exact:true}).click()
                await submitted
                await page.getByRole('dialog').waitFor({state:'hidden'})
                assert.deepEqual(activity.added.at(-1),{room_id:mainline.id,agent_id:'agent-scout',share_private_with_member_ids:['user-dana'],confirm_room_share:true,restore_workspace:false})
                const authorize = page.getByRole('button',{name:locale==='en'?'Authorize members':'授权成员',exact:true})
                await authorize.click()
                const renewed = page.getByRole('dialog').filter({hasText:locale==='en'?'Original Project instructions':'跨项目运行不带入'})
                await renewed.waitFor()
                await page.screenshot({path:`${shots}/room-member-authorization-${locale}-${theme}-${width}.png`,fullPage:false,animations:'disabled'})
                const authorized = page.waitForResponse(response => response.url().endsWith('/actions/room.agent.add'))
                await renewed.getByRole('button',{name:locale==='en'?'Share and add':'共享并添加',exact:true}).click()
                await authorized
                await page.getByRole('dialog').waitFor({state:'hidden'})
                assert.equal(activity.added.at(-1).agent_id,'agent-room-only')
              } else {
                await page.keyboard.press('Escape')
              }
            }
          }
          // A vanished Room never produces an empty room= deep link.
          activity.emptyRooms = true
          await page.goto(baseUrl + `${base}/agents`)
          const emptyRoomEntry = page.getByTestId('project-agent-agent-room-only')
          await emptyRoomEntry.waitFor()
          assert.equal(await emptyRoomEntry.getByRole('link').first().getAttribute('href'), `${base}/rooms`)
          await emptyRoomEntry.getByRole('link').first().click()
          await page.getByText('Paper review with a deliberately long Room name', {exact:true}).waitFor()
          activity.emptyRooms = false
          // Two views of one conversation tab: a Project Agent is not a Room member.
          await page.goto(baseUrl + `${base}/agents`)
          await page.locator(surfaces[0].ready).first().waitFor({ timeout: 15_000 })
          const nav = page.locator('[data-project-area-content]').getByRole('navigation', { name: locale === 'en' ? 'Conversation views' : '对话视图' })
          assert.equal(await nav.locator(`a[href$="${base}/agents"]`).count(), 1)
          assert.equal(await nav.locator(`a[href$="${base}/rooms"]`).count(), 1)
          assert.equal(await nav.locator('[aria-current="page"]').getAttribute('href'), `${base}/agents`)
        } finally {
          await page.close()
        }
      }
    })
  }
}

for (const locale of ['en', 'zh-CN']) {
  for (const theme of ['dark', 'light']) {
    test(`Imported history folds tools and retains record picks (${locale}, ${theme})`, async () => {
      for (const width of [390, 1280]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
        try {
          await page.addInitScript(([locale, theme]) => {
            localStorage.setItem('rainver:locale', locale)
            localStorage.setItem('rainver:theme', theme)
            localStorage.setItem('project.sidecar.project-collab.open', 'false')
          }, [locale, theme])
          await mockApi(page)
          const imported = { id: 'imported-folding', space_id: space.id, project_id: project.id, title: 'Review the parser',
            runtime_key: 'codex_cli', cwd: '/work/atlas', visibility: 'private', access_level: 'full',
            load_state: 'partial', source_state: 'gone', record_count: 5, last_record_at: now }
          const statusLabels = locale === 'en'
            ? ['Read-only', 'Only you', 'Partial import', 'No longer on host']
            : ['只读', '仅自己可见', '部分导入', '主机上已不存在']
          const record = (id, kind, overrides = {}) => ({ id, kind, sequence: 0, text: null, tool_name: null, tool_status: null,
            tool_input: null, tool_output: null, raw_json: null, truncated: false, ...overrides })
          const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAPAAAABmCAIAAAB6CIubAAABlUlEQVR4nO3bwQ0BYRRG0elFA+pQgCr0a21tJRIrCz1MGM91klPA5/03drPs9gfIWL6+AN5I0KQImhRBkyJoUgRNiqBJETQpgiZF0KQImhRBkyJoUgRNiqBJETQpgiZF0KQs98cTMgRNiqBJETQpgiZF0KQImhRBkyJoUgRNiqBJETQpgiZF0KQImhRBkyJoUgRNiqBJWRP0+XKDDWwUNIwlaFIETYqgWel0vH7ailWCZiVBkyJoUgRNiqBJETQpgiZF0KQImhRBkyJoD5Ay856CFnTqnoIWdOqeghZ06p6CFnTqnoIWdOqePpJlro2C/lEz/1Hs/P4/9I+a+QB2Cjr1AHYKOvUAdgo69QB2jgt65g+z8z93CtrO1E5B25naKWg7UzsFbWdqp6DtTO0UtJ2pnYK2M7VT0HamdgraztROQduZ2iloO1M7BW1naqeg7UztFLSdqZ0+kmWujYKGsQRNiqBJETQpgiZF0KQImhRBkyJoUgRNiqBJETQpgiZF0KQImhRBkyJoUgRNiqBJETQpgiblBcdrPj20r+fTAAAAAElFTkSuQmCC'
          const records = [
            record('user', 'user_message', { text: `Please review the parser and check its tests.\n![Chart](data:image/png;base64,${imageData})` }),
            record('tool-read', 'tool_call', { tool_name: 'Read', tool_status: 'completed', tool_input: JSON.stringify({ file_path: 'src/parser.ts' }), tool_output: 'Parser contents' }),
            record('tool-test', 'tool_call', { tool_name: 'Bash', tool_status: 'completed', tool_input: 'pnpm test', tool_output: 'All parser tests passed.' }),
            record('answer', 'agent_message', { text: 'The parser handles the tested cases correctly.', raw_json: { images: [{ mime_type: 'image/png', data: imageData }] } }),
            record('plan', 'plan', { raw_json: '[{"step":"Check edge cases","status":"completed"}]' }),
          ]
          await page.route('**/api/v1/projects/*/imported-sessions', route => route.fulfill({ json: { sessions: [imported] } }))
          await page.route('**/api/v1/projects/*/imported-sessions/extraction', route => route.fulfill({ json: { records: 0, sessions: 0 } }))
          await page.route('**/api/v1/imported-sessions/imported-folding', route => route.fulfill({ json: { session: imported, records, truncated: false } }))
          await page.goto(`${baseUrl}${base}/conversations`)
          const entry = page.getByTestId('imported-session-imported-folding')
          const systemTab = page.getByRole('tab', { name: locale === 'en' ? 'Rainver conversations' : '系统内对话' })
          const importedTab = page.getByRole('tab', { name: locale === 'en' ? 'Imported conversations' : '导入的对话' })
          assert.equal(await systemTab.getAttribute('aria-selected'), 'true')
          await page.getByTestId('conversation-session-1').waitFor()
          assert.equal(await entry.count(), 0)
          await page.screenshot({ path: `${shots}/system-conversations-${locale}-${theme}-${width}.png` })
          await systemTab.focus()
          await page.keyboard.press('ArrowRight')
          await entry.waitFor()
          assert.equal(await importedTab.getAttribute('aria-selected'), 'true')
          assert.equal(await page.getByTestId('conversation-session-1').count(), 0)
          for (const label of statusLabels) await entry.getByText(label, { exact: true }).waitFor()
          await entry.scrollIntoViewIfNeeded()
          await page.screenshot({ path: `${shots}/imported-entry-${locale}-${theme}-${width}.png` })
          await entry.click()
          await page.getByRole('heading', { name: imported.title }).waitFor()
          for (const label of statusLabels) await page.getByText(label, { exact: true }).waitFor()
          const overview = page.getByRole('button', { name: locale === 'en' ? 'Files and commands' : '文件与命令' })
          assert.equal(await overview.getAttribute('aria-expanded'), 'false')
          await overview.focus()
          await page.keyboard.press('Enter')
          await page.getByRole('heading', { name: locale === 'en' ? 'Files touched' : '涉及的文件' }).waitFor()
          await page.getByText('src/parser.ts', { exact: true }).waitFor()
          await page.screenshot({ animations: 'disabled', path: `${shots}/imported-overview-${locale}-${theme}-${width}.png` })
          await page.keyboard.press('Escape')
          await overview.and(page.locator(':focus')).waitFor()
          const activity = page.getByTestId('imported-activity').first()
          const toggle = activity.getByRole('button').first()
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
          await page.getByText('The parser handles the tested cases correctly.', { exact: true }).waitFor()
          const userBubble = page.locator('[data-role="user"] > div').first()
          const agentBubble = page.locator('[data-role="agent"] > div').first()
          for (const bubble of [userBubble, agentBubble]) {
            const picture = bubble.getByRole('img')
            await picture.scrollIntoViewIfNeeded()
            assert.equal(await picture.evaluate(async img => { await img.decode(); return img.naturalWidth }), 240)
          }
          assert.ok((await userBubble.boundingBox()).x > (await agentBubble.boundingBox()).x)
          assert.equal(await page.getByText('data:image/png;base64,', { exact: false }).count(), 0)
          assert.equal(await page.getByText('All parser tests passed.', { exact: true }).count(), 0)
          await page.screenshot({ path: `${shots}/imported-collapsed-${locale}-${theme}-${width}.png` })
          await toggle.focus()
          await page.keyboard.press('Enter')
          const tool = activity.getByRole('button', { name: /Read/ })
          assert.equal(await tool.getAttribute('aria-expanded'), 'false')
          await tool.focus()
          await page.keyboard.press('Space')
          await activity.getByText('Parser contents', { exact: true }).waitFor()
          const pickLabel = locale === 'en' ? 'Pick this record' : '选择这条记录'
          const pick = activity.getByRole('checkbox', { name: pickLabel }).first()
          await pick.focus()
          await page.keyboard.press('Space')
          assert.equal(await pick.isChecked(), true)
          await page.screenshot({ path: `${shots}/imported-expanded-${locale}-${theme}-${width}.png` })
          await toggle.click()
          assert.match(await toggle.innerText(), /1/)
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
          await toggle.click()
          assert.equal(await activity.getByRole('checkbox', { name: pickLabel }).first().isChecked(), true)
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'no horizontal overflow')
          await page.locator('[data-project-area-content]').getByRole('link', { name: 'Conversations', exact: true }).click()
          await entry.waitFor()
          assert.equal(await importedTab.getAttribute('aria-selected'), 'true')
        } finally { await page.close() }
      }
    })
  }
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 1280], ['en', 'light', 390], ['zh-CN', 'dark', 390]]) {
  test(`Codex import explains writer locks beside retry controls (${locale} ${theme} ${width})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.project-collab.open', 'false')
      }, [locale, theme])
      await mockApi(page)
      const imported = { id: 'imported-busy', space_id: space.id, project_id: project.id, title: 'Codex parser review', runtime_key: 'codex_cli',
        cwd: '/work/parser', visibility: 'space_shared', access_level: 'full', source_state: 'present', load_state: 'partial', record_count: 1,
        last_record_at: now, last_error: '{"data":{"reason":"thread_active_writer"}}' }
      const folder = { id: 'folder-busy', name: 'Parser workspace', status: 'active', kind: 'code', created_at: now,
        snapshot_retention_days: null, snapshot_max_count: null }
      const location = { id: 'location-busy', execution_host_kind: 'remote', execution_ready: true, status: 'active', display_path: '/work/parser' }
      await page.route('**/api/v1/projects/*/folders/folder-busy', route => route.fulfill({ json: folder }))
      await page.route('**/api/v1/projects/*/folders/folder-busy/locations', route => route.fulfill({ json: [location] }))
      await page.route('**/api/v1/workspace-locations/location-busy/ambient-sessions/offer', route => route.fulfill({ json: { policy: { entries: [] },
        counts: [{ location_id: location.id, runtime_key: 'codex_cli', installation: 'own', session_count: 1, error: null }] } }))
      let deleted = 0
      await page.route('**/api/v1/workspace-locations/location-busy/ambient-sessions', route => route.fulfill({ json: { sessions: deleted ? [] : [imported] } }))
      await page.route('**/api/v1/imported-sessions/delete', route => {
        assert.equal(route.request().method(), 'POST')
        assert.deepEqual(route.request().postDataJSON(), { session_ids: [imported.id] })
        deleted++
        return route.fulfill({ json: { status: 'succeeded', data: { deleted: 1 } } })
      })
      await page.route('**/api/v1/imported-sessions/imported-busy', route => route.fulfill(deleted ? { status: 404, json: {} } : { json: { session: imported,
        records: [{ id: 'kept', kind: 'user_message', text: 'Existing history remains readable', sequence: 0 }], truncated: false } }))
      await page.goto(`${baseUrl}${base}/imported-sessions/imported-busy`)
      await page.getByRole('alert').waitFor()
      await page.getByText('Existing history remains readable', { exact: true }).waitFor()
      await page.screenshot({ path: `${shots}/import-busy-transcript-${locale}-${theme}-${width}.png` })
      await page.goto(`${baseUrl}${base}/folders/folder-busy`)
      const panel = page.getByTestId('ambient-import-panel')
      await panel.getByRole('button', { name: locale === 'en' ? /^Who can read it/ : /^谁可以阅读/ }).waitFor()
      const consent = panel.getByText(locale === 'en'
        ? 'Project shared — members can read it. Extraction can propose Brief updates for review.'
        : '项目共享：项目成员可阅读。提取结果可作为简报更新提案，供审核。', { exact: true }).filter({ visible: true })
      await consent.last().waitFor()
      assert.equal(await consent.last().evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
      const notice = panel.getByRole('alert')
      await notice.waitFor()
      await panel.getByText(locale === 'en' ? 'Session in use' : '会话被占用', { exact: true }).waitFor()
      await notice.scrollIntoViewIfNeeded()
      assert.match(await notice.innerText(), locale === 'en' ? /Deleting imported history will not release/ : /删除已导入的历史不会解除占用/)
      assert.equal(await panel.getByRole('button', { name: locale === 'en' ? 'Import recent' : '导入近期会话' }).isEnabled(), true)
      assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'import settings fit within their card')
      await page.screenshot({ path: `${shots}/import-busy-settings-${locale}-${theme}-${width}.png` })
      await panel.getByRole('checkbox', { name: 'Select Codex parser review' }).check()
      const trigger = panel.getByRole('button', { name: locale === 'en' ? 'Delete 1' : '删除 1 项' })
      await trigger.focus()
      await page.keyboard.press('Enter')
      const confirm = page.getByRole('dialog', { name: locale === 'en' ? 'Delete 1 imported session?' : '删除 1 个已导入会话？' })
      await confirm.waitFor()
      assert.match(await confirm.innerText(), locale === 'en' ? /only copy/ : /唯一的副本/)
      await page.screenshot({ path: `${shots}/import-delete-confirm-${locale}-${theme}-${width}.png`, animations: "disabled" })
      await page.keyboard.press('Escape')
      await confirm.waitFor({ state: 'hidden' })
      await page.waitForFunction(() => document.activeElement?.textContent?.match(/Delete 1|删除 1 项/))
      assert.equal(deleted, 0)
      await trigger.click()
      await confirm.getByRole('button', { name: locale === 'en' ? 'Delete' : '删除', exact: true }).click()
      await trigger.waitFor({ state: 'hidden' })
      await page.waitForFunction(() => document.activeElement?.querySelector('h3')?.textContent === 'Imported CLI history')
      assert.equal(deleted, 1)
      await page.goto(`${baseUrl}${base}/imported-sessions/imported-busy`)
      await page.getByText('This imported session is not available.').waitFor()
      assert.equal(await page.getByText('Existing history remains readable', { exact: true }).count(), 0)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    } finally { await page.close() }
  })
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 1280], ['en', 'light', 390], ['zh-CN', 'dark', 390]]) {
  test(`History reminder keeps a manual entry and folder controls (${locale} ${theme} ${width})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 700 : 900 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.project-collab.open', 'false')
      }, [locale, theme])
      await mockApi(page)
      const folder = { id: 'folder-history', name: 'Parser workspace', status: 'active', kind: 'code', created_at: now }
      const location = { id: 'location-history', project_folder_id: folder.id, execution_host_kind: 'remote', execution_ready: true, status: 'active', display_path: '/work/parser' }
      let reminder = { enabled: true, snoozed_until: null }
      await page.route(/\/api\/v1\/projects\/[^/]+\/folders(?:\?.*)?$/, route => route.fulfill({ json: pageOf([folder]) }))
      await page.route('**/api/v1/projects/*/folders/folder-history', route => route.fulfill({ json: folder }))
      await page.route('**/api/v1/projects/*/folders/folder-history/locations', route => route.fulfill({ json: [location] }))
      await page.route('**/api/v1/workspace-locations/location-history/ambient-sessions/offer', route => route.fulfill({ json: {
        policy: { entries: [], offered_at: now, reminder },
        counts: [{ location_id: location.id, runtime_key: 'codex_cli', installation: 'own', session_count: 2,
          oldest_updated_at: now, newest_updated_at: now, error: null }],
        attention: { new_sessions: 2, updated_sessions: 1, incomplete_sessions: 1, uncertain: false },
      } }))
      await page.route('**/api/v1/workspace-locations/location-history/ambient-sessions', route => route.fulfill({ json: { sessions: [] } }))
      await page.route(/\/ambient-sessions\/candidates\?/, route => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor')
        return route.fulfill({ json: cursor ? {
          sessions: [{ session_id: 'old', title: 'Initial design', updated_at: '2024-01-10T09:00:00Z' }],
          next_cursor: null,
        } : {
          sessions: [
            { session_id: 'parser', title: 'Parser review', updated_at: now },
            { session_id: 'docs', title: 'Document the workspace setup and explain how to reproduce the folder checks', updated_at: now },
            ...Array.from({ length: 14 }, (_, i) => ({ session_id: `extra-${i}`, title: `Workspace notes ${i + 1}`, updated_at: now })),
          ],
          next_cursor: { vendor_cursor: 'older', offset: 0 },
        } })
      })
      await page.route('**/api/v1/workspace-locations/location-history/ambient-sessions/reminder', async route => {
        const { mode } = route.request().postDataJSON()
        reminder = { enabled: mode !== 'never', snoozed_until: mode === 'later' ? '2999-01-01T00:00:00Z' : null }
        await route.fulfill({ json: { status: 'succeeded', data: { policy: { entries: [], offered_at: now, reminder } } } })
      })
      await page.goto(`${baseUrl}${base}`)
      const banner = page.getByTestId('ambient-import-banner')
      await banner.waitFor()
      await banner.scrollIntoViewIfNeeded()
      assert.ok(await banner.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await page.screenshot({ path: `${shots}/history-reminder-${locale}-${theme}-${width}.png` })
      await banner.getByRole('button', { name: locale === 'en' ? 'Don’t remind for this folder' : '此文件夹不再提醒' }).click()
      await banner.waitFor({ state: 'detached' })
      await page.goto(`${baseUrl}${base}/conversations`)
      const manual = page.getByTestId('ambient-import-entry')
      await manual.getByRole('button').waitFor()
      await page.screenshot({ path: `${shots}/history-entry-${locale}-${theme}-${width}.png` })
      await manual.getByRole('button').click()
      await page.getByRole('dialog').getByRole('link').click()
      const panel = page.getByTestId('ambient-import-panel')
      const enable = panel.getByRole('button', { name: locale === 'en' ? 'Enable reminders' : '开启提醒' })
      await enable.waitFor()
      await enable.click()
      await panel.getByRole('button', { name: locale === 'en' ? 'Turn off reminders' : '关闭提醒' }).waitFor()
      await panel.scrollIntoViewIfNeeded()
      const chooser = panel.getByRole('button', { name: locale === 'en' ? 'Browse local conversations' : '浏览本地会话' })
      await chooser.scrollIntoViewIfNeeded()
      await chooser.and(page.locator(':enabled')).waitFor()
      assert.equal(await panel.getByRole('button', { name: locale === 'en' ? 'Import recent' : '导入近期会话' }).isVisible(), true)
      await page.screenshot({ path: `${shots}/history-settings-${locale}-${theme}-${width}.png` })
      await chooser.click()
      const picker = page.getByRole('dialog')
      const firstSession = picker.getByRole('checkbox', { name: /Parser review/ })
      await firstSession.waitFor()
      const importSelected = picker.getByRole('button', { name: locale === 'en' ? /Import selected/ : /导入所选会话/ })
      assert.equal(await importSelected.isEnabled(), false)
      await firstSession.focus()
      await page.keyboard.press('Space')
      await picker.getByRole('button', { name: locale === 'en' ? 'Load more' : '加载更多' }).click()
      const beforeScroll = await importSelected.boundingBox()
      const olderSession = picker.getByRole('checkbox', { name: /Initial design/ })
      await olderSession.check()
      const afterScroll = await importSelected.boundingBox()
      assert.ok(afterScroll.y + afterScroll.height <= page.viewportSize().height)
      assert.ok(Math.abs(beforeScroll.y - afterScroll.y) <= 1, 'scrolling the history does not move the import action')
      assert.equal(await firstSession.isChecked(), true)
      assert.match(await importSelected.innerText(), /2/)
      await importSelected.scrollIntoViewIfNeeded()
      await page.screenshot({ animations: 'disabled', path: `${shots}/history-picker-${locale}-${theme}-${width}.png` })
      await page.keyboard.press('Escape')
      await picker.waitFor({ state: 'hidden' })
      await chooser.and(page.locator(':focus')).waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    } finally { await page.close() }
  })
}

for (const [locale, theme, width, count] of [['en', 'dark', 1280, 1], ['zh-CN', 'light', 390, 1], ['en', 'light', 390, 2], ['zh-CN', 'dark', 1280, 2]]) {
  test(`Conversation settings use one closed entry (${locale} ${theme} ${width} ${count} Agents)`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.project-collab.open', 'false')
      }, [locale, theme])
      await mockApi(page)
      const agents = detail.agent_members.slice(0, count)
      await page.route('**/api/v1/rooms/room-main', route => route.fulfill({ json: { ...detail, agent_members: agents } }))
      // An initialized conversation reports its participants; N in the entry counts them.
      const pins = agents.map(member => ({ agent_id: member.agent_id, runtime_profile_id: 'runtime-settings', runtime_key: 'codex_cli', runtime_installation: 'codex' }))
      await page.route(`**/api/v1/sessions/${conversation.id}/execution-context`, route => route.fulfill({ json: {
        summary: { session_id: conversation.id, state: 'initialized', participant_agent_ids: agents.map(member => member.agent_id), host: null, runtime: pins[0], runtimes: pins,
          primary: null, attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: true, blocked_reason: null },
        available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
      } }))
      await page.route(`**/api/v1/runtime-context/room-conversations/${conversation.id}/retrieval`, route => route.fulfill({ json: {
        work_context_scope_id: null, enabled: false, preferred_domains: [], setup_version: null,
      } }))
      await page.route('**/api/v1/agents/*/conversation-backends?*', route => route.fulfill({ json: {
        options: [{ runtime_profile_id: 'runtime-settings', runtime_key: 'codex_cli', name: 'Codex CLI', usable: true, model_name: null,
          session_config_options: [
            { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', current_value: 'sol', options: [
              { value: 'sol', name: '6.1 Sol', description: null, group: null }, { value: 'other', name: 'Other model', description: null, group: null },
            ] },
            { id: 'fast', name: 'Fast mode', description: null, category: 'model_config', type: 'boolean', current_value: false },
          ] }], binding: { runtime_profile_id: 'runtime-settings', runtime_key: 'codex_cli' }, session_config: [],
      } }))
      await page.goto(`${baseUrl}${base}/rooms?room=room-main&conversation=${conversation.id}`)
      const trigger = page.getByRole('button', { name: locale === 'en' ? `Conversation settings · ${count}` : `对话设置 · ${count}`, exact: true })
      await trigger.waitFor()
      assert.equal(await page.getByRole('switch', { name: 'Fast mode' }).count(), 0)
      await trigger.scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${shots}/run-settings-entry-${locale}-${theme}-${width}-${count}.png` })
      await trigger.click()
      const dialog = page.getByRole('dialog', { name: locale === 'en' ? 'Conversation settings' : '对话设置', exact: true })
      await dialog.waitFor()
      await dialog.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {}))))
      assert.ok(await dialog.evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }))
      // Every participant keeps its model control mounted; a single participant opens with all parameters,
      // several show other parameters one Agent at a time on request.
      assert.equal(await dialog.getByRole('button', { name: 'Model', exact: true }).count(), count)
      assert.equal(await dialog.getByRole('switch', { name: 'Fast mode' }).count(), count === 1 ? 1 : 0)
      if (count > 1) {
        // The whole row is the pointer target; its labelled button is the keyboard control.
        const more = dialog.getByRole('button', { name: new RegExp(`· ${agents[1].agent_name}$`) })
        await more.focus(); await more.press('Enter')
        assert.equal(await more.getAttribute('aria-expanded'), 'true')
        await dialog.getByRole('switch', { name: 'Fast mode' }).waitFor()
        assert.equal(await dialog.getByRole('switch', { name: 'Fast mode' }).count(), 1)
      }
      assert.equal(await dialog.locator('details').count(), 0)
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await page.screenshot({ path: `${shots}/run-settings-dialog-${locale}-${theme}-${width}-${count}.png` })
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
      assert.ok(await trigger.isVisible())
    } finally { await page.close() }
  })
}

// The Shell's quick-capture control floats at the lower right of the Project's
// middle content, outside the Project chat. The chat footer keeps no empty
// reservation for it, and the control follows the content edge as the chat
// opens, closes and is resized.
for (const [locale, theme] of [['en', 'dark'], ['zh-CN', 'light']]) {
  test(`Quick capture floats beside the Project chat, not inside it (${locale}, ${theme})`, async () => {
    const box = locator => locator.evaluate(node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } })
    const capture = locale === 'en' ? 'Quick capture' : '快速采集'
    const closeCapture = locale === 'en' ? 'Close quick capture' : '关闭快速采集'
    for (const width of [1024, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
      try {
        await page.addInitScript(([locale, theme]) => {
          localStorage.setItem('rainver:locale', locale)
          localStorage.setItem('rainver:theme', theme)
        }, [locale, theme])
        await mockApi(page)
        await page.route('**/api/v1/**/quota', route => route.fulfill({ json: { warn_pct: 80, reserve_pct: 90, holds: [], logins: [{ login_key: 'claude', account_label: 'Team Claude', agent_ids: ['assistant', 'agent-reviewer', 'agent-room-only'],
          checked_at: new Date().toISOString(), window: null, windows: [{ kind: 'week', utilization: 64, resets_at: null, checked_at: new Date().toISOString() }] }] } }))
        await page.goto(`${baseUrl}${base}/agents`)
        await page.locator(surfaces[0].ready).first().waitFor({ timeout: 15_000 })
        await page.evaluate(() => document.fonts.ready)
        const sidecar = page.getByTestId('project-chat-sidecar')
        const content = page.locator('[data-project-area-content]')
        const fab = page.getByRole('button', { name: capture, exact: true })
        const footer = sidecar.getByRole('link', { name: locale === 'en' ? 'Open in Room' : '在 Room 中打开' }).locator('..')
        // Below 1280px the chat starts closed, so the content is not squeezed.
        if (width === 1024) await page.getByRole('button', { name: locale === 'en' ? 'Open Project chat' : '打开项目对话' }).click()
        await footer.waitFor()
        // The conversation body is its own chunk; the panel reaches its shape once it is in.
        await sidecar.getByRole('textbox').first().waitFor()
        const viewport = await page.evaluate(() => document.documentElement.clientWidth)
        // Its Tailwind offset: 1.25rem from the content edge and the bottom.
        const gap = await page.evaluate(() => 1.25 * parseFloat(getComputedStyle(document.documentElement).fontSize))
        await page.screenshot({ path: `${shots}/capture-open-chat-${locale}-${theme}-${width}.png` })
        // The footer is the panel's last row: no reserved band below it.
        const [panel, foot, area] = [await box(sidecar), await box(footer), await box(content)]
        assert.ok(panel.bottom - foot.bottom <= 1.5, JSON.stringify({ panel, foot }))
        assert.ok(foot.height <= 36, JSON.stringify(foot))
        const placed = async (edge, label) => {
          // The control moves after the layout observer reports the new edge.
          let button
          for (let attempt = 0; attempt < 50; attempt += 1) {
            button = await box(fab)
            if (Math.abs(edge - button.right - gap) <= 2) break
            await page.waitForTimeout(100)
          }
          assert.ok(Math.abs(edge - button.right - gap) <= 2, JSON.stringify({ label, edge, button }))
          assert.ok(Math.abs(900 - button.bottom - gap) <= 2, JSON.stringify({ label, button }))
        }
        await placed(area.right, 'open')
        assert.ok(Math.abs(area.right - panel.left) <= 1, JSON.stringify({ area, panel }))
        // Resizing the chat from the keyboard moves the content edge, and the control with it.
        await sidecar.getByRole('separator').focus()
        await page.keyboard.press('ArrowLeft')
        await page.keyboard.press('ArrowLeft')
        const resized = await box(sidecar)
        assert.ok(resized.width > panel.width + 30, JSON.stringify({ panel, resized }))
        await placed(resized.left, 'resized')
        // The open capture box sits at the same corner, still outside the chat, and closes again.
        await fab.click()
        const dialog = page.getByRole('button', { name: closeCapture, exact: true }).locator('../..')
        const opened = await box(dialog)
        assert.ok(opened.left >= area.left + gap - 1, JSON.stringify({ opened, area }))
        if (resized.left - area.left >= opened.width + 2 * gap) {
          assert.ok(opened.right <= resized.left - gap + 1, JSON.stringify({ opened, resized }))
        }
        await page.screenshot({ path: `${shots}/capture-box-chat-${locale}-${theme}-${width}.png` })
        await page.getByRole('button', { name: closeCapture, exact: true }).click()
        if (width === 1024) {
          const handle = await box(sidecar.getByRole('separator'))
          const x = handle.left + handle.width / 2
          const y = handle.top + handle.height / 2
          await page.mouse.move(x, y)
          await page.mouse.down()
          await page.mouse.move(x - 300, y, { steps: 8 })
          await page.mouse.up()
          const widest = await box(sidecar)
          assert.ok(widest.width > resized.width && widest.left - area.left >= 419 && widest.left - area.left <= 421, JSON.stringify({ widest, resized, area }))
          await placed(widest.left, 'max-width')
          await fab.click()
          const fallback = await box(dialog)
          assert.ok(fallback.left >= area.left + gap - 1, JSON.stringify({ fallback, area }))
          assert.ok(fallback.right <= viewport - gap + 1, JSON.stringify({ fallback, widest }))
          await page.screenshot({ path: `${shots}/capture-max-chat-${locale}-${theme}.png` })
          await page.getByRole('button', { name: closeCapture, exact: true }).click()
        }
        // Closing the chat returns the content edge, and the control, to the workspace edge.
        await sidecar.getByRole('button', { name: locale === 'en' ? 'Close Project chat' : '关闭项目对话' }).click()
        await sidecar.waitFor({ state: 'detached' })
        await placed((await box(content)).right, 'closed')
        await page.screenshot({ path: `${shots}/capture-closed-chat-${locale}-${theme}-${width}.png` })
        await page.getByRole('button', { name: locale === 'en' ? 'Open Project chat' : '打开项目对话' }).click()
        await sidecar.waitFor()
        await placed((await box(sidecar)).left, 'reopened')
        if (width === 1440) {
          // The usage control in the same composer: its toggle names the next action in both states.
          const usage = sidecar.getByRole('button', { name: locale === 'en' ? 'Usage: 64% used' : '用量: 已用 64%' })
          await usage.click()
          const hide = page.getByRole('button', { name: locale === 'en' ? 'Hide percentage on the button' : '在按钮上隐藏百分比', exact: true })
          await hide.waitFor()
          assert.equal(await hide.getAttribute('aria-pressed'), null)
          assert.match(await usage.innerText(), /64%/)
          await page.screenshot({ path: `${shots}/usage-shown-${locale}-${theme}.png` })
          await hide.click()
          const show = page.getByRole('button', { name: locale === 'en' ? 'Show percentage on the button' : '在按钮上显示百分比', exact: true })
          await show.waitFor()
          assert.doesNotMatch(await usage.innerText(), /64%/)
          await page.screenshot({ path: `${shots}/usage-hidden-${locale}-${theme}.png` })
        }
      } finally { await page.close() }
    }
    // Phone: the control keeps its place above the tab bar, and the full-screen
    // conversation still hides the Shell chrome that carries it.
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.project-collab.open', 'false')
      }, [locale, theme])
      await mockApi(page)
      await page.goto(`${baseUrl}${base}/agents`)
      await page.locator(surfaces[0].ready).first().waitFor({ timeout: 15_000 })
      const fab = page.getByRole('button', { name: capture, exact: true })
      const gap = await page.evaluate(() => 1.25 * parseFloat(getComputedStyle(document.documentElement).fontSize))
      const button = await box(fab)
      assert.ok(Math.abs(390 - button.right - gap) <= 2 && Math.abs(844 - button.bottom - 1.2 * gap) <= 2, JSON.stringify(button))
      await page.screenshot({ path: `${shots}/capture-phone-${locale}-${theme}.png` })
      await page.getByRole('button', { name: locale === 'en' ? 'Open Project chat' : '打开项目对话' }).click()
      await page.getByTestId('project-chat-sidecar').waitFor()
      await fab.waitFor({ state: 'hidden' })
      await page.screenshot({ path: `${shots}/capture-phone-chat-${locale}-${theme}.png` })
    } finally { await page.close() }
  })
}

// An ordinary send the route aims at several active Runs asks which one, in
// the composer of the Room conversation, and then shows that Run's delivery.
for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 390]]) {
  test(`Ordinary send chooses among active Runs and shows the delivery (${locale} ${theme} ${width})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(7000)
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.project-collab.open', 'false')
      }, [locale, theme])
      await mockApi(page)
      const pin = { agent_id: 'assistant', runtime_profile_id: 'runtime-live', runtime_key: 'codex_cli', runtime_installation: 'codex' }
      await page.route(`**/api/v1/sessions/${conversation.id}/execution-context`, route => route.fulfill({ json: {
        summary: { session_id: conversation.id, state: 'initialized', participant_agent_ids: ['assistant'], host: null, runtime: pin, runtimes: [pin],
          primary: null, attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: true, blocked_reason: null },
        available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
      } }))
      await page.route(`**/api/v1/runtime-context/room-conversations/${conversation.id}/retrieval`, route => route.fulfill({ json: {
        work_context_scope_id: null, enabled: false, preferred_domains: [], setup_version: null,
      } }))
      await page.route('**/api/v1/agents/*/conversation-backends?*', route => route.fulfill({ json: {
        options: [{ runtime_profile_id: 'runtime-live', runtime_key: 'codex_cli', name: 'Codex CLI', usable: true, model_name: null, session_config_options: [] }],
        binding: { runtime_profile_id: 'runtime-live', runtime_key: 'codex_cli' }, session_config: [],
      } }))
      const sends = []
      const saved = { id: 'message-live', space_id: space.id, session_id: conversation.id, user_id: 'user-collab', sender_agent_id: null, role: 'user',
        content: 'Also check the 2025 preprints', metadata_json: {}, parent_message_id: null, run_id: 'run-parked', created_at: now }
      await page.route('**/api/v1/actions/room.message.send', route => {
        sends.push(route.request().postDataJSON())
        if (sends.length === 1) return route.fulfill({ status: 409, json: { error: { code: 'operation_conflict', domain: 'rooms', message: 'choose', retryable: false, request_id: 'r',
          metadata: { code: 'live_input_target_choice_required', candidates: [
            { run_id: 'run-live', agent_id: 'assistant', agent_name: 'Project Assistant', status: 'running', delivery: 'live', delegated: false, started_at: now },
            { run_id: 'run-parked', agent_id: 'assistant', agent_name: 'Project Assistant', status: 'waiting_for_dependency', delivery: 'with_results', delegated: true, started_at: now },
            // A second delegated turn started at the same moment: told apart by its place in the list.
            { run_id: 'run-parked-2', agent_id: 'assistant', agent_name: 'Project Assistant', status: 'waiting_for_dependency', delivery: 'with_results', delegated: true, started_at: now },
          ] } } } })
        return route.fulfill({ json: { status: 'succeeded', data: { id: saved.id, space_id: space.id, room_id: mainline.id, session_id: conversation.id,
          status: 'live_input', run_id: 'run-parked', message_id: saved.id, binding_id: null, delivery_state: 'deferred' } } })
      })
      await page.route(`**/api/v1/rooms/${mainline.id}/conversations/${conversation.id}/messages?*`, route => {
        const one = new URL(route.request().url()).searchParams.get('message_id') === saved.id
        return route.fulfill({ json: { ...pageOf(one ? [saved] : []), conversation, task_group_ids: [], queued: [] } })
      })
      await page.route('**/api/v1/runs/run-parked/live-input?*', route => route.fulfill({ json: { available: false, binding_id: null, delivery_state: 'deferred' } }))
      await page.route('**/api/v1/runs/run-parked/turn/stream', route => route.fulfill({ contentType: 'text/event-stream', body: '' }))
      await page.route('**/api/v1/runs/run-parked', route => route.fulfill({ json: { id: 'run-parked', space_id: space.id, status: 'waiting_for_dependency',
        session_id: conversation.id, agent_id: 'assistant', created_at: now, updated_at: now } }))
      await page.goto(`${baseUrl}${base}/rooms?room=${mainline.id}&conversation=${conversation.id}`)
      const field = page.locator('[data-conversation-input] [contenteditable="true"]')
      await field.waitFor()
      await field.click()
      await page.keyboard.insertText('Also check the 2025 preprints')
      const send = page.getByRole('button', { name: locale === 'en' ? 'Send' : '发送', exact: true })
      for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      await page.screenshot({ path: `${shots}/live-input-draft-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      await send.click()
      const waitingLabel = locale === 'en' ? 'Project Assistant · waiting for results · delegated' : 'Project Assistant · 正在等待结果 · 委派'
      const parked = page.getByRole('button', { name: new RegExp(`^${waitingLabel} · .* · #1$`) })
      await parked.waitFor()
      await parked.click({ trial: true })
      // Runs that would read alike never share a label.
      const labels = await page.getByRole('button', { name: new RegExp(`^${waitingLabel}`) }).allInnerTexts()
      assert.equal(labels.length, 2)
      assert.equal(new Set(labels).size, 2)
      assert.equal(sends[0].live_target, 'auto')
      assert.match(await field.innerText(), /2025 preprints/)
      const choice = page.getByRole('group', { name: (locale === 'en' ? conversationUiEn : conversationUiZhCN).conversation_ui.surface.live_choice.title, exact: true })
      assert.ok(await choice.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'choice fits its row')
      await page.screenshot({ path: `${shots}/live-input-choice-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      await parked.click()
      const status = page.getByTestId('delivery-message-live')
      await status.waitFor()
      assert.deepEqual(sends[1].live_target, { run_id: 'run-parked' })
      assert.equal(sends.length, 2)
      assert.equal(await choice.count(), 0)
      assert.ok(await status.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'status fits its row')
      assert.match(await status.innerText(), locale === 'en' ? /^Delivering/ : /^正在送达/)
      assert.equal(await page.getByText('Run turn stream failed', { exact: false }).count(), 0)
      await page.screenshot({ path: `${shots}/live-input-status-${locale}-${theme}-${width}.png`, animations: 'disabled' })
    } finally { await page.close() }
  })
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 1280], ['en', 'light', 390], ['zh-CN', 'dark', 390]]) {
  test(`Project chat switcher shows Conversations and Rooms and the real audience (${locale}, ${theme}, ${width})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(7000)
    try {
      await page.addInitScript(([nextLocale, nextTheme, projectId]) => {
        localStorage.setItem('rainver:locale', nextLocale)
        if (nextTheme === 'light') localStorage.setItem('rainver:theme', 'light')
        localStorage.setItem(`project.sidecar.${projectId}.open`, 'true')
      }, [locale, theme, project.id])
      const activity = await mockApi(page)
      // The frozen conversation names its narrower audience.
      await page.route(`**/api/v1/rooms/${mainline.id}/conversations?*`, route => route.fulfill({ json: pageOf([
        { ...conversation, audience: { restricted: true, other_member_names: [] } },
        { ...runningConversation, title: 'Shared conversation', audience: { restricted: false, other_member_names: ['Dana Li'] } },
      ]) }))
      await page.goto(`${baseUrl}${base}/board`)
      if (width < 1024) {
        // Below lg the panel is an overlay opened from its one toggle.
        await page.getByRole('button', { name: locale === 'en' ? 'Open Project chat' : /打开/ }).first().click()
      }
      const switcher = page.getByTestId('sidecar-switcher')
      if (width >= 1024) {
        await switcher.waitFor()
        await page.getByTestId('sidecar-audience').waitFor()
        await page.screenshot({ path: `${shots}/sidecar-audience-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        await switcher.click()
        await page.getByTestId('sidecar-navigator').waitFor()
        await page.screenshot({ path: `${shots}/sidecar-conversations-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        // Its reply is unread throughout: activity hides that until the last Agent ends.
        const shared = page.getByTestId('sidecar-navigator').getByRole('button', { name: /Shared conversation/ })
        await shared.getByRole('status', { name: locale === 'en' ? 'Conversation running' : '对话运行中' }).waitFor()
        assert.equal(await shared.getByRole('status').count(), 1)
        activity.finished = true
        await shared.getByRole('status', { name: locale === 'en' ? 'Unread conversation' : '对话有未读内容' }).waitFor({ timeout: 10_000 })
        assert.equal(await shared.getByRole('status').count(), 1)
        await page.screenshot({ path: `${shots}/sidecar-conversations-ended-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        await page.getByRole('tab', { name: locale === 'en' ? 'Rooms' : '房间' }).click()
        await page.getByText(limited.title).first().waitFor()
        const aside = page.getByTestId('project-chat-sidecar')
        assert.ok(await aside.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'sidecar has no horizontal overflow')
        await page.screenshot({ path: `${shots}/sidecar-rooms-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        // New opens the draft in front, closing the switcher.
        await page.getByRole('button', { name: locale === 'en' ? 'Start a separate thread' : '另开一个对话' }).first().click()
        await page.getByTestId('sidecar-navigator').waitFor({ state: 'detached' })
      } else {
        await page.getByTestId('project-chat-sidecar').waitFor()
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal overflow on mobile')
        await page.screenshot({ path: `${shots}/sidecar-mobile-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        // The Rooms tab is reached from the mobile menu too.
        await page.getByRole('button', { name: locale === 'en' ? 'Conversations and Room details' : '对话与 Room 详情' }).click()
        const roomsEntry = page.getByTestId('sidecar-mobile-rooms')
        {
          await roomsEntry.click()
          await page.getByText(limited.title).first().waitFor()
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal overflow with the Rooms tab open')
          await page.screenshot({ path: `${shots}/sidecar-mobile-rooms-${locale}-${theme}-${width}.png`, animations: 'disabled' })
          // The switcher reached from the phone menu has its own way back.
          await page.getByTestId('sidecar-mobile-back-to-conversation').click()
          await page.getByTestId('sidecar-navigator').waitFor({ state: 'detached' })
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal overflow back in the conversation')
          await page.screenshot({ path: `${shots}/sidecar-mobile-back-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        }
      }
    } finally { await page.close() }
  })
}

for (const theme of ['light', 'dark']) {
  test(`PhD navigation keeps the same selected entry in standalone and Project views (${theme})`, async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(theme => {
        localStorage.setItem('rainver:locale', 'en')
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.project-collab.open', 'false')
      }, theme)
      await mockApi(page)
      const phd = { ...project, overview_template: phdPluginId }
      await page.route('**/api/v1/**', route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        const ok = json => route.fulfill({ json })
        const result = data => ok({ status: 'succeeded', data })
        switch (path) {
          case '/projects': return ok(pageOf([phd]))
          case `/projects/${project.id}`: return ok(phd)
          case '/me/plugins/effective': return ok({ spaces: [{ space_id: space.id, plugins: { [phdPluginId]: { enabled: true, visible: true } } }] })
          case '/plugins': return ok({ items: [{ descriptor: phdDescriptor, effective: { enabled: true } }] })
          case '/queries/official_plugin.project_binding.list': return result({ project_id: project.id, can_manage: true, items: [
            { plugin_id: phdPluginId, status: 'bound', effective: true, plugin_enabled: true },
          ] })
          case '/sources/gmail/digests': return ok({ digests: [] })
          case '/queries/source.gmail.application_updates.project_list': return result({ automations: [] })
          case '/queries/plugin.phd_application.reminder.get': return result({enabled: true, zone: 'UTC', snooze_until: null, item_snoozes: {}})
          case `/projects/${project.id}/board`: return ok({cards: []})
          case '/activity': return ok([])
          case '/queries/plugin.phd_application.application.summary': return result({
            total: 0, open: 0, by_status: {}, materials: {done: 0, total: 0}, funding: {total: 0, open: 0},
            upcoming: [], overview: {records: []}, recent_changes: [],
          })
          case '/queries/plugin.phd_application.opportunity_schedule.get': return result(null)
          case '/queries/plugin.phd_application.opportunity_schedule.list': return result({items: []})
          case '/queries/plugin.phd_application.opportunity.list':
          case '/queries/plugin.phd_application.application.list':
          case '/queries/plugin.phd_application.contact.list': return result({ items: [] })
          default: return route.fallback()
        }
      })
      await page.goto(baseUrl + '/apply')
      await page.getByRole('link', { name: project.name }).click()
      const standaloneNav = page.locator('[data-plugin-standalone] nav')
      await standaloneNav.getByRole('link', {name: 'Applications', exact: true}).click()
      const background = link => link.evaluate(el => getComputedStyle(el).backgroundColor)
      const selection = []
      for (const standalone of [true, false]) {
        await page.getByText('No applications yet.', { exact: true }).waitFor()
        const nav = page.locator(standalone ? '[data-plugin-standalone] nav' : 'aside[data-project-navigation]')
        const selected = nav.locator('a[aria-current="page"]')
        assert.equal(await selected.innerText(), 'Applications')
        const sibling = nav.getByRole('link', { name: 'Supervisors' })
        const surface = await background(standalone ? page.locator('[data-plugin-standalone] header') : nav)
        const resting = await background(sibling)
        await sibling.hover()
        const hovered = await background(sibling)
        assert.notEqual(hovered, resting)
        assert.notEqual(hovered, surface)
        const active = await background(selected)
        assert.notEqual(active, surface)
        assert.notEqual(hovered, active)
        selection.push(active)
        await page.screenshot({ path: `${shots}/phd-nav-${standalone ? 'standalone' : 'project'}-${theme}.png`, animations: 'disabled' })
        if (standalone) await page.getByRole('link', { name: 'Open in Rainver' }).click()
      }
      assert.equal(new URL(page.url()).pathname, `${base}/plugins/${phdPluginId}/board`)
      const rooms = page.locator('aside[data-project-navigation] a[href$="/rooms"]')
      await rooms.click()
      await page.locator('aside[data-project-navigation] a[href$="/rooms"][aria-current="page"]').waitFor()
      const builtIn = await background(rooms)
      assert.deepEqual(selection, [builtIn, builtIn])
    } finally { await page.close() }
  })
}

// A search rule set through schedule control in a conversation (e.g. every 17 minutes) reads as that rule, in the
// reader's language, on the Opportunities search view and its compact line; once the rule has no run left (its end
// passed, or its single round ran) the page says what brings the search back.
for (const [locale, theme, width] of [['en', 'light', 390], ['zh-CN', 'light', 390], ['en', 'dark', 1280], ['zh-CN', 'dark', 1280]]) {
  test(`PhD custom search schedule reads as its rule (${locale}, ${theme}, ${width})`, async () => {
    const en = locale === 'en'
    const mobile = width < 1024
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block', isMobile: mobile, hasTouch: mobile })
    page.setDefaultTimeout(12000)
    try {
      await page.addInitScript(([nextLocale, nextTheme, projectId]) => {
        localStorage.setItem('rainver:locale', nextLocale)
        localStorage.setItem('rainver:theme', nextTheme)
        localStorage.setItem(`project.sidecar.${projectId}.open`, 'false')
      }, [locale, theme, project.id])
      await mockApi(page)
      const phd = { ...project, overview_template: phdPluginId }
      const searchDefaults = {search_id: 'search-1', frequency: 'weekly', timezone: 'Asia/Tokyo', criteria: ['Systems PhD positions with a deliberately long direction that wraps on a phone'],
        scope_kind: 'specific', source_preset: 'uk_then_europe', revision: 'schedule-revision', status: 'active', batch_id: null,
        immediate_pending: false, outcome: 'saved', failure_reason: null, consecutive_failures: 0, auto_paused: false, last_success: null}
      let schedule = {...searchDefaults, next_run_at: '2026-11-10T09:17:00.000Z', schedule: {kind: 'interval', every_minutes: 17, timezone: 'Asia/Tokyo'}}
      let searches = null
      const controls = []
      await page.route('**/api/v1/**', route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        const ok = json => route.fulfill({ json })
        const result = data => ok({ status: 'succeeded', data })
        switch (path) {
          case '/projects': return ok(pageOf([phd]))
          case `/projects/${project.id}`: return ok(phd)
          case '/me/plugins/effective': return ok({ spaces: [{ space_id: space.id, plugins: { [phdPluginId]: { enabled: true, visible: true } } }] })
          case '/plugins': return ok({ items: [{ descriptor: phdDescriptor, effective: { enabled: true } }] })
          case '/queries/official_plugin.project_binding.list': return result({ project_id: project.id, can_manage: true, items: [
            { plugin_id: phdPluginId, status: 'bound', effective: true, plugin_enabled: true },
          ] })
          case '/sources/gmail/digests': return ok({ digests: [] })
          case '/queries/source.gmail.application_updates.project_list': return result({ automations: [] })
          case '/queries/plugin.phd_application.reminder.get': return result({enabled: true, zone: 'UTC', snooze_until: null, item_snoozes: {}})
          case '/activity': return ok([])
          case '/queries/plugin.phd_application.opportunity_schedule.get': return result(schedule)
          case '/queries/plugin.phd_application.opportunity_schedule.list': return result({items: searches ?? (schedule ? [schedule] : [])})
          case '/actions/plugin.phd_application.opportunity_schedule.control': {
            const body = route.request().postDataJSON()
            controls.push(body)
            const target = searches.find(item => item.search_id === body.search_id)
            return result({...target, status: 'paused', next_run_at: null, revision: 'paused-revision'})
          }
          case '/queries/plugin.phd_application.opportunity_schedule.readiness': return result('ready')
          case '/queries/plugin.phd_application.opportunity.list':
          case '/queries/plugin.phd_application.application.list':
          case '/queries/plugin.phd_application.contact.list': return result({ items: [] })
          default: return route.fallback()
        }
      })
      const opportunities = `${baseUrl}${base}/plugins/${phdPluginId}/opportunities`
      const content = page.locator('main')
      const custom = en ? 'Custom schedule (set in conversation)' : '自定义时间（在对话中设置）'
      const every17 = en ? /Every 17 minute/ : /每 ?17 ?分钟/
      const noOverflow = async (label) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `no overflow: ${label}`)

      await page.goto(`${opportunities}?view=search`)
      const line = content.getByText(custom, {exact: false}).first()
      await line.waitFor()
      assert.match(await line.innerText(), every17)
      await content.getByText(en ? 'The custom schedule stays while frequency and time zone are unchanged; changing either replaces it.'
        : '频率和时区不变时保留自定义时间；修改其中任一项会替换它。', {exact: true}).waitFor()
      await noOverflow('active rule')
      await page.screenshot({path: `${shots}/phd-search-rule-${locale}-${theme}-${width}.png`, animations: 'disabled', fullPage: true})

      // A single round that already ran: still on, nothing due; the page says what brings it back.
      schedule = {...searchDefaults, next_run_at: null, schedule: {kind: 'once', at: '2026-11-10T09:00:00.000Z'}}
      await page.goto(`${opportunities}?view=search`)
      await content.getByText(en ? 'This custom schedule has no further run. Set a new one in a conversation, or save the search here to return to its daily or weekly time.'
        : '此自定义时间已没有后续运行。可在对话中设置新的时间，或在此保存搜索以恢复每天或每周的时间。', {exact: true}).waitFor()
      await noOverflow('ended rule')
      await page.screenshot({path: `${shots}/phd-search-rule-ended-${locale}-${theme}-${width}.png`, animations: 'disabled', fullPage: true})

      // Several independent searches in one Project (ADR 0039 §3): each its own card, controlled by its own id, and
      // another one — also identical — added on purpose.
      const second = {...searchDefaults, search_id: 'search-2', criteria: ['Systems PhD positions with a deliberately long direction that wraps on a phone'],
        frequency: 'daily', timezone: 'Europe/London', next_run_at: '2026-11-11T09:00:00.000Z', revision: 'second-revision'}
      searches = [{...schedule, revision: 'first-revision'}, second]
      await page.goto(`${opportunities}?view=search`)
      const searchTitle = en ? 'Recurring search' : '定时搜索'
      await content.getByText(`${searchTitle} 1`, {exact: true}).waitFor()
      await content.getByText(`${searchTitle} 2`, {exact: true}).waitFor()
      await content.getByText(en ? 'Another recurring search' : '另一个定时搜索', {exact: true}).waitFor()
      const pauses = content.getByRole('button', {name: en ? 'Pause search' : '暂停搜索', exact: true})
      assert.equal(await pauses.count(), 2)
      await pauses.nth(1).click()
      await content.getByText(en ? 'Paused' : '已暂停', {exact: false}).first().waitFor()
      assert.deepEqual(controls.map(({search_id, action, expected_revision}) => ({search_id, action, expected_revision})),
        [{search_id: 'search-2', action: 'pause', expected_revision: 'second-revision'}])
      assert.equal(await pauses.count(), 1, 'only the paused search lost its pause control')
      await content.getByRole('button', {name: en ? 'Add another search' : '再添加一个搜索', exact: true}).click()
      await content.getByText(en ? 'This starts a separate search with its own schedule, even if its criteria match one you already have. Your other searches stay as they are.'
        : '这会新建一个独立的搜索，有自己的时间安排，即使条件与已有搜索相同。已有的搜索保持不变。', {exact: true}).waitFor()
      await noOverflow('several searches')
      await page.screenshot({path: `${shots}/phd-search-several-${locale}-${theme}-${width}.png`, animations: 'disabled', fullPage: true})
    } finally { await page.close() }
  })
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 390], ['en', 'light', 1280], ['zh-CN', 'dark', 390]]) {
  test(`PhD Project layout and assistant entry (${locale}, ${theme}, ${width})`, async () => {
    const en = locale === 'en'
    const mobile = width < 1024
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block', isMobile: mobile, hasTouch: mobile })
    page.setDefaultTimeout(12000)
    try {
      await page.addInitScript(([nextLocale, nextTheme, projectId]) => {
        localStorage.setItem('rainver:locale', nextLocale)
        localStorage.setItem('rainver:theme', nextTheme)
        localStorage.setItem(`project.sidecar.${projectId}.open`, 'false')
      }, [locale, theme, project.id])
      await mockApi(page)
      let enabled = true
      let bound = true
      let catalogFails = true
      const phd = { ...project, name: en ? 'Doctoral applications' : '博士申请项目', overview_template: phdPluginId, updated_at: now }
      const official = 'https://example.edu/systems-phd'
      const sourceEvidence = (excerpt, n) => ({
        url: official, excerpt, evidence_ref: `00000000-0000-4000-8000-00000000000${n}`,
      })
      const verified = {
        id: 'verified-opportunity', title: 'Distributed Systems PhD', institution: 'Example University',
        reference: 'DS-14', round: 'Fall 2027', source: official, fit: 'strong', fit_reason: 'Your distributed systems work matches the lab’s replication research.',
        created_at: now, updated_at: now, verification: {
          checked_at: now, conflicts: [],
          status: {state: 'open', evidence: sourceEvidence('Applications are open.', 1)},
          eligibility: sourceEvidence('Applicants need a master’s degree in computer science.', 2),
          funding: sourceEvidence('Four-year studentship with tuition and stipend.', 3),
          deadline: {kind: 'fixed', at: '2099-01-01T01:30:00Z', evidence: sourceEvidence('Apply by January 1.', 4)},
        },
      }
      const possible = {...verified, id: 'possible-opportunity', title: 'Parallel Computing PhD', fit: 'possible'}
      const lead = {...verified, id: 'unverified-opportunity', title: 'Systems Engineering PhD', verification: undefined}
      const closed = {...verified, id: 'closed-opportunity', title: 'Storage Systems PhD', verification: {
        ...verified.verification, status: {state: 'closed', evidence: sourceEvidence('Applications have closed.', 5)},
      }}
      const revised = {...verified, title: 'Distributed Systems PhD (second observation)', verification: {
        ...verified.verification, eligibility: sourceEvidence('Applicants need a doctorate-equivalent research portfolio.', 6),
      }}
      const batch = {
        id: 'fixture-batch', created_at: now, scope_kind: 'specific', outcome: 'coverage_incomplete',
        criteria: ['Funded systems PhD positions'], results: [verified, revised, lead], sources: [official],
        coverage_gaps: ['A second department could not be checked.'],
      }
      const {results: batchResults, ...batchSummary} = batch
      const batchTarget = `${base}/plugins/${phdPluginId}/opportunities?batch=${batch.id}`
      const alert = (id, search = batchTarget, title = verified.title) =>
        ({id, source_type: 'operational_alert', target_path: search, content: title, created_at: '2099-01-01T00:00:00Z'})
      let alerts = [alert('home-alert'), alert('other-alert', `${base}/tasks/phd-task`),
        alert('unmatched-alert', batchTarget, 'A result outside this batch')]
      const archived = []
      let failBatch = false
      let failArchive = false
      let failedArchiveKey
      let holdProjectRead
      let homeItems = [closed, lead, possible, verified]
      const outreach = []
      let schedule = null
      let listReads = 0
      const folder = { id: 'fixture-folder', name: 'Application workspace', kind: 'directory', status: 'active', is_primary: true }
      const application = {
        id: 'history-application', track: 'phd', institution: 'Fixture University', program: 'Systems PhD',
        department: null, intake: null, submission: null, status: 'interview', result_note: null, source: null,
        archived: false, revision: 2, updated_at: now, next_deadline: null, deadline_count: 0, materials: {done: 0, total: 0},
        funding_ids: [], applies_to: [], owned_by_caller: true,
      }
      const applicationChange = {
        id: 'history-status', application_id: application.id, track: application.track, institution: application.institution,
        program: application.program, occurred_at: now, actor_kind: 'user', actor_id: 'fixture-writer', source: 'user',
        operation: 'application.update_status', changes: [{area: 'application', field: 'status', before: 'ready', after: 'interview'}],
      }
      const draftId = 'fixture-draft'
      const intentId = 'fixture-save'
      let uploaded = false
      const originalBytes = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n'
        + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')
      const existingOriginal = { id: 'original-docx', title: 'Existing reference.docx', exportable: true, storage_path: 'documents/b.docx', has_file: true,
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
      const newOriginal = { id: 'original-pdf', title: '申请简历.pdf', exportable: true, mime_type: 'application/pdf', storage_path: 'documents/a.pdf', has_file: true, project_id: phd.id }
      downloads.set('/artifacts/original-docx/export', { body: 'fixture-original', headers: { 'content-disposition': `attachment; filename="${existingOriginal.title}"` } })
      downloads.set('/artifacts/original-pdf/export', { body: originalBytes, headers: { 'content-type': 'application/pdf',
        'content-disposition': `attachment; filename="original.pdf"; filename*=UTF-8''${encodeURIComponent(newOriginal.title)}` } })
      let originalSent = false
      let originalUploaded = false
      const draftBody = 'Uploaded through Materials\n'
      const fileBody = path => ({ path, content: path === 'uploaded.txt' ? draftBody : 'Existing application file\n', size: 29, line_count: 1, encoding: 'utf8', writable: true })
      const revision = {
        id: 'file-revision', path: 'uploaded.txt', project_folder_id: folder.id,
        workspace_location_id: 'fixture-location', before_exists: false, after_exists: true,
        status: 'available', created_at: now, expires_at: '2099-12-31T00:00:00Z',
      }
      const role = { id: 'phd-role', source_plugin_id: phdPluginId, name: 'PhD Assistant', current_version_id: 'role-version' }
      const reviewer = { id: 'agent-reviewer', name: 'Critical Reviewer', status: 'active', source_role_id: role.id, source_role_version_id: role.current_version_id }
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        const ok = json => route.fulfill({ json })
        const result = data => ok({ status: 'succeeded', data })
        switch (path) {
          case '/me/plugins/effective': return ok({ spaces: [{ space_id: space.id, plugins: { [phdPluginId]: { enabled, visible: enabled } } }] })
          case '/plugins': return catalogFails ? route.fulfill({ status: 503, json: {} }) : ok({ items: [{
            descriptor: phdDescriptor,
            effective: { enabled },
          }] })
          case '/queries/official_plugin.project_binding.list': return result({ project_id: phd.id, can_manage: true, items: [{
            plugin_id: phdPluginId, status: bound ? 'bound' : 'unbound', effective: enabled && bound, plugin_enabled: enabled,
          }] })
          case `/projects/${phd.id}`: {
            const hold = holdProjectRead
            holdProjectRead = undefined
            if (hold) await hold()
            return ok(phd)
          }
          case `/projects/${phd.id}/board`: return ok({ cards: [{ id: 'phd-task', title: en ? 'Draft research statement' : '准备研究陈述', due_at: null, status: 'todo', responsible: { kind: 'user' } }] })
          case `/projects/${phd.id}/folders`: return ok(pageOf([folder]))
          case '/artifacts': {
            const query = new URL(route.request().url()).searchParams
            assert.equal(query.get('project_id'), phd.id)
            assert.equal(query.get('documents_only'), 'true')
            return ok(pageOf(originalUploaded ? [newOriginal, existingOriginal] : [existingOriginal]))
          }
          case '/actions/file.upload.begin': {
            assert.ok(route.request().headers()['idempotency-key'])
            const input = route.request().postDataJSON()
            assert.deepEqual(input, { file_name: newOriginal.title, byte_size: originalBytes.length, target: { kind: 'project_document', project_id: phd.id } })
            return result({ upload_id: 'fixture-upload', chunk_bytes: 8 * 1024 * 1024, expires_at: '2099-12-31T00:00:00Z' })
          }
          case '/files/uploads/fixture-upload':
            if (route.request().method() === 'PATCH') {
              assert.equal(route.request().headers()['upload-offset'], '0')
              // Browsers give a Blob body to the network without showing it to the page's interception.
              const body = route.request().postDataBuffer()
              if (body) assert.ok(body.equals(originalBytes))
              originalSent = true
              return route.fulfill({ status: 204, headers: { 'Upload-Offset': String(originalBytes.length) } })
            }
            if (route.request().method() === 'HEAD') return route.fulfill({ headers: {
              'Upload-Offset': String(originalSent ? originalBytes.length : 0), 'Upload-Length': String(originalBytes.length),
            } })
            return ok({
              upload_id: 'fixture-upload', state: originalSent ? 'received' : 'receiving', file_name: newOriginal.title,
              byte_size: originalBytes.length, received_bytes: originalSent ? originalBytes.length : 0,
              media_type: originalSent ? 'application/pdf' : null, failure_code: null, expires_at: '2099-12-31T00:00:00Z', receipt: null,
            })
          case '/actions/file.upload.commit': {
            const input = route.request().postDataJSON()
            assert.equal(input.upload_id, 'fixture-upload')
            assert.deepEqual(input.resolution, { kind: 'new_file' })
            originalUploaded = true
            return result({ file_id: 'fixture-file', version_id: 'fixture-version', ordinal: 1,
              use: { kind: 'project_document', id: newOriginal.id }, open_path: `/artifacts/${newOriginal.id}` })
          }
          case '/artifacts/original-pdf': return ok(newOriginal)
          case '/artifacts/original-pdf/content':
            assert.equal(new URL(route.request().url()).searchParams.get('project_id'), phd.id)
            return serveBytes(route, originalBytes)
          case '/artifacts/original-pdf/export':
          case '/artifacts/original-docx/export':
            // The page asks whether the file may be had; the browser then fetches it from `downloads`.
            assert.equal(route.request().method(), 'HEAD')
            assert.equal(new URL(route.request().url()).searchParams.get('project_id'), phd.id)
            return route.fulfill({ headers: downloads.get(path).headers })
          case '/notes/collections': return ok([])
          case '/knowledge/notes': return ok(pageOf([{ id: 'existing-note', title: 'Unlinked note', version: 3 }]))
          case `/projects/${phd.id}/folders/${folder.id}/tree`: return ok({
            name: '.', path: '.', type: 'dir', children: [
              { name: 'existing.txt', path: 'existing.txt', type: 'file' },
              ...(uploaded ? [{ name: 'uploaded.txt', path: 'uploaded.txt', type: 'file' }] : []),
            ],
          })
          case `/projects/${phd.id}/folders/${folder.id}/file`: return ok(fileBody(new URL(route.request().url()).searchParams.get('path')))
          case `/projects/${phd.id}/folders/${folder.id}/file/revisions`: return ok(uploaded ? [revision] : [])
          case `/projects/${phd.id}/folders/${folder.id}/file/revisions/${revision.id}/preview`: return ok({ revision, content: null })
          case `/projects/${phd.id}/folders/${folder.id}/locations`: return ok([])
          case `/projects/${phd.id}/folders/${folder.id}/git/status`: return ok({ files: [] })
          case `/projects/${phd.id}/folders/${folder.id}/file/draft`: return ok(null)
          case `/projects/${phd.id}/folders/${folder.id}/file/drafts/${draftId}`: return ok({ id: draftId, version: 1 })
          case '/actions/project.folder.draft.upsert': {
            const input = route.request().postDataJSON()
            assert.equal(input.project_id, phd.id)
            assert.equal(input.folder_id, folder.id)
            assert.equal(input.target_kind, 'new')
            assert.equal(input.relative_path, 'uploaded.txt')
            assert.equal(input.base_exists, false)
            assert.equal(input.expected_version, null)
            assert.equal(input.content, draftBody)
            return result({ id: draftId, version: 1, space_id: space.id, project_id: phd.id, folder_id: folder.id })
          }
          case '/actions/project.folder.draft.save': {
            const input = route.request().postDataJSON()
            assert.equal(input.draft_id, draftId)
            assert.equal(input.draft_version, 1)
            uploaded = true
            return result({ id: intentId, space_id: space.id, project_id: phd.id, folder_id: folder.id })
          }
          case `/projects/${phd.id}/folder-io/${intentId}`: return ok({
            status: 'succeeded',
            result: { kind: 'save_draft', path: 'uploaded.txt', workspace_location_id: 'fixture-location', revision, draft_deleted: true },
          })
          case `/projects/${phd.id}/updates`: return ok(pageOf([]))
          case '/me/project-updates/stream': return route.fulfill({ contentType: 'text/event-stream', body: '' })
          case `/projects/${phd.id}/public-summary/editor`: return ok({ project_id: phd.id, draft: null, published: null, can_publish: true })
          case '/focus-areas': return ok([])
          case '/sources/gmail/digests': return ok({ digests: [{
            id: 'application-digest', kind: 'application', project_id: phd.id, project_name: phd.name,
            status: 'active', covered_until: now, agent_id: reviewer.id, session_id: conversation.id,
          }] })
          case `/runtime-context/room-conversations/${conversation.id}/retrieval`: return ok({ enabled: false, preferred_domains: [] })
          case '/agent-roles': return ok([role])
          case '/agents': return ok([reviewer])
          case '/queries/plugin.phd_application.reminder.get': return result({enabled: true, zone: 'UTC', snooze_until: null, item_snoozes: {}})
          case '/queries/plugin.phd_application.application.summary': return result({
            total: 0, open: 0, by_status: {}, materials: { done: 0, total: 0 }, funding: { total: 0, open: 0 }, upcoming: [], recent_changes: [applicationChange],
            overview: {records: [{
              id: application.id, revision: application.revision, track: application.track, institution: application.institution,
              program: application.program, status: application.status, submission: null, archived: false,
              opportunity_closed: false, pending_materials: 0, items: [],
            }]},
          })
          case '/queries/plugin.phd_application.application.get':
            return result({application: {...application, notes: null, created_at: now}, items: [], materials: [], funding: [], applies_to: [], history: [applicationChange]})
          case '/queries/plugin.phd_application.contact.list': return result({items: []})
          case '/queries/plugin.phd_application.application.list': return result({items: []})
          case '/queries/plugin.phd_application.opportunity.list':
            ++listReads
            return result({items: homeItems})
          case '/queries/plugin.phd_application.opportunity_search.list':
            return result({items: [{...batchSummary, result_count: batchResults.length,
              observations: batchResults.map(({id, title}) => ({id, title}))}]})
          case '/queries/plugin.phd_application.opportunity_search.get':
            return failBatch ? route.fulfill({status: 503, json: {}}) : result(batch)
          case '/queries/plugin.phd_application.opportunity_schedule.get': return result(schedule)
          case '/queries/plugin.phd_application.opportunity_schedule.list': return result({items: schedule ? [schedule] : []})
          case '/queries/plugin.phd_application.opportunity_schedule.readiness': return result('ready')
          case '/activity':
            if (new URL(route.request().url()).searchParams.get('source_type') !== 'operational_alert') return route.fallback()
            return ok(alerts)
          case '/actions/plugin.phd_application.opportunity.prepare_outreach':
            outreach.push(route.request().postDataJSON())
            return route.fulfill({status: 503, json: {}})
          case '/actions/activity.archive': {
            const {activity_id: id} = route.request().postDataJSON()
            const key = route.request().headers()['idempotency-key']
            if (failArchive) {
              failArchive = false
              failedArchiveKey = key
              return route.fulfill({status: 503, json: {}})
            }
            if (id === 'batch-alert' && failedArchiveKey) assert.equal(key, failedArchiveKey, 'retry preserves the command key')
            archived.push(id)
            alerts = alerts.filter(item => item.id !== id)
            return result({})
          }
          default: return route.fallback()
        }
      })
      await page.goto(baseUrl + base)
      // The package's own groups beside the page, or the same entries as one row on a phone.
      const nav = page.locator(mobile ? '[data-project-tabs]' : 'aside[data-project-navigation] nav')
      const content = page.locator('[data-project-area-content]')
      const overview = en ? 'Overview' : '工作台'
      const applications = en ? 'Applications' : '申请总表'
      const shortcut = content.getByRole('button', { name: en ? 'Find opportunities with the assistant' : '请助手查找机会' })
      const pulse = content.getByRole('link', { name: en ? 'All updates' : '全部动态', exact: true })
      await pulse.waitFor()
      await page.screenshot({ path: `${shots}/phd-fallback-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      catalogFails = false
      await content.getByRole('button', { name: en ? 'Retry' : '重试', exact: true }).click()
      await shortcut.waitFor()
      const setup = content.getByTestId('plugin-agent-setup')
      await setup.waitFor()
      const nextUp = content.getByRole('region', { name: en ? 'Coming up' : '近期日程', exact: true })
      const nextUpHandle = await nextUp.elementHandle()
      assert.ok(await setup.evaluate((card, heading) => Boolean(heading && heading.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING), nextUpHandle))
      await pulse.waitFor({ state: 'detached' })
      await content.getByRole('link', { name: en ? 'Draft research statement' : '准备研究陈述' }).waitFor()
      await page.getByText('Unavailable in collaboration fixture', { exact: true }).waitFor({ state: 'hidden' })
      const recentChanges = content.getByRole('button', { name: en ? /^Recent application changes/ : /^最近申请变更/ })
      await recentChanges.click()
      await page.screenshot({ path: `${shots}/phd-overview-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      await content.getByRole('link', {name: 'Fixture University · Systems PhD'}).and(content.locator('a[href*="history=history-status"]')).click()
      const historySection = content.getByRole('region', {name: en ? 'Application history' : '申请历史'})
      const selectedChange = historySection.locator('[aria-current="true"]')
      await selectedChange.waitFor()
      assert.equal(await selectedChange.getByText('fixture-writer').count(), 0)
      assert.equal(new URL(page.url()).searchParams.get('history'), applicationChange.id)
      await page.screenshot({ path: `${shots}/phd-history-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      await page.goBack()
      await shortcut.waitFor()
      assert.deepEqual(await nav.getByRole('link').allTextContents(), en
        ? [overview, applications, 'Opportunities', 'Supervisors', 'Materials', 'Tasks', 'Notes', 'Files & Code', 'Agents', 'Rooms', 'Updates']
        : [overview, applications, '申请机会', '导师联系', '申请材料', '任务看板', '项目笔记', '文件与代码', '项目助手', '讨论室', '项目动态'])
      await page.screenshot({ path: `${shots}/phd-navigation-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      assert.deepEqual(archived, [], 'Reading reminders in Overview does not acknowledge them')
      const opportunitiesEntry = nav.getByRole('link', { name: en ? 'Opportunities' : '申请机会', exact: true })
      if (mobile) await opportunitiesEntry.tap()
      else await opportunitiesEntry.press('Enter')
      const resultsHeading = content.getByRole('heading', {name: en ? 'Opportunity results' : '机会结果', exact: true})
      const historyEntry = content.getByRole('link', {name: en ? 'Search history' : '搜索历史', exact: true})
      const title = content.getByRole('link', {name: verified.title, exact: true})
      await resultsHeading.waitFor()
      await title.waitFor()
      const foundLabel = en ? 'First found' : '首次发现'
      const foundInRow = content.locator('[data-opportunity-id="verified-opportunity"]').getByText(foundLabel, {exact: false})
      assert.equal(await foundInRow.locator('time').getAttribute('datetime'), verified.created_at)
      const resultTitles = content.locator('h3 a')
      assert.deepEqual(await resultTitles.allTextContents(), [verified.title, possible.title, lead.title, closed.title])
      assert.equal(await content.getByText(batch.criteria[0], {exact: true}).count(), 0)
      await content.getByText(en ? 'No recurring search' : /尚未|未安排|未设置/).first().waitFor()
      await page.screenshot({path: `${shots}/phd-opportunities-${locale}-${theme}-${width}.png`, animations: 'disabled'})
      const filters = content.getByRole('group', {name: en ? 'Filter opportunities' : '筛选机会'})
      assert.equal(await filters.getByRole('button', {name: en ? 'All opportunities 4' : '全部机会 4', exact: true, pressed: true}).count(), 1)
      await filters.getByRole('button', {name: en ? 'Needs verification 1' : '待核实 1', exact: true}).click()
      await content.getByRole('link', {name: lead.title, exact: true}).waitFor()
      await title.waitFor({state: "hidden"})
      await filters.getByRole('button', {name: en ? 'Closed or ineligible 1' : '已关闭或不符合资格 1', exact: true}).click()
      await content.getByRole('link', {name: closed.title, exact: true}).waitFor()
      await filters.getByRole('button', {name: en ? 'Verified and open 2' : '已核实且开放 2', exact: true}).click()
      await title.click()
      const detailTitle = content.getByRole('heading', {name: verified.title, exact: true})
      await detailTitle.waitFor()
      const foundInDetail = detailTitle.locator('..').getByText(foundLabel, {exact: false})
      assert.equal(await foundInDetail.locator('time').getAttribute('datetime'), verified.created_at)
      await content.getByText(verified.verification.eligibility.excerpt, {exact: false}).waitFor()
      assert.equal(await content.getByRole('link', {name: en ? 'Official posting' : '官网岗位页面'}).getAttribute('href'), official)
      await content.getByRole('button', {name: en ? 'Prepare outreach' : '准备套磁', exact: true}).waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await page.screenshot({path: `${shots}/phd-opportunity-detail-${locale}-${theme}-${width}.png`, animations: 'disabled'})
      const back = content.getByRole('link', {name: en ? 'Back to list' : '返回列表', exact: true})
      assert.equal(await back.locator('svg[aria-hidden="true"]').count(), 1)
      assert.equal(await back.locator('.sr-only').count(), 1)
      await back.click()
      assert.equal(new URL(page.url()).searchParams.get('filter'), 'verified')
      await historyEntry.click()
      const batchEntry = content.getByRole('link', {name: /Funded systems PhD positions/})
      await batchEntry.getByRole('heading', { level: 3 }).waitFor()
      assert.equal(await batchEntry.locator('time').count(), 1)
      await page.screenshot({path: `${shots}/phd-search-history-${locale}-${theme}-${width}.png`, animations: 'disabled'})

      if (en && theme === 'dark') {
        assert.deepEqual(archived, ['home-alert'], 'direct Opportunities entry acknowledges the existing search reminder only')
        alerts.push(alert('batch-alert'))
        failBatch = true
        await batchEntry.click()
        await content.getByRole('alert').waitFor()
        assert.deepEqual(archived, ['home-alert'], 'failed batches keep their reminders')
        const visibility = await page.evaluateHandle(() => {
          let visible = true
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible ? 'visible' : 'hidden' })
          return next => { visible = next; document.dispatchEvent(new Event('visibilitychange')) }
        })
        await visibility.evaluate((set, value) => set(value), false)
        failBatch = false
        await content.getByRole('button', {name: 'Retry', exact: true}).click()
        await title.waitFor()
        await title.scrollIntoViewIfNeeded()
        assert.deepEqual(archived, ['home-alert'], 'successful results in a hidden tab keep their reminders')
        alerts.push(alert('new-batch-alert'))
        let release
        const permissionRead = new Promise(resolve => {
          holdProjectRead = () => new Promise(unblock => { release = unblock; resolve() })
        })
        await visibility.evaluate((set, value) => set(value), true)
        await permissionRead
        await visibility.evaluate((set, value) => set(value), false)
        const permissionResponse = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/projects/${phd.id}`))
        release()
        await permissionResponse
        await page.evaluate(() => new Promise(requestAnimationFrame))
        assert.deepEqual(archived, ['home-alert'], 'hiding during the permission recheck prevents archive')
        failArchive = true
        const acknowledgement = page.waitForResponse(response => response.url().includes('/actions/activity.archive') && response.ok())
        await visibility.evaluate((set, value) => set(value), true)
        await acknowledgement
        assert.ok(failedArchiveKey, 'a temporary archive failure is retried')
        assert.deepEqual(archived, ['home-alert', 'batch-alert'])
        const listBefore = listReads
        const liveRead = page.waitForResponse(response => response.url().includes('opportunity_search.get'))
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await liveRead
        assert.equal(listReads, listBefore, 'a batch refresh needs only its own results')
        assert.deepEqual(archived, ['home-alert', 'batch-alert'], 'live refresh keeps new alerts even for the same batch')
      } else await batchEntry.click()

      await title.waitFor()
      const batchDetails = content.locator('details').filter({hasText: en ? 'Criteria, sources and coverage' : '搜索条件、来源和覆盖缺口'})
      const gap = batchDetails.getByText(batch.coverage_gaps[0], {exact: true})
      assert.equal(await gap.isVisible(), false)
      await page.screenshot({path: `${shots}/phd-search-batch-${locale}-${theme}-${width}.png`, animations: 'disabled'})
      await batchDetails.locator('summary').click()
      await gap.waitFor()
      const second = content.getByRole('link', {name: revised.title, exact: true})
      await second.click()
      const detailParams = new URL(page.url()).searchParams
      assert.equal(detailParams.get('batch'), batch.id)
      assert.equal(detailParams.get('index'), '1')
      assert.equal(detailParams.get('opportunity'), verified.id)
      await content.getByText(revised.verification.eligibility.excerpt, {exact: false}).waitFor()
      await page.screenshot({path: `${shots}/phd-second-observation-${locale}-${theme}-${width}.png`, animations: 'disabled'})
      assert.equal(await content.getByText(verified.verification.eligibility.excerpt, {exact: false}).count(), 0)
      await content.getByRole('button', {name: en ? 'Prepare outreach' : '准备套磁', exact: true}).click()
      await content.getByRole('alert').waitFor()
      assert.deepEqual(outreach, [{project_id: phd.id, opportunity_id: verified.id,
        task_language: en ? 'en' : 'zh-CN', batch_id: batch.id, batch_result_index: 1}])
      await content.getByRole('link', {name: en ? 'Back to list' : '返回列表', exact: true}).click()
      await second.waitFor()
      if (en && theme === 'dark') {
        await page.goto(baseUrl + batchTarget + `&opportunity=${verified.id}`)
        await content.getByText(verified.verification.eligibility.excerpt, {exact: false}).waitFor()
        for (const index of ['2', '-1', '1.0', '30']) {
          await page.goto(baseUrl + batchTarget + `&opportunity=${verified.id}&index=${index}`)
          await content.getByRole('alert').waitFor()
          assert.equal(await content.getByRole('button', {name: 'Prepare outreach'}).count(), 0)
        }
        phd.current_user_can_write = false
        await page.goto(baseUrl + batchTarget.split('?')[0])
        await resultsHeading.waitFor()
        assert.equal(await content.getByRole('link', {name: 'Search directions', exact: true}).count(), 0)
        await content.getByRole('link', {name: 'Search history', exact: true}).waitFor()
        alerts.push(alert('lead-alert', batchTarget, lead.title))
        homeItems = []
        await page.reload()
        await page.getByText('No saved opportunities yet.', {exact: true}).waitFor()
        await filters.getByRole('button', {name: 'All opportunities 0', exact: true, pressed: true}).waitFor()
        assert.ok(!archived.includes('lead-alert'), 'empty results preserve matching reminders')
        homeItems = [closed, lead, possible, verified]
        const refreshedHome = page.waitForResponse(response => response.url().includes('opportunity.list'))
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await refreshedHome
        await title.waitFor()
        await page.getByRole('button', {name: 'Needs verification 1', exact: true}).click()
        await content.getByRole('link', {name: lead.title, exact: true}).waitFor()
        assert.ok(!archived.includes('lead-alert'), 'a background update cannot add eligible results to the visit')
        await page.goto(baseUrl + batchTarget.split('?')[0] + '?filter=verified')
        await title.waitFor()
        assert.ok(!archived.includes('lead-alert'), 'a filtered-out match keeps its reminder beside visible results')
        const leadAcknowledgement = page.waitForResponse(response => response.url().includes('/actions/activity.archive')
          && response.request().postDataJSON().activity_id === 'lead-alert')
        await page.getByRole('button', {name: 'Needs verification 1', exact: true}).click()
        await content.getByRole('link', {name: lead.title, exact: true}).scrollIntoViewIfNeeded()
        await leadAcknowledgement
        phd.current_user_can_write = true
        schedule = {search_id: 'search-1', frequency: 'weekly', timezone: 'Europe/London', criteria: ['Current direction'],
          scope_kind: 'specific', source_preset: 'uk_then_europe', revision: 'schedule-revision',
          status: 'paused', batch_id: null, next_run_at: null, immediate_pending: false, outcome: 'failed',
          failure_reason: 'round_ended_without_batch', consecutive_failures: 1, auto_paused: true, last_success: null}
        const opportunitiesPath = batchTarget.split('?')[0]
        await page.goto(baseUrl + opportunitiesPath)
        await content.getByText('Paused · Mondays at 09:00', {exact: true}).waitFor()
        await content.getByRole('link', {name: 'Needs attention', exact: true}).click()
        await content.getByRole('heading', {name: 'Search directions', exact: true}).waitFor()
        await content.getByText('The round ended without saving results. Check the assistant runtime and public browsing.').waitFor()
        await content.getByRole('button', {name: 'Resume search', exact: true}).waitFor()
        const draft = new URLSearchParams({search_plan: JSON.stringify({scope_kind: 'specific', criteria: ['Proposed direction']})})
        await page.goto(`${baseUrl}${opportunitiesPath}?${draft}`)
        await content.getByRole('heading', {name: 'Review search plan', exact: true}).waitFor()
        assert.equal(await content.getByRole('textbox', {name: /Criteria used/}).inputValue(), 'Proposed direction')
        await content.getByRole('button', {name: 'Cancel', exact: true}).click()
        await content.getByText('Current direction', {exact: true}).waitFor()
        // A rule set through schedule control in a conversation reads as a custom schedule, with what keeps it.
        schedule = {...schedule, status: 'active', auto_paused: false, failure_reason: null, outcome: 'saved', timezone: 'Asia/Tokyo',
          next_run_at: '2026-11-10T23:30:00.000Z', schedule: {kind: 'calendar', times: ['08:30', '20:00'], weekdays: [1, 2, 3, 4, 5], timezone: 'Asia/Tokyo'},
          schedule_description: 'on weekdays at 08:30, 20:00 (Asia/Tokyo)'}
        await page.goto(`${baseUrl}${opportunitiesPath}?view=search`)
        await content.getByText(/Custom schedule \(set in conversation\): .*08:30.*20:00/).waitFor()
        await content.getByText('The custom schedule stays while frequency and time zone are unchanged; changing either replaces it.', {exact: true}).waitFor()
        await page.screenshot({path: `${shots}/phd-search-custom-schedule-${locale}-${theme}-${width}.png`, animations: 'disabled'})
        // The compact line above results shows the rule itself.
        await page.goto(baseUrl + opportunitiesPath)
        await content.getByText(/^Active · .*08:30.*20:00/).first().waitFor()
      }
      await nav.getByRole('link', { name: en ? 'Updates' : '项目动态', exact: true }).click()
      await content.getByRole('heading', { name: en ? 'Updates' : '项目动态', exact: true }).waitFor()
      const applicationsLink = nav.getByRole('link', { name: applications, exact: true })
      if (mobile) await applicationsLink.tap()
      else await applicationsLink.press('Enter')
      await content.getByText(en ? 'No applications yet.' : '还没有申请。', { exact: true }).waitFor()
      await content.locator('#gmail-application-updates').waitFor()
      assert.match(page.url(), /\/plugins\/phd_application\/board$/)
      await page.screenshot({ path: `${shots}/phd-applications-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      const materialsLink = nav.getByRole('link', { name: en ? 'Materials' : '申请材料', exact: true })
      if (mobile) await materialsLink.tap()
      else await materialsLink.press('Enter')
      await content.getByText('Unlinked note', { exact: false }).waitFor()
      assert.equal(await content.locator('#gmail-application-updates').count(), 0)
      await page.screenshot({ path: `${shots}/phd-material-notes-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      const filesTab = content.getByRole('tab', { name: en ? 'Files' : '文件', exact: true })
      await filesTab.click()
      await content.getByText('existing.txt', { exact: true }).waitFor()
      const originalsTab = content.getByRole('tab', { name: en ? 'PDF & Word' : 'PDF 与 Word', exact: true })
      await originalsTab.click()
      const downloadLabel = title => en ? `Download original: ${title}` : `下载原件：${title}`
      const existingDownload = content.getByRole('button', { name: downloadLabel(existingOriginal.title), exact: true })
      const [docx] = await Promise.all([page.waitForEvent('download'), existingDownload.click()])
      assert.equal(docx.suggestedFilename(), existingOriginal.title)
      assert.equal(readFileSync(await docx.path(), 'utf8'), 'fixture-original')
      const originalUpload = content.getByRole('button', { name: en ? 'Upload document' : '上传文档', exact: true })
      await content.getByLabel(en ? 'Local file' : '本地文件', { exact: true })
        .setInputFiles({ name: newOriginal.title, mimeType: 'application/pdf', buffer: originalBytes })
      await originalUpload.click()
      const newDownload = content.getByRole('button', { name: downloadLabel(newOriginal.title), exact: true })
      const [pdf] = await Promise.all([page.waitForEvent('download'), newDownload.click()])
      assert.equal(pdf.suggestedFilename(), newOriginal.title)
      assert.deepEqual(readFileSync(await pdf.path()), originalBytes)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no overflow in the original file list')
      await page.screenshot({ path: `${shots}/phd-material-originals-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      // A PDF's name reads it in Rainver; a Word file is only downloaded.
      assert.equal(await content.getByRole('button', { name: new RegExp(`(Read|阅读).*${existingOriginal.title}`) }).count(), 0)
      await content.getByRole('button', { name: en ? `Read ${newOriginal.title}` : `阅读 ${newOriginal.title}`, exact: true }).click()
      await page.waitForURL(url => url.pathname.endsWith('/artifacts/original-pdf') && url.searchParams.get('project_id') === phd.id)
      await page.locator('.pdfViewer .page canvas').first().waitFor()
      await page.screenshot({ path: `${shots}/phd-material-pdf-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      await page.getByRole('link', { name: en ? 'Open Project' : '打开项目' }).first().click()
      await content.getByText('Unlinked note', { exact: false }).or(newDownload).or(content.getByText('existing.txt', { exact: true })).first().waitFor()
      await filesTab.click()
      await content.getByText('existing.txt', { exact: true }).waitFor()
      const manage = content.getByRole('link', { name: en ? 'Manage workspace folders' : '管理工作区文件夹' })
      assert.equal(await manage.getAttribute('href'), base + '/files')
      const upload = content.getByRole('button', { name: en ? 'Upload file' : '上传文件', exact: true })
      const input = content.getByLabel(en ? 'Local file' : '本地文件', { exact: true })
      await input.setInputFiles({ name: 'unsupported.pdf', mimeType: 'application/pdf', buffer: Buffer.from([0, 255, 0]) })
      await upload.click()
      await content.getByRole('alert').filter({ hasText: en ? /UTF-8/ : /请选择/ }).waitFor()
      assert.equal(uploaded, false)
      await input.setInputFiles({ name: 'uploaded.txt', mimeType: 'text/plain', buffer: Buffer.from(draftBody) })
      await upload.click()
      const uploadedLink = content.getByRole('link', { name: 'uploaded.txt', exact: true })
      await uploadedLink.waitFor()
      assert.equal(uploaded, true)
      await page.screenshot({ path: `${shots}/phd-material-files-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      await uploadedLink.click()
      await page.waitForURL(url => url.pathname === base + '/files' && url.searchParams.get('path') === 'uploaded.txt')
      await content.getByText(draftBody.trim(), { exact: true }).first().waitFor()
      await content.getByRole('button', { name: /^(History|历史|版本历史)$/ }).click()
      const history = content.getByRole('dialog', { name: en ? 'File history' : '文件历史' })
      await history.getByRole('button', { name: en ? /file creation/ : /创建文件/ }).click()
      await history.getByText(en ? '(file did not exist before this revision)' : '（这个版本之前没有该文件）', { exact: true }).waitFor()
      await history.getByRole('button', { name: en ? 'Close' : '关闭', exact: true }).click()

      await page.screenshot({ path: `${shots}/phd-material-file-destination-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      phd.current_user_can_write = false
      await page.goto(baseUrl + base + '/plugins/phd_application/materials?view=files')
      await content.getByText('uploaded.txt', { exact: true }).waitFor()
      assert.equal(await upload.count(), 0)
      await originalsTab.click()
      await newDownload.waitFor()
      assert.equal(await originalUpload.count(), 0)
      phd.current_user_can_write = true

      await nav.getByRole('link', { name: overview, exact: true }).click()
      await shortcut.click()
      const sidecar = page.getByTestId('project-chat-sidecar')
      await sidecar.getByText(en ? 'New messages go to Critical Reviewer' : '新消息将发给 Critical Reviewer', { exact: true }).waitFor()
      await page.screenshot({ path: `${shots}/phd-chat-${locale}-${theme}-${width}.png`, animations: 'disabled' })

      // Vite gives the plugin's view its own chunk. Block the same URL in a fresh document.
      const pluginChunk = await page.evaluate(() => performance.getEntriesByType('resource')
        .find(resource => /\/assets\/operationViews-[^/]+\.js$/.test(resource.name))?.name)
      assert.ok(pluginChunk, 'the PhD view loads from its own chunk')
      const failChunk = route => route.abort('failed')
      await page.route(pluginChunk, failChunk)
      await page.evaluate(projectId => localStorage.setItem(`project.sidecar.${projectId}.open`, 'false'), phd.id)
      await page.goto(baseUrl + base)
      await pulse.waitFor()
      const reload = content.getByRole('button', { name: en ? 'Reload this tab' : '重新加载此标签页' })
      await reload.waitFor()
      await page.screenshot({ path: `${shots}/phd-chunk-failure-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      await page.unroute(pluginChunk, failChunk)
      await reload.click()
      await shortcut.waitFor()
      await pulse.waitFor({ state: 'detached' })
      for (const change of ['disable', 'unbind']) {
        if (change === 'disable') enabled = false
        else bound = false
        await page.evaluate(([kind, projectId]) => window.dispatchEvent(kind === 'disable'
          ? new CustomEvent('rainver:plugin-state-changed')
          : new CustomEvent('rainver:project-plugin-bindings-changed', { detail: { projectId } })), [change, phd.id])
        await page.locator('[data-project-tabs]').getByRole('link', { name: en ? 'Automations' : '自动化', exact: true }).waitFor()
        await shortcut.waitFor({ state: 'detached' })
        await pulse.waitFor()
        await page.screenshot({ path: `${shots}/phd-${change}-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        if (change === 'disable') {
          enabled = true
          await page.evaluate(() => window.dispatchEvent(new CustomEvent('rainver:plugin-state-changed')))
          await shortcut.waitFor()
        }
      }
      // A saved link still mounts the existing route after the navigation changes.
      await page.goto(`${baseUrl}${base}/plugins/${phdPluginId}/board`)
      await content.getByRole('status').filter({ hasText: en ? /disabled/ : /停用|禁用|权限/ }).waitFor()
    } finally {
      await page.close()
    }
  })
}

for (const width of [1280, 390]) {
  test(`Room conversation exposes Notes citations (${width}px)`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    try {
      await mockApi(page)
      await page.goto(baseUrl + `${base}/rooms?room=${mainline.id}&conversation=${conversation.id}`)
      const details = page.getByRole('button', { name: width < 1024 ? 'Conversations and Room details' : 'Conversation details and notes' })
      await details.waitFor()
      assert.equal(await page.getByRole('button', { name: 'Citing notes' }).count(), 0)
      await details.click()
      await page.getByRole('button', { name: 'Copy link for Notes' }).waitFor()
      await page.getByRole('button', { name: 'Citing notes' }).click()
      const link = page.getByRole('link', { name: 'Discussion notes' })
      assert.equal(await link.getAttribute('href'),
        `/spaces/${space.id}/knowledge/notes/citing-note#note-block-conversation-paragraph`)
      const bounds = await link.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width)
      if (process.env.NOTES_REFERENCE_SHOTS) {
        await page.screenshot({ path: `${process.env.NOTES_REFERENCE_SHOTS}/room-citing-notes-${width}.png` })
      }
      await page.route(`**/api/v1/rooms/${mainline.id}/conversations?*`, route =>
        route.fulfill({ json: pageOf([{ ...conversation, status: 'archived' }]) }))
      await page.reload()
      await page.getByText(conversation.title, { exact: true }).first().waitFor()
      if (!await page.getByRole('dialog').isVisible()) await details.click()
      await page.getByText(/Who answers is chosen per message/).waitFor()
      assert.equal(await page.getByRole('button', { name: 'Citing notes' }).count(), 0)
      assert.equal(await page.getByRole('button', { name: 'Copy link for Notes' }).count(), 0)
    } finally {
      await page.close()
    }
  })
}

for (const [width, locale, theme] of [[1024, 'en', 'dark'], [390, 'zh-CN', 'light']]) {
  test(`Today and Pulse weekly review keep sharing explicit (${width}px)`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 }, serviceWorkers: 'block', timezoneId: 'Europe/London' })
    const zh = locale === 'zh-CN'
    const label = (en, cn) => zh ? cn : en
    const personal = { id: 'review-personal', type: 'personal', name: 'Personal', role: 'owner' }
    const capturedAt = '2026-12-02T12:00:00.000Z'
    const captureText = 'Consider comparing the archived baseline.'
    const updates = { items: [{
      id: 'week-progress', event_kind: 'project.reported', summary: 'The comparison baseline is ready',
      occurred_at: capturedAt, subject: null, actor: { display_name: 'Avery' },
    }], next_cursor: null, viewer_can_write: true }
    let capture = null
    const refusals = [
      { id: 'already-filed', content: 'Already filed elsewhere', status: 409, code: 'operation_conflict' },
      { id: 'source-derived', content: 'Source-derived capture', status: 422, code: 'operation_invalid_input' },
      { id: 'missing-capture', content: 'Unavailable capture', status: 404, code: 'operation_not_found' },
    ]
    const attempts = []
    let reads = 0
    let shared = false
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await page.clock.setFixedTime(new Date(capturedAt))
      await mockApi(page)
      await page.route('**/api/v1/home/summary?*', route => route.fulfill({ json: {
        recent_runs: [], active_tasks: [], recent_artifacts: [], suggested_actions: [], operations_in_progress: [],
        pending_proposals: { count: 0, items: [] }, task_summary: { total_open: 0, blocked_count: 0 },
        run_stats_today: { created: 0 }, activity_summary: { raw_count: 0 },
        source_summary: { pending_reading_items: 0, candidate_evidence: 0 },
        model_provider_status: { enabled_model_providers_count: 0 },
        runtime_status: { real_adapters_configured_count: 0, configured_runtime_keys: [] },
      } }))
      await page.route('**/api/v1/sessions?*', route => route.fulfill({ json: pageOf([]) }))
      await page.route('**/api/v1/me/spaces', route => route.fulfill({ json: [space, personal] }))
      await page.route('**/api/v1/actions/capture.create', async route => {
        assert.equal(route.request().headers()['x-rainver-space-id'], personal.id)
        assert.deepEqual(route.request().postDataJSON(), { text: captureText, destination: 'personal_inbox' })
        capture = { id: 'review-capture', space_id: personal.id, owner_user_id: 'user-collab', visibility: 'private',
          content: captureText, occurred_at: capturedAt }
        await route.fulfill({ json: { status: 'succeeded', data: { space_id: personal.id, activity_id: capture.id } } })
      })
      await page.route('**/api/v1/activity?*', route => {
        assert.equal(route.request().headers()['x-rainver-space-id'], personal.id)
        reads++
        return route.fulfill({ json: capture && !shared
          ? [capture, ...refusals.map(({ id, content }) => ({ ...capture, id, content }))]
          : [] })
      })
      await page.route('**/api/v1/me/filings', async route => {
        const { activity_id, target_project_id } = route.request().postDataJSON()
        assert.equal(target_project_id, project.id)
        const key = route.request().headers()['idempotency-key']
        assert.ok(key)
        const refusal = refusals.find(value => value.id === activity_id)
        const prior = attempts.filter(attempt => attempt.id === activity_id).length
        attempts.push({ id: activity_id, key })
        if (refusal) {
          return route.fulfill({ status: refusal.status, json: { error: { code: refusal.code, retryable: false } } })
        }
        assert.equal(activity_id, capture.id)
        if (prior === 0) {
          return route.fulfill({ status: 409, json: { error: { code: 'idempotency_in_progress', retryable: true } } })
        }
        if (prior === 1) {
          return route.fulfill({ status: 503, json: { error: { code: 'operation_temporarily_unavailable', retryable: true } } })
        }
        shared = true
        await route.fulfill({ json: { status: 'succeeded', data: { object_id: 'shared-capture-note' } } })
      })
      await page.route('**/api/v1/knowledge/notes/query', route => route.fulfill({
        json: { items: [{ id: 'key-note', title: 'Comparison notes', excerpt: 'Use the archived baseline.', updated_at: '2026-11-01T12:00:00.000Z' }], has_more: false },
      }))
      await page.route(`**/api/v1/projects/${project.id}/board`, route => route.fulfill({ json: { cards: [
        { id: 'finished-task', title: 'Prepare comparison baseline', status: 'done', responsible: { kind: 'user', id: 'user-collab', display_name: 'Avery' }, active_run_count: 0, updated_at: capturedAt, due_at: null, completed_at: capturedAt },
        { id: 'older-task', title: 'Old completed task', status: 'done', responsible: { kind: 'user', id: 'user-collab', display_name: 'Avery' }, active_run_count: 0, updated_at: capturedAt, due_at: null, completed_at: '2026-11-29T12:00:00.000Z' },
      ] } }))
      await page.route(`**/api/v1/projects/${project.id}/updates?*`, route => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor')
        assert.ok(cursor === null || cursor === 'evidence-page', `Unexpected Updates cursor ${cursor}`)
        const anchored = new URL(route.request().url()).searchParams.get('limit') === '50'
        const data = anchored && !cursor ? { ...updates, items: [], next_cursor: 'evidence-page' } : updates
        return route.fulfill({ json: data })
      })
      await page.goto(`${baseUrl}/spaces/${space.id}/today`)
      const note = page.getByRole('textbox', { name: label('Quick note', '随手记') })
      await note.fill(captureText)
      await page.screenshot({ path: `${shots}/weekly-review-today-${width}.png` })
      await page.getByRole('button', { name: label('Save privately', '保存为个人记录') }).click()
      await page.getByRole('link', { name: label('Open saved note', '打开已保存的记录') }).waitFor()
      await page.goto(baseUrl + base)
      const entry = page.getByRole('button', { name: label('This week’s review', '本周复盘') })
      await entry.waitFor()
      await page.screenshot({ path: `${shots}/weekly-review-pulse-${width}.png` })
      await entry.click()
      const review = page.getByRole('dialog', { name: label('This week’s review', '本周复盘') })
      await review.getByRole('link', { name: 'Prepare comparison baseline' }).waitFor()
      assert.equal(await review.getByText('Old completed task').count(), 0)
      assert.equal(await review.getByText(captureText).count(), 0)
      await review.getByRole('link', { name: 'Comparison notes' }).waitFor()
      await review.getByText(label('Includes notes from any date.', '包含任意日期的笔记。')).waitFor()
      await page.screenshot({ path: `${shots}/weekly-review-dialog-${width}.png`, animations: 'disabled' })
      const box = await review.boundingBox()
      assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 800, JSON.stringify(box))
      await review.getByRole('button', { name: label('Choose a personal capture', '选择个人随手记') }).click()
      const include = label('Include in shared review', '选入共享复盘')
      const choose = content => review.getByRole('listitem').filter({ hasText: content }).getByRole('button', { name: include })
      const confirm = page.getByRole('dialog', { name: include })
      const share = () => confirm.getByRole('button', { name: label('Share capture', '共享随手记') }).click()
      await choose(captureText).click()
      await confirm.getByText(captureText, { exact: true }).waitFor()
      assert.equal(attempts.length, 0)
      await page.screenshot({ path: `${shots}/weekly-review-confirm-${width}.png`, animations: 'disabled' })
      await share()
      const retry = review.getByText(label('Could not share the capture. Select it again to retry.', '无法共享随手记，请重新选择后重试。'))
      await retry.waitFor()
      await page.screenshot({ path: `${shots}/weekly-review-retry-${width}.png`, animations: 'disabled' })
      await choose(captureText).click()
      await share()
      await retry.waitFor()
      assert.equal(attempts[0].key, attempts[1].key)
      for (const { content } of refusals) {
        const previousReads = reads
        await choose(content).click()
        await confirm.getByText(content, { exact: true }).waitFor()
        await share()
        await review.getByText(label(
          'This capture could not be shared and was removed from the choices.',
          '这条随手记无法共享，已从可选列表中移除。',
        )).waitFor()
        await choose(captureText).waitFor()
        assert.ok(reads > previousReads)
        assert.equal(await choose(content).count(), 0)
      }
      await page.screenshot({ path: `${shots}/weekly-review-refused-${width}.png`, animations: 'disabled' })
      await choose(captureText).click()
      await share()
      await review.getByRole('link', { name: label('Open shared note', '打开共享笔记') }).waitFor()
      assert.equal(attempts.length, 6)
      assert.equal(attempts[0].key, attempts.at(-1).key)
      await review.getByRole('link', { name: 'The comparison baseline is ready' }).click()
      await page.getByTestId('update-week-progress').waitFor()
      await page.screenshot({ path: `${shots}/weekly-review-evidence-${width}.png` })
    } finally {
      await page.close()
    }
  })
}

for (const [locale, width] of [['en', 1280], ['zh-CN', 390]]) {
  test(`Materials retries the staged text revision from Files (${locale}, ${width})`, async () => {
    const en = locale === 'en'
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(10000)
    const folder = 'materials-folder'
    const root = `/projects/${project.id}/folders/${folder}`
    const draftBody = 'Uploaded through Materials\n'
    let occupied = true
    let draftCreates = 0
    let saveAttempts = 0
    let polls = 0
    let readbacks = 0
    let createKey, saveKey
    const releaseSave = Promise.withResolvers()
    try {
      await page.addInitScript(locale => localStorage.setItem('rainver:locale', locale), locale)
      await mockApi(page)
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        const key = route.request().headers()['idempotency-key']
        const draftReceipt = {id: 'staged', version: 3, project_id: project.id, space_id: space.id, folder_id: folder}
        const ok = json => route.fulfill({ json })
        const result = data => ok({ status: 'succeeded', data })
        switch (path) {
          case '/me/plugins/effective': return ok({ spaces: [{ space_id: space.id, plugins: { [phdPluginId]: { enabled: true, visible: true } } }] })
          case '/plugins': return ok({ items: [{descriptor: phdDescriptor, effective: {enabled: true}}] })
          case '/queries/official_plugin.project_binding.list': return result({project_id: project.id, can_manage: true, items: [{
            plugin_id: phdPluginId, status: 'bound', effective: true, plugin_enabled: true,
          }]})
          case `/projects/${project.id}/folders`: return ok(pageOf([{id: folder, name: 'Synthetic folder', status: 'active'}]))
          case `${root}/tree`: return ok({name: '.', path: '.', type: 'dir', children: []})
          case `${root}/file/drafts/other-draft`: return ok({id: 'other-draft', version: 9})
          case '/actions/project.folder.draft.upsert': {
            const input = route.request().postDataJSON()
            assert.equal(input.expected_version, null)
            assert.equal(input.base_exists, false)
            assert.ok(key)
            if (key === createKey) return result(draftReceipt)
            if (occupied) return route.fulfill({status: 409, json: {error: {
              code: 'operation_conflict', domain: 'project_folders', metadata: {code: 'draft_version_conflict', current_draft_id: 'other-draft'},
            }}})
            assert.equal(input.relative_path, 'uploaded.txt')
            assert.equal(input.content, draftBody)
            ++draftCreates
            occupied = true
            createKey = key
            return route.abort('failed') // Create committed, response lost.
          }
          case '/actions/project.folder.draft.save': {
            const input = route.request().postDataJSON()
            assert.equal(input.draft_id, 'staged')
            assert.equal(input.draft_version, 3)
            assert.ok(key)
            assert.notEqual(key, createKey)
            ++saveAttempts
            if (!saveKey) {
              saveKey = key // The writer consumed the staged version.
              await releaseSave.promise
              return route.abort('failed')
            }
            if (key !== saveKey) return route.fulfill({status: 404, json: {}})

            return result({id: 'saved', project_id: project.id, space_id: space.id, folder_id: folder})
          }
          case `/projects/${project.id}/folder-io/saved`:
            if (++polls === 1) return route.fulfill({status: 503, json: {}})
            return ok({status: 'succeeded', result: {
              kind: 'save_draft', path: 'uploaded.txt', workspace_location_id: 'fixture-location', draft_deleted: true,
            }})
          case `${root}/file/drafts/staged`:
          case `${root}/file`:
          case `${root}/file/draft`:
            ++readbacks
            return route.fulfill({status: 404, json: {}})
          default: return route.fallback()
        }
      })
      await page.goto(baseUrl + base + '/plugins/phd_application/materials?view=files')
      const content = page.locator('[data-project-area-content]')
      const input = content.getByLabel(en ? 'Local file' : '本地文件', { exact: true })
      const upload = content.getByRole('button', { name: en ? 'Upload file' : '上传文件', exact: true })
      const textFile = { name: 'uploaded.txt', mimeType: 'text/plain', buffer: Buffer.from(draftBody) }
      const conflict = content.getByRole('alert').filter({ hasText: en ? /conflicts/ : /冲突/ })
      await input.setInputFiles(textFile)
      await upload.click()
      await conflict.waitFor()
      assert.equal(saveAttempts, 0)
      occupied = false // The owner releases the pre-existing draft in Files & Code.
      await upload.click()
      await content.getByRole('alert').filter({ hasText: en ? /could not be saved/ : /无法保存文件/ }).waitFor()
      assert.equal(draftCreates, 1)
      // Refocusing refreshes the slot catalog and rebuilds the document adapter.
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/tree?path=.&offset=0')),
        page.evaluate(() => window.dispatchEvent(new Event('focus'))),
      ])
      await Promise.all([
        page.waitForRequest(request => request.url().endsWith('/actions/project.folder.draft.save')),
        upload.click(),
      ])
      // Radix unmounts Files. Its replacement must share the outstanding upload.
      await content.getByRole('tab', { name: en ? 'Notes' : '笔记', exact: true }).click()
      await content.getByRole('tab', { name: en ? 'Files' : '文件', exact: true }).click()
      await input.setInputFiles(textFile)
      await upload.click()
      await content.getByRole('alert').filter({ hasText: en ? /already in progress/ : /上传正在进行/ }).waitFor()
      const lostSave = page.waitForEvent('requestfailed', request => request.url().endsWith('/actions/project.folder.draft.save'))
      releaseSave.resolve()
      await lostSave
      await input.setInputFiles({ ...textFile, name: 'different.txt' })
      await upload.click()
      await conflict.waitFor()
      assert.equal(saveAttempts, 1)
      await input.setInputFiles({ ...textFile, buffer: Buffer.from(draftBody.replace('\n', '\r\n')) })
      await upload.click()
      await conflict.waitFor()
      assert.equal(saveAttempts, 1)
      await input.setInputFiles(textFile)
      await upload.click()
      await content.getByRole('alert').filter({ hasText: en ? /could not be saved/ : /无法保存文件/ }).waitFor()
      assert.equal(polls, 1)
      await upload.click()
      const uploadedLink = content.getByRole('link', { name: 'uploaded.txt', exact: true })
      await uploadedLink.waitFor()
      assert.equal(draftCreates, 1)
      assert.equal(saveAttempts, 2)
      assert.equal(polls, 2)
      assert.equal(readbacks, 0)
      assert.equal(await uploadedLink.getAttribute('href'), base + '/files?folder=' + folder + '&path=uploaded.txt')
    } finally { releaseSave.resolve(); await page.close() }
  })
}

test('Board card edit closes on receipt and retries only the Board GET', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(7000)
  try {
    await mockApi(page)
    let title = 'Outline the review'
    let writes = 0
    let taskReads = 0
    let readUnavailable = false
    const column = {key:'ready', status_key:'ready', label:'Ready', board_id:null, count:1, wip_limit:null}
    await page.route(`**/api/v1/projects/${project.id}/board`, route => {
      if (readUnavailable) return route.fulfill({status:503, json:{detail:'Temporary read failure'}})
      return route.fulfill({json:{
        project, columns_revision:'first', columns:[column], viewer_user_id:'user-collab', viewer_can_write:true,
        filters:{all:1, mine:0, agent_held:0, needs_me:0},
        cards:[{id:'fixture-task', title, updated_at:now, status:'ready', column_key:column.key, priority:'normal', risk_level:'low',
          responsible:{kind:null,id:null,display_name:null}, active_run_count:0, completion:{ok:true,missing:[]}}],
      }})
    })
    await page.route('**/api/v1/tasks/fixture-task', route => {
      if (route.request().method() === 'PATCH') {
        writes++
        title = route.request().postDataJSON().title
        readUnavailable = true
        return route.fulfill({json:{status:'succeeded',data:{task_id:'fixture-task',project_id:project.id,status:'ready'}}})
      }
      taskReads++
      return route.fulfill({json:{id:'fixture-task', title, description:'A synthetic review task'}})
    })
    await page.goto(`${baseUrl}${base}/agents`)
    await page.locator(`a[href="${base}/board"]`).first().click()
    await page.getByRole('button',{name:'Actions for Outline the review'}).click()
    await page.getByRole('menuitem',{name:'Edit task'}).click()
    await page.getByLabel('Title',{exact:true}).fill('Outline revised')
    await page.getByRole('button',{name:'Save',exact:true}).click()
    const retry = page.getByRole('button',{name:'Retry refresh'})
    await retry.waitFor()
    assert.equal(await page.getByRole('dialog').count(),0)
    await page.screenshot({path:`${shots}/board-saved-refresh.png`,animations:'disabled'})
    readUnavailable = false
    await retry.click()
    await page.getByRole('link',{name:'Outline revised'}).waitFor()
    assert.equal(writes,1)
    assert.equal(taskReads,1)
    assert.equal(await retry.count(),0)
  } finally { await page.close() }
})
