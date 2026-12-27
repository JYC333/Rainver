import { ROOM_OPERATION_SCHEMAS } from '@rainver/protocol'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The personal Assistant's Room handoff, clicked through in the built app: the
// person chooses a Room, a conversation and an Agent in the Assistant, opens the
// Room, and sends their own message there; then hands over again from the Room
// page already open. No request reaches a backend.
const now = '2026-12-06T09:00:00.000Z'
const team = { id: 'team-space', name: 'Team', type: 'team', role: 'member' }
const personal = { id: 'personal-space', name: 'Personal', type: 'personal', role: 'owner' }
const project = { id: 'thesis-project', space_id: team.id, name: 'Thesis', status: 'active', current_user_can_read: true, current_user_can_write: true }
const room = { id: 'thesis-room', space_id: team.id, project_id: project.id, project_folder_id: null, created_by_user_id: 'someone',
  title: 'Literature review', status: 'active', is_mainline: false, created_at: now, updated_at: now }
const personalRoom = { ...room, id: 'notes-room', space_id: personal.id, project_id: 'notes-project', title: 'Reading notes' }
const conversation = { id: 'chapter-session', space_id: team.id, room_id: room.id, project_id: project.id, project_folder_id: null,
  title: 'Chapter 2 sources', status: 'active', created_at: now, updated_at: now }
const member = (agentId, name, role) => ({ id: `member-${agentId}`, space_id: team.id, room_id: room.id, agent_id: agentId, agent_name: name,
  agent_kind: 'standard', role, status: 'active', trigger_policy: 'owner_only', created_at: now, updated_at: now })
const detail = {
  room, viewer_can_write: true, other_member_names: ['Ana'], agent_count: 2,
  user_members: [{ id: 'user-member', space_id: team.id, room_id: room.id, user_id: 'current-user', role: 'owner', status: 'active', created_at: now, updated_at: now }],
  agent_members: [member('manager-agent', 'Manager', 'manager'), member('reviewer-agent', 'Literature Reviewer', 'member')],
}
// A discussion is going on in the conversation: the handed-over message must still reach the chosen Agent.
const discussion = { id: 'disc-1', room_id: room.id, session_id: conversation.id, kind: 'explicit', shape: 'open', status: 'active',
  stop_reason: null, topic: 'Which sources to keep', opened_by_user_id: 'current-user', origin_message_id: 'topic', participant_agent_ids: ['manager-agent'],
  round_cap: 3, rounds_used: 1, round_base: 0, turns_used: 1, spend_cap_usd: null, spend_usd: 0, held_mentions: [], conclusion_message_id: null,
  quota_override_by_user_id: null, created_at: now, updated_at: now }
const topic = { id: 'topic', space_id: team.id, session_id: conversation.id, user_id: 'current-user', sender_agent_id: null, role: 'user',
  content: 'Which sources to keep', discussion_id: discussion.id, metadata_json: { wave: 0 }, created_at: now }
const pins = detail.agent_members.map(item => ({ agent_id: item.agent_id, runtime_profile_id: 'runtime-handoff', runtime_key: 'codex_cli', runtime_installation: 'codex' }))
const pageOf = items => ({ items, total: items.length, limit: 50, offset: 0 })
// The Room's 101st conversation: on its second list page, still readable on its own.
const olderThread = { ...conversation, id: 'older-thread', title: 'Earlier sources' }
// A conversation the person sets up from the Room's new draft, later in the journey.
const firstOwn = { ...conversation, id: 'own-session', title: 'Methods notes' }
const labels = {
  en: { assistant: 'Personal assistant', rooms: 'Rooms', room: 'Room', conversation: 'Conversation', agent: 'Agent', open: 'Open in Room',
    personalFailed: 'Rooms in Personal could not be loaded.', retry: 'Try again', roomOption: 'Literature review · Team', personalOption: 'Reading notes · Personal',
    recipient: 'New messages go to Literature Reviewer', message: 'Room message', send: 'Send', ordinary: 'Ordinary message', destination: 'Message destination',
    unavailable: 'This conversation isn’t available here.', back: 'Back to conversations', choose: 'Choose…', newConversation: 'New conversation',
    discussion: 'Current discussion', clear: 'Clear recipient', allRooms: 'All Rooms',
    olderFailed: 'Older conversations could not be loaded.', menu: 'Conversations and Room details',
    joinedTo: 'This message joins the current discussion and goes to Literature Reviewer.', settings: 'Conversation settings', environment: 'Runtime environment', configure: 'Configure conversation', setupAnew: 'Set up as a new conversation', setupExpired: /may already have become a conversation/, setupCreatedUnreadable: /already created a conversation/, setupReplayRefused: /asking again was refused/, moreConversations: 'More conversations', roomFailed: /Room details could not be loaded/, notLoaded: 'This conversation couldn’t be loaded this time.', unavailableTitle: 'Conversation unavailable' },
  'zh-CN': { assistant: '个人助理', rooms: '房间', room: '目标房间', conversation: '目标对话', agent: 'Agent', open: '在房间中打开',
    personalFailed: '无法加载 Personal 中的房间。', retry: '重试', roomOption: 'Literature review · Team', personalOption: 'Reading notes · Personal',
    recipient: '新消息将发给 Literature Reviewer', message: 'Room message', send: '发送', ordinary: '普通消息', destination: null,
    unavailable: '这个对话在这里不可用', back: '返回对话列表', choose: '请选择…', newConversation: '新对话',
    discussion: '当前讨论', clear: '清除收件人', allRooms: '全部 Room',
    olderFailed: '无法加载更早的对话。', menu: '对话与 Room 详情',
    joinedTo: '这条消息将加入当前讨论并发给 Literature Reviewer。', settings: '对话设置', environment: '运行环境', configure: '配置对话', setupAnew: '作为新对话配置', setupExpired: /可能已经变成一个对话/, setupCreatedUnreadable: /已经创建了一个对话/, setupReplayRefused: /再次请求被拒绝/, moreConversations: '更多对话', roomFailed: /无法加载 Room 详情/, notLoaded: '这次未能加载这个对话。', unavailableTitle: '对话不可用' },
}

let server, browser, origin
before(async () => {
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

for (const [width, locale, theme] of [[1280, 'en', 'dark'], [390, 'zh-CN', 'light']]) {
  test(`the Assistant hands over to a Room Agent and the person sends there (${width}px, ${locale}, ${theme})`, async () => {
    const L = labels[locale]
    const shot = name => process.env.HANDOFF_SHOTS
      ? page.screenshot({ path: `${process.env.HANDOFF_SHOTS}/handoff-${name}-${width}.png`, animations: 'disabled' }) : null
    const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: width === 390, serviceWorkers: 'block' })
    page.setDefaultTimeout(10_000)
    const writes = []
    const unmatched = new Set()
    let personalRefuses = true
    // Later: the Room has 101 conversations, and its second page fails for the moment until retried.
    let manyConversations = false
    let olderFails = false
    let olderThreadFails = false
    let olderThreadOwnReads = 0
    // Conversations set up from the Room's drafts, the newest unused one, and what was sent into each.
    const created = []
    let newestUnused = null
    const sentContent = new Map()
    let holdCreate = null
    // Each setup request's Idempotency-Key and body; a key asked again is answered with what it made.
    const createRequests = []
    const madeByKey = new Map()
    // Once set (to a status), the next read-back of a conversation just set up fails with it.
    let failOwnReadBack = 0
    // Once set, the next setup makes its conversation but its answer never reaches the page.
    let dropNextCreateAnswer = false
    // Once set, the next setup is refused (404) before the server looks at its key.
    let refuseNextCreate = false
    // Each read-back of a conversation just set up, by conversation.
    const ownReadBacks = []
    page.on('console', message => { if (message.type() === 'error' && process.env.HANDOFF_DEBUG) console.log('console', message.text()) })
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.thesis-project.open', 'false')
      }, [locale, theme])
      await page.route('**/*', async route => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.origin !== origin) return route.abort()
        if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
        const json = (data, status = 200) => route.fulfill({ json: data, status })
        const space = request.headers()['x-rainver-space-id']
        const requested = url.pathname.replace('/api/v1', '')
        if (requested === `/rooms/${room.id}/conversations/${olderThread.id}/messages`) {
          if (olderThreadFails) return json({ detail: 'Unavailable' }, 503)
          if (url.searchParams.get('limit') === '1') olderThreadOwnReads += 1
          const sent = url.searchParams.get('message_id') === 'sent-message'
          return json({ ...pageOf(sent ? [{ ...topic, id: 'sent-message', session_id: olderThread.id, discussion_id: null, metadata_json: {}, content: 'Start from the earlier sources' }] : []),
            conversation: olderThread, task_group_ids: [], queued: [] })
        }
        const own = created.find(item => requested.startsWith(`/rooms/${room.id}/conversations/${item.id}/`))
        if (own && requested.endsWith('/messages')) {
          if (url.searchParams.get('limit') === '1') ownReadBacks.push(own.id)
          if (failOwnReadBack && url.searchParams.get('limit') === '1') {
            const status = failOwnReadBack
            failOwnReadBack = 0
            return json({ detail: status === 404 ? 'Not found' : 'Unavailable' }, status)
          }
          const sent = url.searchParams.get('message_id') === 'sent-message'
          return json({ ...pageOf(sent ? [{ ...topic, id: 'sent-message', session_id: own.id, discussion_id: null, metadata_json: {}, content: sentContent.get(own.id) }] : []),
            conversation: own, task_group_ids: [], queued: [] })
        }
        if (own && requested.endsWith('/discussions')) return json({ items: [] })
        // The older and the person's own conversations' other reads are the first one's.
        const path = created.reduce((mapped, item) => mapped.replaceAll(`/${item.id}/`, `/${conversation.id}/`),
          requested.replaceAll(`/${olderThread.id}/`, `/${conversation.id}/`))
        // Every command the page sends; reading the conversation also marks what was seen, which is not a command.
        if (request.method() !== 'GET' && path.startsWith('/actions/')) writes.push({ path, body: request.postDataJSON() })
        if (path === '/me/agent-attention/views') return json({ status: 'succeeded', data: { read_count: 0, read_states: [] } })
        if (path === '/actions/room.conversation.create') {
          const body = ROOM_OPERATION_SCHEMAS['room.conversation.create'].input.parse(request.postDataJSON())
          const held = holdCreate
          if (held) await held.promise
          const key = request.headers()['idempotency-key']
          createRequests.push({ key, body })
          if (refuseNextCreate) {
            refuseNextCreate = false
            return json({ error: { code: 'not_found', message: 'Room not found' } }, 404)
          }
          // As the server's operation record answers a key asked again: with the conversation it made, creating nothing.
          if (madeByKey.has(key)) {
            const made = madeByKey.get(key)
            return json({ status: 'succeeded', data: ROOM_OPERATION_SCHEMAS['room.conversation.create'].output.parse({
              id: made.id, space_id: team.id, room_id: room.id, session_id: made.id }) })
          }
          // As the server answers: the Room's newest unused set-up conversation, unless a new one is asked for.
          let made = body.reuse_open_draft !== false && newestUnused
          if (!made) {
            made = created.length ? { ...firstOwn, id: `own-session-${created.length + 1}`, title: `Own notes ${created.length + 1}` } : firstOwn
            created.push(made)
          }
          newestUnused = made
          madeByKey.set(key, made)
          if (dropNextCreateAnswer) {
            dropNextCreateAnswer = false
            return route.abort('connectionreset')
          }
          return json({ status: 'succeeded', data: ROOM_OPERATION_SCHEMAS['room.conversation.create'].output.parse({
            id: made.id, space_id: team.id, room_id: room.id, session_id: made.id }) })
        }
        if (path === '/actions/room.message.send') {
          const body = request.postDataJSON()
          ROOM_OPERATION_SCHEMAS['room.message.send'].input.parse(body)
          sentContent.set(body.session_id, body.content)
          if (newestUnused?.id === body.session_id) newestUnused = null
          return json({ status: 'succeeded', data: ROOM_OPERATION_SCHEMAS['room.message.send'].output.parse({ status: 'sent', id: 'sent-message',
            message_id: 'sent-message', room_id: room.id, session_id: body.session_id, space_id: team.id, task_group_ids: ['group-1'], run_ids: ['run-handoff'] }) })
        }
        switch (path) {
          case '/me': return json({ id: 'current-user', display_name: 'Casey', default_space_id: team.id, account_handle: 'account-handle' })
          case '/me/summary': return json({ spaces: [], accessible_spaces_count: 2, recent_runs: [], recent_participation: [], pending_proposals_count: 0, assigned_tasks_count: 0 })
          case '/me/spaces': return json([team, personal])
          case '/me/tasks': return json({ items: [], total: 0 })
          case '/me/timeline': case '/me/pending': case '/agents': return json([])
          case '/me/keyboard-shortcuts/voice_record': return json({ binding: 'default' })
          case '/conversation-inputs/voice': return json({ available: false })
          case '/me/plugins/effective': return json({ spaces: [] })
          // What the composer's mention menu offers besides the Room's Agents: nothing here.
          case '/skills/available': return json([])
          case `/sessions/${conversation.id}/input-files`: return json({ items: [], truncated: false })
          case '/me/assistant': return json({ messages: [], has_older: false, busy: false, failed: false, model_sources: [] })
          case '/me/assistant/latest-reply': return json({ reply_id: null })
          case '/me/assistant/model': return json({ ready: true, options: [], selection: { mode: 'automatic' } })
          case '/rooms':
            if (space === personal.id && personalRefuses) return json({ detail: 'Unavailable' }, 503)
            return json(pageOf(space === team.id ? [room] : [personalRoom]))
          case '/projects': return json(pageOf(space === team.id ? [project] : [{ ...project, id: 'notes-project', space_id: personal.id, name: 'Notes' }]))
          case '/rooms/pending-approvals': case '/proposals': case '/me/lists/proposals': return json(pageOf([]))
          case `/projects/${project.id}`: return json(project)
          case `/projects/${project.id}/overview`: return json({ project, brief: null, attention: [] })
          case `/projects/${project.id}/readers`: return json({ readers: [] })
          // The Rooms index a phone passes through on the way back to the Assistant.
          case `/projects/${project.id}/conversations`: return json({ items: [], empty_rooms: [], total: 0, limit: 3, offset: 0, viewer_can_write: true })
          case `/projects/${project.id}/rooms`: return json({ ...pageOf([{ room, other_member_names: ['Ana'], person_count: 2, agent_count: 2, conversation_count: 1, last_activity_at: null }]), viewer_can_write: true })
          case `/rooms/${room.id}`: return json(detail)
          case `/rooms/${room.id}/conversations`: {
            if (!manyConversations) return json(pageOf([conversation, ...created]))
            const limit = Number(url.searchParams.get('limit')) || 100
            const offset = Number(url.searchParams.get('offset')) || 0
            // Only the Room page's older page (100 to a page) fails; the Assistant's pages of 50 are answered.
            if (offset && limit === 100 && olderFails) return json({ detail: 'Unavailable' }, 503)
            const all = [conversation, ...Array.from({ length: 99 }, (_, index) => ({ ...conversation, id: `thread-${index}`, title: `Thread ${index}` })), olderThread]
            return json({ items: all.slice(offset, offset + limit), total: all.length, limit, offset })
          }
          case `/rooms/${room.id}/conversations/${conversation.id}/messages`: {
            const sent = url.searchParams.get('message_id') === 'sent-message'
            return json({ ...pageOf(sent ? [{ ...topic, id: 'sent-message', discussion_id: null, metadata_json: {}, content: 'Check the 2025 surveys' }] : [topic]),
              conversation, task_group_ids: [], queued: [] })
          }
          case `/rooms/${room.id}/conversations/${conversation.id}/discussions`: return json({ items: [discussion] })
          case `/rooms/${room.id}/conversations/${conversation.id}/discussions/${discussion.id}`: return json({ discussion, waves: [], usage: { priced_usd: 0, subscription: [] }, quota_hold: null })
          case `/rooms/${room.id}/conversations/${conversation.id}/quota`: return json({ warn_pct: 80, reserve_pct: 90, logins: [], holds: [] })
          case `/sessions/${conversation.id}/execution-context`: return json({
            summary: { session_id: conversation.id, state: 'initialized', participant_agent_ids: pins.map(pin => pin.agent_id), host: null, runtime: pins[0], runtimes: pins,
              primary: null, attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: true, blocked_reason: null },
            available_hosts: [], available_runtime_profiles: [], available_primary_locations: [] })
          case '/runs/run-handoff': return json({ id: 'run-handoff', space_id: team.id, status: 'queued', session_id: conversation.id, agent_id: 'reviewer-agent', created_at: now, updated_at: now })
          case `/runtime-context/room-conversations/${conversation.id}/retrieval`: return json({ work_context_scope_id: null, enabled: false, preferred_domains: [], setup_version: null })
          default:
            if (path.endsWith('/conversation-backends')) return json({ options: [{ runtime_profile_id: 'runtime-handoff', runtime_key: 'codex_cli', name: 'Codex CLI', usable: true, model_name: null, session_config_options: [] }],
              binding: { runtime_profile_id: 'runtime-handoff', runtime_key: 'codex_cli' }, session_config: [] })
            if (path.endsWith('/members')) return json([])
            if (path.endsWith('/stream')) return route.fulfill({ status: 503, body: '' })
            unmatched.add(path)
            return json({ detail: 'Not in the handoff fixture' }, 404)
        }
      })

      // The entry: the Assistant's Rooms tab beside its other tabs.
      await page.goto(origin + '/')
      await page.getByRole('button', { name: L.assistant, exact: true }).click()
      const dialog = page.getByRole('dialog', { name: L.assistant })
      await dialog.getByRole('button', { name: L.rooms, exact: true }).click()
      // One Space failing leaves the other Space's Rooms choosable, with a retry for that Space alone.
      await dialog.getByRole('alert').filter({ hasText: L.personalFailed }).waitFor()
      const roomSelect = dialog.getByRole('button', { name: L.room, exact: true })
      await roomSelect.click()
      assert.deepEqual(await dialog.getByRole('option').allInnerTexts(), [L.choose, L.roomOption])
      await page.keyboard.press('Escape')
      await shot('space-failed')
      personalRefuses = false
      await dialog.getByRole('button', { name: L.retry, exact: true }).click()
      await dialog.getByRole('alert').filter({ hasText: L.personalFailed }).waitFor({ state: 'detached' })
      await roomSelect.click()
      assert.deepEqual(await dialog.getByRole('option').allInnerTexts(), [L.choose, L.roomOption, L.personalOption].sort((a, b) => a === L.choose ? -1 : b === L.choose ? 1 : a.localeCompare(b)))
      await dialog.getByRole('option', { name: L.roomOption }).click()

      // An Agent alone is not enough: the conversation is chosen explicitly.
      await dialog.getByRole('button', { name: L.agent, exact: true }).click()
      await dialog.getByRole('option', { name: 'Literature Reviewer' }).click()
      assert.equal(await dialog.getByRole('link', { name: L.open }).count(), 0)
      assert.ok(await dialog.getByRole('button', { name: L.open }).isDisabled())
      await dialog.getByRole('button', { name: L.conversation, exact: true }).click()
      await dialog.getByRole('option', { name: 'Chapter 2 sources' }).click()
      const open = dialog.getByRole('link', { name: L.open })
      assert.equal(await open.getAttribute('href'), `/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&conversation=${conversation.id}&recipient=reviewer-agent`)
      assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'the handoff fits the panel')
      await shot('entry')
      await open.click()

      // The Room, at the chosen conversation, with the chosen Agent as the recipient. Opening sends nothing.
      await page.getByText(L.recipient, { exact: true }).waitFor()
      await page.waitForURL(url => !url.search.includes('recipient='))
      assert.equal(new URL(page.url()).searchParams.get('conversation'), conversation.id)
      const ordinary = page.getByRole('button', { name: L.ordinary, exact: true })
      await ordinary.waitFor()
      assert.equal(await ordinary.getAttribute('aria-pressed'), 'true', 'the active discussion does not take the handed-over message')
      assert.deepEqual(writes, [])
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await ordinary.scrollIntoViewIfNeeded()
      await shot('room')

      // The person writes and sends it themselves; it goes directly to that Agent, not into the discussion.
      const field = page.locator('[data-conversation-input] [contenteditable="true"]')
      await field.click()
      await page.keyboard.insertText('Check the 2025 surveys')
      const send = page.getByRole('button', { name: L.send, exact: true })
      for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      const sentReadBack = page.waitForResponse(response => response.url().includes('message_id=sent-message'))
      await send.click()
      await sentReadBack
      assert.equal(writes.length, 1)
      assert.equal(writes[0].path, '/actions/room.message.send')
      assert.equal(writes[0].body.session_id, conversation.id)
      assert.equal(writes[0].body.routing_mode, 'direct')
      assert.deepEqual(writes[0].body.recipient_segments, [{ recipient_agent_ids: ['reviewer-agent'], content: 'Check the 2025 surveys' }])
      // The composer declares the text typed whole into it; the server records that with the message.
      assert.equal(writes[0].body.text_origin, 'typed')
      assert.equal(writes[0].body.discussion_id, undefined)
      await shot('sent')

      // A second handoff, started while this Room page is open. The person had cleared the recipient
      // and chosen the discussion; the new choice binds from the address the link opens — Room,
      // conversation and Agent together — and the discussion does not take the message.
      await page.getByRole('button', { name: L.clear, exact: true }).click()
      await page.getByText(L.recipient, { exact: true }).waitFor({ state: 'detached' })
      await page.getByRole('button', { name: L.discussion, exact: true }).click()
      assert.equal(await ordinary.getAttribute('aria-pressed'), 'false')
      // A phone's open conversation fills the screen; the Assistant is in the shell of the Room page around it.
      if (width === 390) {
        await page.getByRole('link', { name: L.allRooms, exact: true }).first().click()
        await page.waitForURL(url => !url.search.includes('conversation='))
      }
      await page.getByRole('button', { name: L.assistant, exact: true }).click()
      const again = page.getByRole('dialog', { name: L.assistant })
      await again.getByRole('button', { name: L.rooms, exact: true }).click()
      await again.getByRole('button', { name: L.room, exact: true }).click()
      await again.getByRole('option', { name: L.roomOption }).click()
      await again.getByRole('button', { name: L.conversation, exact: true }).click()
      await again.getByRole('option', { name: 'Chapter 2 sources' }).click()
      await again.getByRole('button', { name: L.agent, exact: true }).click()
      await again.getByRole('option', { name: 'Literature Reviewer' }).click()
      await shot('again-entry')
      await again.getByRole('link', { name: L.open }).click()
      // The closing Assistant hands focus back to its button; typing starts only after that.
      await again.waitFor({ state: 'hidden' })
      if (width !== 390) await page.getByRole('button', { name: L.assistant, exact: true }).and(page.locator(':focus')).waitFor()
      await page.getByText(L.recipient, { exact: true }).waitFor()
      await page.waitForURL(url => !url.search.includes('recipient='))
      const address = new URL(page.url()).searchParams
      assert.deepEqual([address.get('room'), address.get('conversation'), address.get('new')], [room.id, conversation.id, null])
      for (let attempt = 0; attempt < 30 && (await ordinary.getAttribute('aria-pressed')) !== 'true'; attempt += 1) await page.waitForTimeout(100)
      assert.equal(await ordinary.getAttribute('aria-pressed'), 'true', 'the discussion the person chose before does not take the new handoff')
      assert.equal(writes.length, 1, 'handing over again sends nothing')
      await ordinary.scrollIntoViewIfNeeded()
      await shot('again-room')
      await field.click()
      await page.keyboard.insertText('Compare with the 2024 list')
      assert.equal((await field.innerText()).trim(), 'Compare with the 2024 list')
      // Undone and redone in the real editor: the text is the same, but an undo or redo can bring back anything the
      // editor ever held, so the send describes it as not typed (a description only: it admits or refuses nothing).
      await page.keyboard.press('ControlOrMeta+z')
      assert.equal((await field.innerText()).trim(), '')
      await page.keyboard.press('ControlOrMeta+Shift+z')
      assert.equal((await field.innerText()).trim(), 'Compare with the 2024 list')
      for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      const readBack = page.waitForResponse(response => response.url().includes('message_id=sent-message'))
      await send.click()
      await readBack
      assert.equal(writes.length, 2)
      assert.equal(writes[1].body.session_id, conversation.id)
      assert.equal(writes[1].body.routing_mode, 'direct')
      assert.deepEqual(writes[1].body.recipient_segments, [{ recipient_agent_ids: ['reviewer-agent'], content: 'Compare with the 2024 list' }])
      assert.equal(writes[1].body.text_origin, 'appended')
      assert.equal(writes[1].body.discussion_id, undefined)

      // Joining the discussion with a message that opens by naming the chosen Agent: the line says
      // both, and the send carries both — the Agent named as its recipient, in the discussion.
      await page.getByRole('button', { name: L.discussion, exact: true }).click()
      await field.click()
      // The Agent is chosen from the composer's mention menu, as a person names one.
      await page.keyboard.type('@Lit')
      await page.getByRole('listbox', { name: 'Agents and Files' }).getByRole('option', { name: '@Literature Reviewer' }).click()
      await page.keyboard.insertText('list the gaps')
      const joinedTo = page.getByText(L.joinedTo, { exact: true })
      await joinedTo.waitFor()
      await joinedTo.scrollIntoViewIfNeeded()
      await shot('joined-named')
      for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      const joinedReadBack = page.waitForResponse(response => response.url().includes('message_id=sent-message'))
      await send.click()
      await joinedReadBack
      assert.equal(writes.length, 3)
      assert.equal(writes[2].body.discussion_id, discussion.id)
      assert.equal(writes[2].body.routing_mode, 'direct')
      assert.deepEqual(writes[2].body.recipient_segments, [{ recipient_agent_ids: ['reviewer-agent'], content: '@Literature Reviewer list the gaps' }])

      // A handoff to a conversation that is gone opens no draft in its place: the person goes back and chooses again.
      await page.goto(`${origin}/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&conversation=gone-session&recipient=reviewer-agent`)
      const gone = page.getByRole('alert').filter({ hasText: L.unavailable })
      await gone.waitFor()
      assert.equal(await page.locator('[data-conversation-input]').count(), 0)
      assert.equal(await page.getByText(L.recipient, { exact: true }).count(), 0)
      // Not presented as a new conversation either, on the narrow layout's header.
      assert.equal(await page.getByText(L.newConversation, { exact: true }).count(), 0)
      await shot('unavailable')
      await page.getByRole('link', { name: L.back }).click()
      await page.waitForURL(url => url.search === `?room=${room.id}`)
      await page.getByText('Chapter 2 sources').first().waitFor()
      assert.equal(writes.length, 3, 'nothing more was sent')
      await shot('back')
      // Only the shell's and the Room's ambient reads, which the page shows without, were left unanswered,
      // and the first page of the conversation that is gone: it is asked for beside the Room, and never shown.
      assert.deepEqual([...unmatched].filter(path => !/\/(gone-session\/messages|agent-attention|reading|retrieval-settings|workspace-changes)|project_binding/.test(path)), [])

      // The Room's older conversations failing for the moment leave the open conversation and its
      // composer in place, said beside the list with a retry of the list alone.
      manyConversations = true
      olderFails = true
      await page.goto(`${origin}/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&conversation=${conversation.id}`)
      await page.locator('[data-conversation-input]').waitFor()
      if (width === 390) await page.getByRole('button', { name: L.menu, exact: true }).click()
      const older = page.getByRole('alert').filter({ hasText: L.olderFailed })
      await older.waitFor()
      assert.equal(await page.locator('[data-conversation-input]').count(), 1)
      // The accepted message is not offered again as an unsent draft.
      assert.equal(await page.getByText('Compare with the 2024 list').count(), 0)
      assert.equal(await older.count(), 1)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await shot('older-failed')
      olderFails = false
      await older.getByRole('button', { name: L.retry, exact: true }).click()
      await older.waitFor({ state: 'detached' })
      // At the end of the list, which may need scrolling to.
      const earlier = page.getByRole('button', { name: 'Earlier sources' })
      await earlier.waitFor({ state: 'attached' })
      await earlier.scrollIntoViewIfNeeded()
      assert.equal(new URL(page.url()).searchParams.get('conversation'), conversation.id)
      await shot('older-retried')
      assert.equal(writes.length, 3, 'nothing more was sent')

      // A handoff, from this open Room page, to a conversation the incomplete list has not loaded: it is
      // read on its own before anything is said about it. Failing for the moment, it is "not loaded
      // this time" with a retry and no composer, never "unavailable"; retried, it opens with its recipient.
      olderFails = true
      olderThreadFails = true
      await page.goto(`${origin}/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&conversation=${conversation.id}`)
      await page.locator('[data-conversation-input]').waitFor()
      await page.evaluate(href => { history.pushState(null, '', href); dispatchEvent(new PopStateEvent('popstate')) },
        `/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&conversation=${olderThread.id}&recipient=reviewer-agent`)
      const notLoaded = page.getByRole('alert').filter({ hasText: L.notLoaded })
      await notLoaded.waitFor()
      assert.equal(await page.getByText(L.unavailable).count(), 0)
      assert.equal(await page.getByText(L.unavailableTitle, { exact: true }).count(), 0)
      assert.equal(await page.locator('[data-conversation-input]').count(), 0)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await shot('target-not-loaded')
      olderThreadFails = false
      await notLoaded.getByRole('button', { name: L.retry, exact: true }).click()
      await page.getByText(L.recipient, { exact: true }).waitFor()
      assert.equal(await page.locator('[data-conversation-input]').count(), 1)
      assert.equal(new URL(page.url()).searchParams.get('conversation'), olderThread.id)
      await shot('target-opened')
      assert.equal(writes.length, 3, 'nothing more was sent')

      // The first entry from the Assistant straight to that older conversation, with no Room page open
      // yet: once the Room and its first page are authorized, the conversation's own read opens it with
      // its recipient while the Room's older page fails for the moment, and the person sends there.
      await page.goto(origin + '/')
      olderThreadOwnReads = 0
      await page.getByRole('button', { name: L.assistant, exact: true }).click()
      const first = page.getByRole('dialog', { name: L.assistant })
      await first.getByRole('button', { name: L.rooms, exact: true }).click()
      await first.getByRole('button', { name: L.room, exact: true }).click()
      await first.getByRole('option', { name: L.roomOption }).click()
      // The Assistant lists the Room's conversations 50 at a time; the 101st is on its third page.
      await first.getByRole('button', { name: L.conversation, exact: true }).waitFor()
      const more = first.getByRole('button', { name: L.moreConversations, exact: true })
      for (let pages = 1; pages < 3; pages += 1) {
        await more.click()
        // Read at once: the last page takes the button away, possibly between two questions about it.
        for (let attempt = 0; attempt < 50 && (await more.evaluateAll(buttons => buttons.some(button => button.disabled))); attempt += 1) await page.waitForTimeout(100)
      }
      await more.waitFor({ state: 'detached' })
      await first.getByRole('button', { name: L.conversation, exact: true }).click()
      await first.getByRole('option', { name: 'Earlier sources' }).click()
      await first.getByRole('button', { name: L.agent, exact: true }).click()
      await first.getByRole('option', { name: 'Literature Reviewer' }).click()
      const firstOpen = first.getByRole('link', { name: L.open })
      assert.equal(await firstOpen.getAttribute('href'), `/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&conversation=${olderThread.id}&recipient=reviewer-agent`)
      await shot('first-entry-choice')
      await firstOpen.click()
      await page.getByText(L.recipient, { exact: true }).waitFor()
      await page.waitForURL(url => !url.search.includes('recipient='))
      assert.equal(new URL(page.url()).searchParams.get('conversation'), olderThread.id)
      assert.equal(olderThreadOwnReads, 1, 'the target was read on its own')
      assert.equal(await page.getByText(L.roomFailed).count(), 0)
      assert.equal(await page.getByText(L.notLoaded).count(), 0)
      if (width === 390) await page.getByRole('button', { name: L.menu, exact: true }).click()
      await page.getByRole('alert').filter({ hasText: L.olderFailed }).waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await shot('first-entry-older-failed')
      if (width === 390) await page.keyboard.press('Escape')
      await page.getByText(L.recipient, { exact: true }).scrollIntoViewIfNeeded()
      await shot('first-entry-room')
      assert.equal(writes.length, 3, 'opening sends nothing')
      await page.locator('[data-conversation-input] [contenteditable="true"]').click()
      await page.keyboard.insertText('Start from the earlier sources')
      for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      const firstReadBack = page.waitForResponse(response => response.url().includes('message_id=sent-message'))
      await send.click()
      await firstReadBack
      assert.equal(writes.length, 4)
      assert.equal(writes[3].path, '/actions/room.message.send')
      assert.equal(writes[3].body.session_id, olderThread.id)
      assert.equal(writes[3].body.routing_mode, 'direct')
      assert.deepEqual(writes[3].body.recipient_segments, [{ recipient_agent_ids: ['reviewer-agent'], content: 'Start from the earlier sources' }])
      // A later draft typed alone is described as typed again.
      assert.equal(writes[3].body.text_origin, 'typed')
      assert.equal(writes[3].body.discussion_id, undefined)
      await shot('first-entry-sent')

      // The person sets up a conversation of their own from the Room's new draft; then hands over a new
      // conversation of the same Room in the Assistant, and goes back in the browser. The conversation
      // they go back to is not what that draft became: it takes no recipient, and their own message
      // there goes the Room's ordinary way.
      manyConversations = false
      olderFails = false
      await page.goto(`${origin}/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&new=1`)
      await page.getByRole('button', { name: new RegExp(`^${L.settings} · `) }).click()
      await page.getByRole('tab', { name: L.environment, exact: true }).click()
      const configure = page.getByRole('button', { name: L.configure, exact: true })
      for (let attempt = 0; attempt < 70 && !(await configure.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      await configure.click()
      await page.waitForURL(url => url.searchParams.get('conversation') === firstOwn.id)
      await page.keyboard.press('Escape')
      assert.equal(await page.getByRole('button', { name: L.clear, exact: true }).count(), 0)
      assert.deepEqual(writes.slice(4).map(write => write.path), ['/actions/room.conversation.create'])
      if (width === 390) {
        await page.getByRole('link', { name: L.allRooms, exact: true }).first().click()
        await page.waitForURL(url => !url.search.includes('conversation='))
      }
      await page.getByRole('button', { name: L.assistant, exact: true }).click()
      const fresh = page.getByRole('dialog', { name: L.assistant })
      await fresh.getByRole('button', { name: L.rooms, exact: true }).click()
      await fresh.getByRole('button', { name: L.room, exact: true }).click()
      await fresh.getByRole('option', { name: L.roomOption }).click()
      await fresh.getByRole('button', { name: L.conversation, exact: true }).click()
      await fresh.getByRole('option', { name: L.newConversation, exact: true }).click()
      await fresh.getByRole('button', { name: L.agent, exact: true }).click()
      await fresh.getByRole('option', { name: 'Literature Reviewer' }).click()
      const freshOpen = fresh.getByRole('link', { name: L.open })
      assert.equal(await freshOpen.getAttribute('href'), `/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&new=1&recipient=reviewer-agent`)
      await freshOpen.click()
      const clearRecipient = page.getByRole('button', { name: L.clear, exact: true })
      await clearRecipient.waitFor()
      await page.waitForURL(url => url.searchParams.get('new') === '1' && !url.search.includes('recipient='))
      await shot('new-draft-handoff')
      // Back, through the Room list on a phone, to the conversation set up before.
      for (let step = 0; step < 3 && new URL(page.url()).searchParams.get('conversation') !== firstOwn.id; step += 1) {
        await page.goBack()
        await page.waitForURL(url => !url.search.includes('new=1'))
        assert.equal(await clearRecipient.count(), 0, 'going back carries no recipient')
      }
      assert.equal(new URL(page.url()).searchParams.get('conversation'), firstOwn.id)
      const ownField = page.locator('[data-conversation-input] [contenteditable="true"]')
      await ownField.waitFor()
      await page.waitForTimeout(300)
      assert.equal(await clearRecipient.count(), 0)
      assert.equal(await page.getByText(L.recipient, { exact: true }).count(), 0)
      await shot('back-to-own')
      await ownField.click()
      // Pasted into the real editor (a short paste stays inline): described as not typed.
      await ownField.evaluate(element => {
        const data = new DataTransfer()
        data.setData('text/plain', 'Back to the methods')
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      })
      assert.equal((await ownField.innerText()).trim(), 'Back to the methods')
      for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      const ownReadBack = page.waitForResponse(response => response.url().includes('message_id=sent-message'))
      await send.click()
      await ownReadBack
      assert.equal(writes.length, 6)
      assert.equal(writes[5].path, '/actions/room.message.send')
      assert.equal(writes[5].body.session_id, firstOwn.id)
      assert.equal(writes[5].body.content, 'Back to the methods')
      assert.equal(writes[5].body.text_origin, 'appended')
      // Addressed to nobody and with no recipient chosen, it goes to the Room's manager, not to the earlier choice.
      assert.equal(writes[5].body.recipient_segments, null)
      assert.deepEqual(writes[5].body.backends.map(backend => backend.agent_id), ['manager-agent'])
      await shot('back-to-own-sent')

      // Each new-conversation draft is its own entry of the history, even at the same address.
      // `field` is the conversation's message field, as above.
      const fieldText = async () => (await field.innerText()).trim()
      const at = () => new URL(page.url()).searchParams
      const sentAfter = async (from, text) => {
        await field.click()
        await page.keyboard.insertText(text)
        for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
        const readBack = page.waitForResponse(response => response.url().includes('message_id=sent-message'))
        await send.click()
        await readBack
        const sends = writes.slice(from).filter(write => write.path === '/actions/room.message.send')
        assert.equal(sends.length, 1)
        return sends[0].body
      }
      const setUp = async () => {
        await page.getByRole('button', { name: new RegExp(`^${L.settings} · `) }).click()
        await page.getByRole('tab', { name: L.environment, exact: true }).click()
        const setup = page.getByRole('button', { name: L.configure, exact: true })
        for (let attempt = 0; attempt < 70 && !(await setup.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
        await setup.click()
      }
      // The Assistant hands over a new conversation of this Room, with the Reviewer.
      const handOverNew = async () => {
        if (width === 390) {
          await page.getByRole('link', { name: L.allRooms, exact: true }).first().click()
          await page.waitForURL(url => !url.searchParams.has('conversation') && !url.searchParams.has('new'))
        }
        await page.getByRole('button', { name: L.assistant, exact: true }).click()
        const assistant = page.getByRole('dialog', { name: L.assistant })
        await assistant.getByRole('button', { name: L.rooms, exact: true }).click()
        await assistant.getByRole('button', { name: L.room, exact: true }).click()
        await assistant.getByRole('option', { name: L.roomOption }).click()
        await assistant.getByRole('button', { name: L.conversation, exact: true }).click()
        await assistant.getByRole('option', { name: L.newConversation, exact: true }).click()
        await assistant.getByRole('button', { name: L.agent, exact: true }).click()
        await assistant.getByRole('option', { name: 'Literature Reviewer' }).click()
        await assistant.getByRole('link', { name: L.open }).click()
        await clearRecipient.waitFor()
        await page.waitForURL(url => url.searchParams.get('new') === '1' && !url.search.includes('recipient='))
        await field.waitFor()
      }
      // Back at least once (through the Room list on a phone) until `arrived`.
      const backUntil = async arrived => {
        for (let step = 0; step < 3 && (step === 0 || !arrived(at())); step += 1) {
          // Two drafts share an address: the history entry, not the URL, tells them apart.
          const entry = await page.evaluate(() => history.state?.key)
          await page.goBack()
          await page.waitForFunction(key => history.state?.key !== key, entry)
        }
        assert.ok(arrived(at()), page.url())
        await field.waitFor()
        await page.waitForTimeout(300)
      }

      // A draft of the person's own, with what they wrote; then a handed-over draft of the same Room,
      // whose setup answers only after they went back to the first.
      await page.goto(`${origin}/spaces/${team.id}/projects/${project.id}/rooms?room=${room.id}&new=1`)
      await field.click()
      await page.keyboard.insertText('My own draft')
      await page.waitForTimeout(300)
      await handOverNew()
      await field.click()
      await page.keyboard.insertText('For the reviewer')
      let releaseCreate
      holdCreate = { promise: new Promise(resolve => { releaseCreate = resolve }) }
      const heldCreates = writes.length
      await setUp()
      for (let attempt = 0; attempt < 50 && writes.length === heldCreates; attempt += 1) await page.waitForTimeout(100)
      assert.equal(writes[heldCreates].path, '/actions/room.conversation.create')
      await backUntil(search => search.get('new') === '1')
      holdCreate = null
      releaseCreate()
      await page.waitForTimeout(800)
      assert.equal(at().get('new'), '1', 'a late setup of the draft left does not rewrite this address')
      assert.equal(at().get('conversation'), null)
      assert.equal(await clearRecipient.count(), 0, 'the later handoff’s recipient stays with its draft')
      assert.equal(await fieldText(), 'My own draft')
      await shot('earlier-draft')

      // Its own setup is a new conversation, not the unused one the draft left behind, and takes what was written.
      const ownSetup = writes.length
      await setUp()
      await page.waitForURL(url => url.searchParams.has('conversation'))
      await page.keyboard.press('Escape')
      assert.equal(at().get('conversation'), 'own-session-3')
      assert.deepEqual(writes.slice(heldCreates).filter(write => write.path === '/actions/room.conversation.create').map(write => write.body),
        [{ room_id: room.id, reuse_open_draft: false }, { room_id: room.id, reuse_open_draft: false }])
      for (let attempt = 0; attempt < 30 && (await fieldText()) !== 'My own draft'; attempt += 1) await page.waitForTimeout(100)
      const ownReadBackAgain = page.waitForResponse(response => response.url().includes('message_id=sent-message'))
      for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      await send.click()
      await ownReadBackAgain
      const ownSend = writes.slice(ownSetup).find(write => write.path === '/actions/room.message.send').body
      assert.equal(ownSend.session_id, 'own-session-3')
      assert.equal(ownSend.content, 'My own draft')
      assert.equal(ownSend.recipient_segments, null)
      await shot('earlier-draft-sent')

      // Text written in a handed-over draft stays there when the person goes back to an existing conversation.
      await handOverNew()
      await field.click()
      await page.keyboard.insertText('Unsent for the reviewer')
      await backUntil(search => search.get('conversation') === 'own-session-3')
      assert.equal(await fieldText(), '')
      assert.equal(await clearRecipient.count(), 0)
      await shot('back-without-draft')
      const back = await sentAfter(writes.length, 'Only this')
      assert.equal(back.session_id, 'own-session-3')
      assert.equal(back.content, 'Only this')
      assert.equal(back.recipient_segments, null)
      // Forward again, the handed-over draft still holds its own text.
      for (let step = 0; step < 3 && (step === 0 || at().get('new') !== '1'); step += 1) {
        const entry = await page.evaluate(() => history.state?.key)
        await page.goForward()
        await page.waitForFunction(key => history.state?.key !== key, entry)
      }
      await field.waitFor()
      for (let attempt = 0; attempt < 30 && (await fieldText()) !== 'Unsent for the reviewer'; attempt += 1) await page.waitForTimeout(100)
      assert.equal(await fieldText(), 'Unsent for the reviewer')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await shot('forward-to-draft')

      // A new handed-over draft's setup made its conversation, but the person's read of it was refused (404).
      // Asked again once access is back, the setup only reads that conversation: nothing is asked to be made.
      await handOverNew()
      await field.click()
      await page.keyboard.insertText('Retried for the reviewer')
      assert.equal(await clearRecipient.count(), 1)
      const retrySetups = createRequests.length
      const madeBefore = created.length
      failOwnReadBack = 404
      await setUp()
      for (let attempt = 0; attempt < 50 && createRequests.length === retrySetups; attempt += 1) await page.waitForTimeout(100)
      const retry = page.getByRole('button', { name: L.configure, exact: true })
      for (let attempt = 0; attempt < 70 && !(await retry.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      assert.equal(at().get('new'), '1', 'a setup whose conversation could not be read opens nothing')
      await page.getByRole('alert').filter({ hasText: L.setupCreatedUnreadable }).waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await shot('setup-read-failed')
      const readsBefore = ownReadBacks.length
      await retry.click()
      await page.waitForURL(url => url.searchParams.has('conversation'))
      await page.keyboard.press('Escape')
      const retried = createRequests.slice(retrySetups)
      assert.equal(retried.length, 1, 'a confirmed setup is read again, never asked again')
      assert.ok(retried[0].key)
      assert.deepEqual(retried.map(item => item.body), [{ room_id: room.id, reuse_open_draft: false }])
      assert.equal(created.length, madeBefore + 1)
      const madeOnce = created.at(-1).id
      assert.deepEqual(ownReadBacks.slice(readsBefore - 1, readsBefore + 1), [madeOnce, madeOnce])
      assert.equal(at().get('conversation'), madeOnce)
      // Every other draft's setup asked under a key of its own.
      assert.equal(new Set(createRequests.slice(0, retrySetups).map(item => item.key)).has(retried[0].key), false)
      for (let attempt = 0; attempt < 30 && (await fieldText()) !== 'Retried for the reviewer'; attempt += 1) await page.waitForTimeout(100)
      for (let attempt = 0; attempt < 30 && (await clearRecipient.count()) !== 1; attempt += 1) await page.waitForTimeout(100)
      assert.equal(await clearRecipient.count(), 1, 'the recipient goes with the draft into the conversation it became')
      const retriedReadBack = page.waitForResponse(response => response.url().includes('message_id=sent-message'))
      for (let attempt = 0; attempt < 70 && !(await send.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      const beforeSend = writes.length
      await send.click()
      await retriedReadBack
      const retriedSend = writes.slice(beforeSend).find(write => write.path === '/actions/room.message.send').body
      assert.equal(retriedSend.session_id, madeOnce)
      assert.equal(retriedSend.content, 'Retried for the reviewer')
      assert.deepEqual(retriedSend.recipient_segments, [{ recipient_agent_ids: ['reviewer-agent'], content: 'Retried for the reviewer' }])
      await shot('setup-retried-sent')

      // A draft whose setup was asked a week ago, and whose answer never arrived, may already have become a
      // conversation the server no longer replays: asking again asks nothing, says to check the Room's
      // conversations, and only an explicit new setup asks again, under a new key.
      await handOverNew()
      await field.click()
      await page.keyboard.insertText('Long after')
      const lateSetups = createRequests.length
      const lateMade = created.length
      dropNextCreateAnswer = true
      await setUp()
      for (let attempt = 0; attempt < 50 && createRequests.length === lateSetups; attempt += 1) await page.waitForTimeout(100)
      const lateRetry = page.getByRole('button', { name: L.configure, exact: true })
      for (let attempt = 0; attempt < 70 && !(await lateRetry.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      // Asking again under that key is refused meanwhile: that says nothing of what the first request made, so the key stays.
      refuseNextCreate = true
      await lateRetry.click()
      const replayRefused = page.getByRole('alert').filter({ hasText: L.setupReplayRefused })
      await replayRefused.waitFor()
      assert.equal(createRequests.length, lateSetups + 2)
      assert.equal(createRequests.at(-1).key, createRequests.at(-2).key)
      assert.equal(created.length, lateMade + 1)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await shot('setup-replay-refused')
      for (let attempt = 0; attempt < 70 && !(await lateRetry.isEnabled().catch(() => false)); attempt += 1) await page.waitForTimeout(100)
      await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 7 * 24 * 60 * 60 * 1000 })
      await lateRetry.click()
      const expired = page.getByRole('alert').filter({ hasText: L.setupExpired })
      await expired.waitFor()
      await page.waitForTimeout(300)
      assert.equal(createRequests.length, lateSetups + 2, 'an expired setup is not asked again on its own')
      assert.equal(at().get('new'), '1')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await shot('setup-expired')
      await page.getByRole('button', { name: L.setupAnew, exact: true }).click()
      await page.waitForURL(url => url.searchParams.has('conversation'))
      await page.keyboard.press('Escape')
      const late = createRequests.slice(lateSetups)
      assert.equal(late.length, 3)
      assert.ok(late[2].key)
      assert.equal(late[1].key, late[0].key)
      assert.notEqual(late[2].key, late[0].key)
      assert.equal(created.length, lateMade + 2)
      assert.equal(at().get('conversation'), created.at(-1).id)
      await shot('setup-anew-opened')
    } catch (error) {
      if (process.env.HANDOFF_SHOTS) await page.screenshot({ path: `${process.env.HANDOFF_SHOTS}/handoff-failure-${width}.png` })
      console.log('unmatched', [...unmatched], 'writes', JSON.stringify(writes))
      throw error
    } finally {
      await page.close()
    }
  })
}
