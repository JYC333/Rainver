import { assertComposerActionsReachable, assertDraftGrowth, shrinkVisualViewport } from './draft-growth.fixture.mjs'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { chromium, firefox } from 'playwright-core'
import { preview } from 'vite'

const space = { id: 'team-space', name: 'Team', type: 'household', role: 'member' }
const profile = { mode: 'cli', id: 'server-profile', name: 'Server', models: [{ id: 'test-model', name: 'Test model' }], free_model_ids: [] }
const assistant = '/api/v1/me/assistant'
/** A legitimate external reference longer than a card line (`relation_source_links.external_ref` is a text field). */
const LONG_REFERENCE = `https://example.org/archive/${'analytical-engine-notes-'.repeat(14)}end-of-reference?page=7`
// A Project's exclusion list as its writer saved it: 24 terms, longer together than a card line, the last one distinct.
const EXCLUDE_TERMS = ['opinion piece', 'press release', 'sponsored content', 'advertorial', 'book review', 'obituary', 'letter to the editor',
  'conference abstract only', 'retracted article', 'preprint without data', 'student thesis', 'marketing brochure', 'travel blog',
  'model railway hobby', 'ticket pricing', 'timetable change', 'station renaming', 'football stadium', 'heritage lottery grant',
  'listicle', 'podcast transcript', 'social media post', 'job advertisement', 'auction catalogue']
const modelSources = [
  { space_id: 'personal-space', space_name: 'Personal', kind: 'personal', notifies_members: false },
  { space_id: 'family-space', space_name: 'Family', kind: 'household', notifies_members: false },
  { space_id: 'team-space', space_name: 'Studio', kind: 'team', notifies_members: true },
]
let server, browser, origin
before(async () => {
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = process.env.LAYOUT_BROWSER === 'firefox'
    ? await firefox.launch()
    : await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

for (const width of [1280, 390]) {
  test(`personal assistant in the signed-in shell at ${width}px`, async () => {
    const height = 740
    // Two reading position cards of the Personal Space: one with a position, one of a Source snapshot with none, never
    // given to the model (its id carries a bidirectional control character the card drops).
    const readerPositions = [
      { kind: 'entry', read: 'reader.documents.position', space_id: 'personal-space', params: { documentType: 'source_item', documentId: 'example-item' },
        result: { accepted: true, position: { content_hash: 'synthetic-hash', structure_hash: 'synthetic-structure', revision: 3,
          current: { progress: 0.42, anchor: { block_index: 3, pm_pos: 120, text_offset: 7, quote: 'Synthetic quoted place', before_context: 'Synthetic before' } },
          furthest: { progress: 0.6, anchor: { block_index: 5, pm_pos: 300, text_offset: 0, quote: 'Synthetic furthest place', before_context: '' } },
          current_client_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:01.000Z' } },
        model_delivery: { delivered: true, count: 1, withheld: 0 } },
      { kind: 'entry', read: 'reader.documents.position', space_id: 'personal-space', params: { documentType: 'source_snapshot', documentId: 'other-\u202esnapshot' },
        result: { accepted: true, position: null }, model_delivery: { delivered: false, reason: 'snapshot_position' } },
    ]
    const browserPage = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390, serviceWorkers: 'block' })
    browserPage.setDefaultTimeout(8_000)
    await browserPage.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } })
      window.MediaRecorder = class {
        static isTypeSupported() { return true }
        mimeType = 'audio/webm;codecs=opus'
        state = 'inactive'
        start() { this.state = 'recording' }
        stop() {
          this.state = 'inactive'
          this.ondataavailable({ data: new Blob(['sample'], { type: this.mimeType }) })
          this.onstop()
        }
      }
    })
    const handoffRoom = { id: 'thesis-room', space_id: space.id, project_id: 'thesis-project', project_folder_id: null, created_by_user_id: 'someone',
      title: 'Project conversation', status: 'active', is_mainline: true, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }
    const handoffAgent = (id, name, role) => ({ id: `member-${id}`, space_id: space.id, room_id: handoffRoom.id, agent_id: id, agent_name: name,
      agent_kind: 'standard', role, status: 'active', trigger_policy: 'owner_only', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' })
    let voiceTranscript = 'Voice transcript'
    let selection = { mode: 'automatic' }
    const messages = [
      { id: 'old', role: 'assistant', content: 'Earlier conversation' },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `history-${i}`, role: 'assistant', content: `History message ${i}` })),
      { id: 'latest', role: 'assistant', content: 'Latest conversation reply' },
    ]
    const attempts = []
    let busy = false
    // The latest turn failed: `failureCode` is the stable public code the GET may publish.
    let failed = false
    let failureCode = null
    let runStatus = 'queued'
    let delayPoll = false
    // A send whose response is lost (`lose`): `unknown` queued nothing yet; `failed` queued a turn that then failed.
    // `requestOutcomes` is what the GET answers for a request id the browser asks about (`request`).
    let lose = null
    const requestOutcomes = new Map()
    let markPollStarted, releasePoll
    const stalePollStarted = new Promise(resolve => { markPollStarted = resolve })
    const stalePollRelease = new Promise(resolve => { releasePoll = resolve })
    try {
      await browserPage.route('**/*', async route => {
        const url = new URL(route.request().url())
        if (url.origin !== origin) return route.abort()
        const json = (data, status = 200) => route.fulfill({ json: data, status })
        if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
        if (url.pathname.startsWith(assistant)) {
          assert.equal(route.request().headers()['x-rainver-space-id'], undefined)
          assert.equal(route.request().headers()['x-rainver-account'], 'account-handle')
        }
        switch (url.pathname) {
          case '/api/v1/me': return json({ id: 'current-user', display_name: 'Casey', default_space_id: space.id, account_handle: 'account-handle' })
          case '/api/v1/me/summary': return json({
            spaces: [], accessible_spaces_count: 1, recent_runs: [], recent_participation: [],
            pending_proposals_count: 0, assigned_tasks_count: 0,
          })
          case '/api/v1/me/reading': return json({ items: [], total: 0, limit: 3, offset: 0, has_more: false, spaces: [] })
          case '/api/v1/me/tasks': return json({ items: [], total: 0 })
          case '/api/v1/me/spaces': return json([space, { id: 'personal-space', name: 'Personal', type: 'personal', role: 'owner' }])
          case '/api/v1/conversation-inputs/media':
            assert.equal(route.request().headers()['x-rainver-space-id'], 'personal-space')
            return json({ media_id: 'test-image', filename: 'example.png', media_type: 'image/png',
              byte_size: 6, sha256: 'a'.repeat(64), expires_at: '2099-01-01T00:00:00.000Z' }, 201)
          case '/api/v1/me/keyboard-shortcuts/voice_record': return json({ binding: 'default' })
          case '/api/v1/conversation-inputs/voice':
            assert.equal(route.request().headers()['x-rainver-space-id'], 'personal-space')
            return json(route.request().method() === 'GET' ? { available: true } : { text: voiceTranscript })
          case '/api/v1/me/plugins/effective': return json({ spaces: [] })
          case assistant: {
            if (delayPoll && attempts.length === 1) {
              markPollStarted()
              await stalePollRelease
              return json({ messages, busy: false, failed: false, has_older: false })
            }
            const asked = url.searchParams.get('request_id')
            return json({ messages, busy, failed, has_older: false, model_sources: modelSources,
              participants: { members: ['Assistant', 'Ada'], chair: 'Assistant', revision: 'joined' },
              ...(asked && requestOutcomes.has(asked) && { request: { request_id: asked, failed: requestOutcomes.get(asked) } }),
              ...(busy && { latest_run: { id: 'same-turn', space_id: 'personal-space', stoppable: true, status: runStatus } }),
              ...(!busy && failed && { latest_run: { id: 'failed-turn', space_id: 'personal-space', stoppable: false, awaiting_review: false,
                status: 'failed', ...(failureCode && { failure_code: failureCode }) } }),
            })
          }
          case '/api/v1/actions/run.stop':
            assert.equal(route.request().headers()['x-rainver-space-id'], 'personal-space')
            assert.equal(route.request().postDataJSON().run_id, 'same-turn')
            busy = false
            return json({ status: 'succeeded', data: { id: 'same-turn', run_id: 'same-turn', space_id: 'personal-space', status: 'cancelling' } })
          case '/api/v1/runs/same-turn': return json({ id: 'same-turn', status: 'cancelled' })
          case assistant + '/latest-reply':
            return json({ reply_id: messages.slice().reverse().find(message => message.role === 'assistant')?.id ?? null })
          case assistant + '/model':
            if (route.request().method() === 'PUT') selection = route.request().postDataJSON()
            return json({ ready: true, options: [profile], selection })
          case assistant + '/turns': {
            const input = route.request().postDataJSON()
            // The composer's sources are informational: a turn carries none, so nothing is refused for them.
            assert.equal(input.model_sources, undefined)
            if (input.text === 'Which projects can I see?') {
              messages.push({ id: 'project-request', role: 'user', content: input.text, account_reads: [{
                kind: 'projects', status: 'all', items: [
                  { id: 'example-project', name: 'Example project', space_id: 'team-space', space_name: 'Team', status: 'active' },
                ],
                model_delivery: { delivered: true, count: 0, withheld: 1, withheld_reason: 'source_not_disclosed' },
              }, { kind: 'spaces', items: [{ id: 'team-space', name: 'Team space' }] },
              { kind: 'tasks', items: [{ title: 'Task project', space: 'Team', text: 'Finish account review' }],
                model_delivery: { delivered: false, reason: 'outside_personal_space' } },
              // The model's own tasks summary covers the Personal Space alone: another Space's rows of the query it ran are
              // counted, never told it, and the note says the model's read can differ from the rows listed. The card's rows
              // are read now (two of the Team's since), so the note counts the query's, never the rows listed.
              { kind: 'tasks', query: 'Pantry', items: [
                { title: 'Pantry inventory', space: 'Personal', space_id: 'personal-space', text: 'Count jars' },
                { title: 'Pantry', space: 'Team', space_id: 'team-space', text: '' },
                { title: 'Pantry shelf', space: 'Team', space_id: 'team-space', text: '' }],
                model_delivery: { delivered: true, count: 1, withheld: 1, withheld_reason: 'outside_personal_space' } },
              { kind: 'notifications', items: [{ title: 'Unread notification', space: 'Team', text: 'New update' }] },
              // The notifications summary is read for the model as tasks are: the note counts the query's other-Space
              // alerts (two then), never the rows listed now.
              { kind: 'notifications', items: [
                { title: 'Home alert', space: 'Personal', space_id: 'personal-space', text: 'Filter ran' },
                { title: 'Team alert', space: 'Team', space_id: 'team-space', text: 'Digest ready' }],
                model_delivery: { delivered: true, count: 1, withheld: 2, withheld_reason: 'outside_personal_space' } },
              // Personal alerts judged as the Activity records they are: one whose Source the model may not receive is
              // counted untold with its reason, and a summary withheld both ways names both.
              { kind: 'notifications', items: [{ title: 'Digest alert', space: 'Personal', space_id: 'personal-space', text: 'Run wrote this' }],
                model_delivery: { delivered: true, count: 0, withheld: 1, withheld_reason: 'source_not_released' } },
              { kind: 'notifications', items: [{ title: 'Mixed alert', space: 'Personal', space_id: 'personal-space', text: 'Plain' }],
                model_delivery: { delivered: true, count: 1, withheld: 3, withheld_reason: 'outside_personal_space_and_source' } },
              { kind: 'settings', model: 'test-model', voice_shortcut: 'default' },
              // The person's own Reader appearance: each setting by the Reader's own label and value.
              { kind: 'reader_appearance', appearance: { font_size: null, line_height: 'relaxed', width: 'medium', font: 'serif', theme: 'sepia' },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              // A turn whose last call of the read was withheld (a success before it in that turn included): the card's
              // receipt is that last call, and its rows are the current settings either way.
              { kind: 'reader_appearance', appearance: { font_size: 20, line_height: 'compact', width: 'narrow', font: 'sans', theme: 'dark' },
                model_delivery: { delivered: false, reason: 'model_egress_disabled' } },
              // A card with no receipt: it names no note below.
              { kind: 'reader_appearance', appearance: { font_size: 16, line_height: 'normal', width: 'full', font: 'sans', theme: 'app' } },
              // The person's own WeChat connection status, in the Connectors page's words; and one with no receipt.
              { kind: 'wechat_connector', status: 'awaiting_message', model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'wechat_connector', status: 'connected' },
              // A Notes search: each Space it searched that the person still reads, with that Space's own Notes as read now,
              // which gave the model what; a Space given then and no longer read as a count; open Spaces past its bound.
              { kind: 'notes_search', q: 'Venue', limit: 2, spaces: [
                { space_id: 'personal-space', space_name: 'Personal', kind: 'personal', result: { items: [{ id: 'n1', title: 'Venue at home' }], total: 1, limit: 2, offset: 0 } },
                { space_id: 'team-space', space_name: 'Team', kind: 'team', result: { items: [{ id: 'n2', title: 'Venue alpha' }, { id: 'n3', title: 'Venue quoted' }], total: 4, limit: 2, offset: 0 } },
                { space_id: 'quiet-space', space_name: 'Quiet home', kind: 'household', result: { items: [{ id: 'n4', title: 'Venue quiet' }], total: 1, limit: 2, offset: 0 } }],
                model_spaces: [{ space_id: 'personal-space', count: 1 }, { space_id: 'team-space', count: 2 }], model_spaces_gone: 1, not_searched: 2,
                model_delivery: { delivered: true, count: 4, withheld: 1, withheld_reason: 'source_not_released' } },
              // A Notes search whose Spaces were not kept: shown from its receipt alone, nothing re-read or listed.
              { kind: 'notes_search', q: 'Budget', spaces: [], search_unavailable: 'scope', model_delivery: { delivered: true, count: 2, withheld: 0 } },
              { kind: 'catalog', items: [{ read: 'tasks.get', route: 'GET /api/v1/tasks/:taskId', scope: 'space', description: 'Catalog text never shown' }] },
              { kind: 'entry', read: 'sessions.messages', space_id: 'personal-space', params: { sessionId: 'chat-1' }, query: { limit: '2' },
                result: [{ id: 'm1', role: 'user', content: 'Kitchen measurements are 240 cm' }, { id: 'm2', role: 'assistant', content: 'Noted the width' }] },
              { kind: 'entry', read: 'tasks.get', space_id: 'personal-space', params: { taskId: 'gone' }, error: { status: 404, detail: 'Task not found' } },
              { kind: 'entry', read: 'tasks.mine', space_id: 'personal-space', result: { items: Array.from({ length: 25 }, (_, index) => ({ id: `t${index}`, title: `Chore ${index}`, space_id: 'personal-space' })), total: 25, limit: 50, offset: 0 },
                model_delivery: { delivered: true, count: 20, withheld: 5, withheld_reason: 'source_not_eligible' } },
              { kind: 'entry', read: 'projects.overview', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { project: { id: 'example-project', name: 'Example project', status: 'active' }, brief: null,
                  definition_status: { status: 'initialized', basis: 'published_brief_goal', goal_or_problem: 'Ship the beta in May' },
                  has_project_folder: false, attention: [{ id: 'a1', source_type: 'task', source_id: 'c1', title: 'Approve the launch copy' }], in_progress: [] },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'projects.board', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { project: { id: 'example-project', name: 'Example project' }, columns: [], cards: [{ id: 'c1', title: 'Draft launch copy', status: 'in_progress' }] },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'projects.summary', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { project_id: 'example-project', activity_count: 4, artifact_count: 2, pending_proposal_count: 1, project_folder_count: 0, active_run_count: 1, memory_entry_count: 3 } },
              // How many of a Project's Knowledge changes await review: one translated line per count, never the route's English sentence.
              { kind: 'entry', read: 'knowledge.candidates.review_summary', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { pending: 3, promotion: 1, revalidation: 2, no_impact: 4,
                  summary: '3 Knowledge changes need review: 2 updates and 1 new promotions. 4 revalidation results needed no review.' },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'inquiry.threads.list', space_id: 'team-space', params: { projectId: 'example-project' },
                result: [{ id: 'th1', statement: 'Which launch week works?', lifecycle_status: 'active' }],
                model_delivery: { delivered: false, reason: 'source_not_disclosed' } },
              { kind: 'entry', read: 'inquiry.threads.problem', space_id: 'team-space', params: { projectId: 'example-project', threadId: 'th1' },
                result: { thread_id: 'th1', steps: [{ id: 's1', note: 'Compared three weeks', status: 'done' }], closeouts: [] },
                model_delivery: { delivered: false, reason: 'too_large', retry_limit: 3 } },
              // A Task's link rows show the linked Artifact's own title.
              { kind: 'entry', read: 'tasks.artifacts', space_id: 'team-space', params: { taskId: 't-launch' },
                result: { items: [{ id: 'link-1', task_id: 't-launch', artifact_id: 'a1', role: 'output', artifact: { id: 'a1', title: 'Launch checklist', artifact_type: 'document' } }], total: 1, limit: 50, offset: 0 } },
              // A Task's progress: the Task, then each work event by what it reports.
              { kind: 'entry', read: 'tasks.work', space_id: 'team-space', params: { taskId: 't-launch' },
                result: { task: { id: 't-launch', title: 'Prepare the launch', status: 'in_progress' }, evaluation: null, present_outputs: [], links: [], runs: [],
                  events: [{ id: 'ev1', event_kind: 'task.reported', data_json: { summary: 'Drafted the press note' } }, { id: 'ev2', event_kind: 'task.created', data_json: {} }] },
                // Its receipt counts the view given only in part: here only a link was left out of the model's copy — the card
                // shows no links at all, so its note must not say the omitted part is shown here.
                model_delivery: { delivered: true, count: 1, withheld: 0, narrowed: 1 } },
              // A Task's history whose page left out an event the person sees only through oversight (or of a removed link):
              // the reason is on the receipt for the card alone.
              { kind: 'entry', read: 'tasks.work_history', space_id: 'team-space', params: { taskId: 't-launch' },
                result: { items: [{ id: 'ev3', event_kind: 'task.reported', data_json: { summary: 'Booked the hall' } }, { id: 'ev4', event_kind: 'task.entity_linked', data_json: {} }], next_cursor: null },
                model_delivery: { delivered: true, count: 1, withheld: 1, withheld_reason: 'oversight_or_removed_link' } },
              // A Task's Runs: each by its role for the Task and its status.
              { kind: 'entry', read: 'tasks.runs', space_id: 'team-space', params: { taskId: 't-launch' },
                result: { items: [{ link: { id: 'tr1', task_id: 't-launch', run_id: 'r1', role: 'primary' }, run: { id: 'r1', status: 'succeeded' } }], total: 1, limit: 50, offset: 0 },
                model_delivery: { delivered: false, reason: 'source_not_released' } },
              // The Space's Runs: each by its type and status, never its output.
              { kind: 'entry', read: 'runs.list', space_id: 'team-space',
                result: [{ id: 'r1', run_type: 'agent', status: 'succeeded', output_json: { text: 'Run output text' } }, { id: 'r2', run_type: 'planning', status: 'running', output_json: null }] },
              // A household Room's detail stays on the card only, named by its nested Room and its Agents.
              { kind: 'entry', read: 'rooms.get', space_id: 'team-space', params: { roomId: 'room-1' },
                result: { room: { id: 'room-1', project_id: 'home-project', title: 'Kitchen renovation', status: 'active' },
                  user_members: [{ user_id: 'u-sam' }], agent_members: [{ agent_id: 'ag-1', agent_name: 'Home planner' }],
                  viewer_can_write: true, other_member_names: ['Sam'], agent_count: 1 },
                model_delivery: { delivered: false, reason: 'source_not_eligible' } },
              // A Room's conversations: the card lists each by its title; its receipt names the current projection, so the
              // note says the model read its own page of each conversation's own record.
              { kind: 'entry', read: 'rooms.conversations', space_id: 'team-space', params: { roomId: 'room-1' },
                result: { items: [{ id: 'c-1', room_id: 'room-1', project_id: 'home-project', title: 'Tile order', status: 'active',
                  audience: { restricted: false, other_member_names: ['Sam'] } }], total: 1, limit: 50, offset: 0 },
                model_delivery: { delivered: true, count: 1, withheld: 0 }, model_projection: 1 },
              // The same list under a receipt an earlier build wrote (no projection): only its count is said.
              { kind: 'entry', read: 'rooms.conversations', space_id: 'team-space', params: { roomId: 'room-1' },
                result: { items: [{ id: 'c-1', room_id: 'room-1', project_id: 'home-project', title: 'Tile order', status: 'active',
                  audience: { restricted: false, other_member_names: ['Sam'] } }], total: 1, limit: 50, offset: 0 },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              // A transcript card under an earlier build's receipt (the model is given no message now): counts only,
              // never who wrote what the model got.
              { kind: 'entry', read: 'rooms.conversation_messages', space_id: 'team-space', params: { roomId: 'room-1', sessionId: 'c-1' },
                result: { items: [{ id: 'm-1', role: 'user', author_display_name: 'Sam', content: 'Order the grey tiles' }], total: 1, limit: 200, offset: 0 },
                model_delivery: { delivered: true, count: 1, withheld: 1, withheld_reason: 'source_not_eligible' } },
              // Under a receipt of an earlier private projection (`1`, only messages declared typed): counts only too.
              { kind: 'entry', read: 'rooms.conversation_messages', space_id: 'team-space', params: { roomId: 'room-1', sessionId: 'c-1' },
                result: { items: [{ id: 'm-1', role: 'user', author_display_name: 'Sam', content: 'Order the grey tiles' }], total: 1, limit: 200, offset: 0 },
                model_delivery: { delivered: true, count: 1, withheld: 2, withheld_reason: 'unverifiable_source' }, model_projection: 1 },
              // The same transcript under a receipt of the current projection: the model's own pages among the messages
              // people wrote, one of them given in part (a long text's first passage, or without its attachments).
              { kind: 'entry', read: 'rooms.conversation_messages', space_id: 'team-space', params: { roomId: 'room-1', sessionId: 'c-1' },
                result: { items: [{ id: 'm-1', role: 'user', author_display_name: 'Sam', content: 'Order the grey tiles' }], total: 1, limit: 200, offset: 0 },
                model_delivery: { delivered: true, count: 2, withheld: 0, narrowed: 1 }, model_projection: 2 },
              // An evaluation with only a score and a recommendation is not empty.
              { kind: 'entry', read: 'tasks.evaluations', space_id: 'team-space', params: { taskId: 't-launch' },
                result: { items: [{ id: 'e1', task_id: 't-launch', run_id: null, score: 0.8, summary: null, recommendation: 'accept', evidence_artifact_ids: [] }], total: 1, limit: 50, offset: 0 },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              // A page of round closeouts and no step is not empty.
              { kind: 'entry', read: 'inquiry.threads.problem', space_id: 'team-space', params: { projectId: 'example-project', threadId: 'th2' }, query: { before_step: '1' },
                result: { thread_id: 'th2', steps: [], closeouts: [
                  { id: 'c2', round_number: 2, summary: 'Narrowed to two weeks', content_withheld: false },
                  { id: 'c1', round_number: 1, summary: null, content_withheld: true }] } },
              // A one-setting read states it, on or off; off is not an empty result, and a card the model was not
              // given still shows the person what they may see. A body without the setting shows no result.
              { kind: 'entry', read: 'reading.preference', space_id: 'team-space', params: { spaceId: 'team-space', projectId: 'example-project' },
                result: { show_in_my_reading: true }, model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'reading.preference', space_id: 'team-space', params: { spaceId: 'team-space', projectId: 'other-project' },
                result: { show_in_my_reading: false }, model_delivery: { delivered: false, reason: 'model_egress_disabled' } },
              { kind: 'entry', read: 'reading.preference', space_id: 'team-space', params: { spaceId: 'team-space', projectId: 'third-project' },
                result: {} },
              // A Project's problem work list: each Thread by its statement and state.
              { kind: 'entry', read: 'inquiry.workspace_threads', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { items: [{ id: 'th3', kind: 'question', statement: 'Who approves the venue?', lifecycle_status: 'active', judgment: 'Sam approves' }], next_cursor: null } },
              // A linked Task's result: its status, then each readable Artifact linked to it by its role.
              { kind: 'entry', read: 'inquiry.threads.tasks.result', space_id: 'team-space', params: { projectId: 'example-project', threadId: 'th1', taskId: 't-launch' },
                result: { task_id: 't-launch', status: 'review_ready', task_work_path: '/tasks/t-launch', artifacts: [{ id: 'a1', role: 'evidence' }] } },
              // Whether the person may change a Project's discussions: No is stated, not empty.
              { kind: 'entry', read: 'inquiry.workspace_access', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { can_write: false }, model_delivery: { delivered: true, count: 1, withheld: 0 } },
              // Whether voice transcription is available, as the composer reads it: Off is stated, not empty, and a card the
              // model was refused still shows the person the switch.
              { kind: 'entry', read: 'conversation_inputs.voice', space_id: 'team-space',
                result: { available: false }, model_delivery: { delivered: false, reason: 'model_egress_disabled' } },
              // The model was given the switch On in that turn's last read, and it has been turned Off since: the card shows the
              // Off its page read beside that receipt, saying which is which; and a card with no receipt says only what the page read.
              { kind: 'entry', read: 'conversation_inputs.voice', space_id: 'team-space',
                result: { available: false }, model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'conversation_inputs.voice', space_id: 'team-space', result: { available: true } },
              // The person's own reading positions in their Personal Space, as their Reader reads them: how far, never the quoted
              // place; and none kept yet. Each card names its document, so the two read the same however they are ordered:
              // the narrow width lists them the other way round.
              ...(width === 1280 ? readerPositions : [...readerPositions].reverse()),
              // A Team Space's position stays on the person's card, never given to the model; a refused re-read names no document.
              { kind: 'entry', read: 'reader.documents.position', space_id: 'team-space', params: { documentType: 'source_item', documentId: 'team-item' },
                result: { accepted: true, position: null }, model_delivery: { delivered: false, reason: 'personal_activity' } },
              { kind: 'entry', read: 'reader.documents.position', space_id: 'personal-space', params: { documentType: 'source_item', documentId: 'gone-item' },
                error: { status: 404, detail: 'Document not found' }, model_delivery: { delivered: true, count: 0, withheld: 0, refused: true } },
              // The Note the person keeps for a document: given as its id and status alone; none kept; a Team's withheld.
              { kind: 'entry', read: 'reader.documents.note', space_id: 'personal-space', params: { documentType: 'source_item', documentId: 'example-item' },
                result: { note: { id: 'note-1', space_id: 'personal-space', status: 'active' } }, model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'reader.documents.note', space_id: 'personal-space', params: { documentType: 'research_notebook', documentId: 'bare-note' },
                result: { note: null }, model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'reader.documents.note', space_id: 'team-space', params: { documentType: 'source_item', documentId: 'team-item' },
                result: { note: null }, model_delivery: { delivered: false, reason: 'personal_activity' } },
              // The person's annotations of a document: each by its label and the text it marks; one whose Source keeps its
              // annotations from the model shows on the card with the model given none.
              { kind: 'entry', read: 'reader.documents.annotations', space_id: 'personal-space', params: { documentType: 'source_item', documentId: 'example-item' },
                result: { items: [
                  { id: 'ann-1', annotation_type: 'highlight', quote_text: 'Synthetic quoted line', label: 'Key clause', color: 'yellow', anchor_state: 'resolved',
                    owner_user_id: 'synthetic-owner', anchor: { start: 1, end: 2 } }] },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'reader.documents.annotations', space_id: 'personal-space', params: { documentType: 'source_item', documentId: 'kept-item' },
                result: { items: [{ id: 'ann-2', annotation_type: 'note', quote_text: 'Held-back quote', label: 'Internal', color: null, anchor_state: 'resolved' }] },
                model_delivery: { delivered: true, count: 0, withheld: 1, withheld_reason: 'source_not_released' } },
              // A document with no annotations then: the model was given an empty list, said so — never "in full (0)".
              { kind: 'entry', read: 'reader.documents.annotations', space_id: 'personal-space', params: { documentType: 'source_item', documentId: 'empty-item' },
                result: { items: [] }, model_delivery: { delivered: true, count: 0, withheld: 0, empty: true } },
              // An annotation the person sees only at summary level (no label or quote): its line says so, never dropped.
              { kind: 'entry', read: 'reader.documents.annotations', space_id: 'team-space', params: { documentType: 'source_item', documentId: 'summary-item' },
                result: { items: [{ id: 'ann-3', annotation_type: 'highlight', quote_text: '', label: null, color: 'blue', anchor_state: 'resolved' }] },
                model_delivery: { delivered: false, reason: 'personal_activity' } },
              // An annotation's discussions: each by its opening comment, its status and how many comments it holds.
              { kind: 'entry', read: 'reader.annotations.threads', space_id: 'personal-space', params: { annotationId: 'ann-1' },
                result: { items: [{ id: 'thread-1', annotation_id: 'ann-1', status: 'open', comments: [
                  { id: 'c-1', body: 'Synthetic opening comment', author_user_id: 'synthetic-owner' }, { id: 'c-2', body: 'Synthetic reply' }] }] },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              // A Source item's retained versions, the current one marked; one earlier version by its title and capture time.
              { kind: 'entry', read: 'reader.source_versions.list', space_id: 'personal-space', params: { itemId: 'example-item' },
                result: { items: [{ snapshot_id: 'snap-2', captured_at: '2026-03-02T09:00:00.000Z', is_current: true },
                  { snapshot_id: 'snap-1', captured_at: '2026-01-01T00:00:00.000Z', is_current: false },
                  { snapshot_id: 'snap-0', captured_at: '2025-12-01T00:00:00.000Z', is_current: false }], next_offset: null },
                model_delivery: { delivered: true, count: 3, withheld: 0 } },
              { kind: 'entry', read: 'reader.source_versions.get', space_id: 'personal-space', params: { itemId: 'example-item', snapshotId: 'snap-1' },
                result: { document_type: 'source_snapshot', document_id: 'snap-1', source_item_id: 'example-item', title: 'Synthetic earlier analysis',
                  version_captured_at: '2026-01-01T00:00:00.000Z' },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              // A Reader document's text: the card is given its title alone (the server never sends the text to the card).
              // Given as one passage, from the Personal Space and from a Team whose model switch is on alike; an earlier
              // receipt of a Team's (from before a Team's text could be given), a Source snapshot's and a file-backed
              // body's withheld, each saying why.
              { kind: 'entry', read: 'reader.documents.get', space_id: 'personal-space', params: { documentType: 'source_item', documentId: 'example-item' },
                result: { document_type: 'source_item', document_id: 'example-item', title: 'Synthetic reading title' },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'reader.documents.get', space_id: 'team-space', params: { documentType: 'source_item', documentId: 'team-shared-item' },
                result: { document_type: 'source_item', document_id: 'team-shared-item', title: 'Synthetic team shared reading' },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              { kind: 'entry', read: 'reader.documents.get', space_id: 'team-space', params: { documentType: 'source_item', documentId: 'team-item' },
                result: { document_type: 'source_item', document_id: 'team-item', title: 'Synthetic team reading' },
                model_delivery: { delivered: false, reason: 'personal_activity' } },
              { kind: 'entry', read: 'reader.documents.get', space_id: 'personal-space', params: { documentType: 'source_snapshot', documentId: 'other-snapshot' },
                result: { document_type: 'source_snapshot', document_id: 'other-snapshot', title: 'Synthetic snapshot reading' },
                model_delivery: { delivered: false, reason: 'snapshot_position' } },
              { kind: 'entry', read: 'reader.documents.get', space_id: 'personal-space', params: { documentType: 'source_item', documentId: 'file-item' },
                result: { document_type: 'source_item', document_id: 'file-item', title: 'Synthetic file-backed reading' },
                model_delivery: { delivered: false, reason: 'unverifiable_source' } },
              // A Project's Folders as the person's page lists them: each by its name and status (never its repository URL);
              // one Folder's details likewise.
              { kind: 'entry', read: 'projects.folders', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { items: [
                  { id: 'f1', project_id: 'example-project', name: 'Venue contracts', description: null, kind: 'docs', is_primary: true,
                    repo_url: 'https://bot:synthetic-token@git.example.invalid/venue.git', status: 'active' },
                  { id: 'f2', project_id: 'example-project', name: 'Old drafts', description: null, kind: 'docs', is_primary: false, repo_url: null, status: 'archived' }],
                  total: 2, limit: 50, offset: 0 },
                model_delivery: { delivered: true, count: 2, withheld: 0 } },
              { kind: 'entry', read: 'projects.folder', space_id: 'team-space', params: { projectId: 'example-project', folderId: 'f1' },
                result: { id: 'f1', project_id: 'example-project', name: 'Venue contracts', description: null, kind: 'docs', is_primary: true,
                  repo_url: 'https://bot:synthetic-token@git.example.invalid/venue.git', status: 'active' },
                model_delivery: { delivered: true, count: 1, withheld: 0 } },
              // A Project's screening criteria: each set criterion by its own label, then its values; unset ones left out.
              { kind: 'entry', read: 'research.screening_criteria', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { id: 'sc1', project_id: 'example-project', include_keywords: ['railway', 'heritage'], exclude_keywords: [],
                  domain_criteria: { study_design: ['field survey'] }, available_domain_criteria: ['study_design'],
                  date_range_start: '2026-01-01T00:00:00.000Z', date_range_end: null, source_restrictions: [],
                  required_evidence_fields: ['sample size'], created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z' } },
              // A long exclusion list: its line cut before the last term, every term shown whole on request.
              { kind: 'entry', read: 'research.screening_criteria', space_id: 'team-space', params: { projectId: 'example-project' },
                result: { id: 'sc2', project_id: 'example-project', include_keywords: [], exclude_keywords: EXCLUDE_TERMS,
                  domain_criteria: {}, available_domain_criteria: [], date_range_start: null, date_range_end: null, source_restrictions: [],
                  required_evidence_fields: [], created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z' } },
              // Where a person was recorded from: each link by its kind and what the read gives of it — a link with
              // only a URL, and one naming an Activity with its note; read at summary level, the Activity by id alone
              // (its reference and note withheld); a person with no link the reader may see shows no result.
              { kind: 'entry', read: 'relations.source_links', space_id: 'team-space', params: { objectId: 'person-ada' },
                result: [
                  { id: 'sl1', object_id: 'person-ada', link_type: 'external', activity_id: null, source_item_id: null, evidence_id: null,
                    external_ref: 'https://example.org/ada-lovelace', note: null, created_at: '2026-12-01T10:00:00Z' },
                  { id: 'sl2', object_id: 'person-ada', link_type: 'activity', activity_id: 'activity-met-ada', source_item_id: null, evidence_id: null,
                    external_ref: null, note: 'Met at the analytical engine demo', created_at: '2026-11-30T10:00:00Z' },
                  // A legitimate long external reference (a text field): the line is shortened, the whole value kept.
                  { id: 'sl4', object_id: 'person-ada', link_type: 'external', activity_id: null, source_item_id: null, evidence_id: null,
                    external_ref: LONG_REFERENCE, note: 'Archive <b>scan</b>', created_at: '2026-11-28T10:00:00Z' }],
                model_delivery: { delivered: true, count: 3, withheld: 0 } },
              { kind: 'entry', read: 'relations.source_links', space_id: 'team-space', params: { objectId: 'person-quiet' },
                result: [{ id: 'sl3', object_id: 'person-quiet', link_type: 'activity', activity_id: 'activity-quiet-call', source_item_id: null,
                  evidence_id: null, external_ref: null, note: null, created_at: '2026-11-29T10:00:00Z' }] },
              { kind: 'entry', read: 'relations.source_links', space_id: 'team-space', params: { objectId: 'person-new' }, result: [] }] },
              { id: 'project-reply', role: 'assistant', content: 'Your kitchen notes say 240 cm.' })
              // Each card carries the server's display identity (its first receipt).
              messages.find(message => message.id === 'project-request').account_reads.forEach((read, index) => { read.card_id = `receipt-${index}` })
              return json({ run_id: 'project-turn' }, 202)
            }
            attempts.push(input)
            if (lose) {
              if (lose === 'failed') {
                requestOutcomes.set(input.request_id, true)
                failed = true
                failureCode = 'model_route_unsettled'
              }
              lose = null
              return route.abort('connectionreset')
            }
            if (attempts.length === 1) {
              messages.push({ id: 'new', role: 'user', content: input.text }, { id: 'reply', role: 'assistant', content: 'Shared reply' })
              return route.abort('connectionreset')
            }
            busy = true
            return json({ run_id: 'same-turn' }, 202)
          }
          case assistant + '/reads': {
            const input = route.request().postDataJSON()
            if (input.kind === 'materials') return json({ detail: 'This material is unavailable' }, 404)
            return json({ items: [{ title: 'Research', space: 'Team', text: 'Authorized task' }] })
          }
          // The Room handoff reads each Space's Rooms and Projects in that Space, then the chosen Room there.
          case '/api/v1/rooms': {
            const inTeam = route.request().headers()['x-rainver-space-id'] === space.id
            return json({ items: inTeam ? [handoffRoom] : [], total: inTeam ? 1 : 0, limit: 100, offset: 0 })
          }
          case '/api/v1/projects': {
            const inTeam = route.request().headers()['x-rainver-space-id'] === space.id
            return json({ items: inTeam ? [{ id: 'thesis-project', name: 'Thesis' }] : [], total: inTeam ? 1 : 0, limit: 200, offset: 0 })
          }
          case `/api/v1/rooms/${handoffRoom.id}`:
            assert.equal(route.request().headers()['x-rainver-space-id'], space.id)
            return json({ room: handoffRoom, user_members: [], viewer_can_write: false, other_member_names: ['Ana'], agent_count: 2,
              agent_members: [handoffAgent('manager-agent', 'Manager', 'manager'), handoffAgent('reviewer-agent', 'Literature Reviewer', 'member')] })
          case `/api/v1/rooms/${handoffRoom.id}/conversations`:
            assert.equal(route.request().headers()['x-rainver-space-id'], space.id)
            return json({ items: [{ id: 'chapter-session', space_id: space.id, room_id: handoffRoom.id, project_id: 'thesis-project',
              title: 'Chapter 2 sources', status: 'active', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }],
            total: 1, limit: 50, offset: 0 })
          // Not an empty list: the Connectors page would fail once it arrived.
          case '/api/v1/me/connectors/browser': return json(null)
          default:
            if (url.pathname.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: '' })
            return json([])
        }
      })
      await browserPage.goto(origin + '/connectors')
      await browserPage.getByText(/Link WeChat to your Rainver personal assistant/).waitFor()
      await browserPage.goto(origin + '/settings')
      const model = browserPage.locator('#personal-assistant-model').getByRole('combobox', { name: 'Model' })
      const saved = browserPage.waitForResponse(response =>
        response.url().endsWith(assistant + '/model') && response.request().method() === 'PUT')
      await model.selectOption({ label: 'Server · Test model' })
      await saved
      assert.equal(selection.model, 'test-model')
      await browserPage.goto(origin + '/')
      const trigger = browserPage.getByRole('button', { name: 'Personal assistant' })
      await trigger.waitFor()
      const panelChunks = () => browserPage.evaluate(() => performance.getEntriesByType('resource')
        .filter(entry => /\/AssistantThreads-[^/]+\.js$/.test(new URL(entry.name).pathname)).length)
      assert.equal(await panelChunks(), 0)
      const launcher = await trigger.boundingBox()
      assert(launcher && launcher.x >= 0 && launcher.y >= 0 && launcher.x + launcher.width <= width)
      await browserPage.getByRole('heading', { name: /Casey/ }).waitFor()
      const capture = browserPage.getByRole('button', { name: 'Quick capture', exact: true })
      const box = await capture.boundingBox()
      assert(box && (box.x >= launcher.x + launcher.width || box.y >= launcher.y + launcher.height))
      assert.equal(await browserPage.getByText('This page encountered an error').count(), 0)
      if (process.env.ASSISTANT_SHOTS) {
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-shell-${width}.png`, animations: 'disabled' })
      }

      await capture.click()
      const capturePanel = browserPage.getByRole('region', { name: 'Quick capture' })
      await capturePanel.waitFor()
      const expanded = await capturePanel.boundingBox()
      assert(expanded && expanded.y >= 0 && expanded.y + expanded.height <= launcher.y)
      await trigger.click({ trial: true })
      if (process.env.ASSISTANT_SHOTS) {
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-expanded-capture-${width}.png`, animations: 'disabled' })
      }
      await trigger.click()
      await browserPage.getByRole('dialog').waitFor()
      assert.equal(await panelChunks(), 1)
      const dialog = browserPage.getByRole('dialog', { name: 'Personal assistant' })
      await dialog.getByText('Latest conversation reply').waitFor()
      const transcript = browserPage.locator('[data-personal-assistant-transcript]')
      const expectAtLatest = () => browserPage.waitForFunction(() => {
        const list = document.querySelector('[data-personal-assistant-transcript]')
        return list && list.scrollTop > 0 && list.scrollHeight - list.scrollTop - list.clientHeight <= 2
      })
      await expectAtLatest()
      await dialog.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)))
      const panel = await dialog.boundingBox()
      assert(panel)
      if (width < 768) {
        assert.equal(panel.x, 0)
        assert.equal(panel.y, 0)
        assert.equal(panel.width, width)
        assert.equal(panel.height, height)
        assert.equal(await dialog.getAttribute('aria-modal'), 'true')
      } else {
        assert.equal(await dialog.getAttribute('aria-modal'), 'false')
        assert.equal(await browserPage.locator('[data-dialog-overlay]').count(), 0)
        await browserPage.getByRole('heading', { name: /Casey/ }).click()
        await dialog.waitFor()
        assert(panel.width < width / 2 && panel.x > width / 2 && panel.x + panel.width <= width)
      }
      assert.equal(await dialog.getByRole('combobox', { name: 'Model' }).count(), 0)
      if (process.env.ASSISTANT_SHOTS) {
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-${width}.png`, animations: 'disabled' })
      }
      const draft = dialog.getByRole('textbox', { name: 'Write a message' })
      if (width === 390) await shrinkVisualViewport(browserPage)
      await assertDraftGrowth(browserPage, draft)
      if (width === 390) {
        await draft.fill('Review the source references. '.repeat(180))
        await assertComposerActionsReachable(browserPage)
        const chooser = browserPage.waitForEvent('filechooser')
        await dialog.getByRole('button', { name: 'Attach image', exact: true }).click()
        await (await chooser).setFiles([])
      }
      await draft.fill('Which projects can I see?')
      await dialog.getByRole('button', { name: 'Send', exact: true }).click()
      const project = dialog.getByRole('link', { name: 'Example project' })
      await project.waitFor()
      for (const text of ['Team space', 'Finish account review', 'Unread notification', 'test-model',
        'Conversation history', 'Kitchen measurements are 240 cm', 'Not available: Task not found', 'Chore 19',
        '5 more not shown here; open the page for all rows.',
        // Object results show what they are about: overview, board, counts, discussions and problem steps.
        'Ship the beta in May', 'Approve the launch copy', 'Draft launch copy · in_progress', 'Activity records: 4', 'Memories: 3',
        'Which launch week works? · active', 'Compared three weeks · done',
        'Round 2 closed: Narrowed to two weeks', 'Round 1 closed: its summary is not visible to you',
        'Task outputs and documents', 'Launch checklist', 'Score 0.8 · Recommends accepting',
        'Task progress', 'Prepare the launch · in_progress', 'Drafted the press note', 'task.created', 'Agent work on the task', 'primary · succeeded',
        'Agent work', 'agent · succeeded', 'planning · running',
        'Room details', 'Kitchen renovation · active', 'Home planner',
        'Problem work', 'Who approves the venue? · active', 'Linked Task result', 'review_ready', 'evidence',
        // Account summaries say what the model did not receive too.
        '1 of these are shown to you only, not given to the model: that Space was not disclosed before sending.',
        'Shown to you only, not given to the model: it is outside the Spaces the assistant may share.',
        'The model’s own read of this summary covers your Personal Space only, which can differ from the Projects listed here. It was given 1; when it ran this query, 1 from other Spaces were not given to it, nor told of.',
        'Count jars',
        'The model’s own read of these notifications covers your Personal Space only, which can differ from those listed here. It was given 1; when it ran this query, 2 from other Spaces were not given to it, nor told of.',
        'Home alert', 'Team alert',
        'The model’s own read of these notifications covers your Personal Space only, which can differ from those listed here. What it got was empty; when it ran this query, 1 were not given to it, nor told of: its Source does not allow the assistant or its model to use it.',
        'The model’s own read of these notifications covers your Personal Space only, which can differ from those listed here. It was given 1; when it ran this query, 3 were not given to it, nor told of: some are from other Spaces, and the rest could not be given under their own access or Source rules.',
        // And what the model did not receive, with the reason or the page it may ask for.
        '5 of these are shown to you only, not given to the model: that Space was not a model source then (such as a household Space).',
        'Shown to you only, not given to the model: that Space was not disclosed before sending.',
        'Too large for the model, so not given to it; the assistant can read it again 3 per page.',
        'When it reads, the assistant may give its model what you can still see in: your Personal Space, Family, Studio (members notified).']) {
        await dialog.getByText(text, { exact: true }).waitFor()
      }
      if (process.env.ASSISTANT_SHOTS) {
        await dialog.getByText('Mixed alert', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-notifications-judged-${width}.png`, animations: 'disabled' })
      }
      // A Notes search: each covered Space in order with its own Notes as read now, whether the model got any of it and
      // how many, the search's bounded scope, and what the model's own batches passed over (never the Notes listed).
      const notesSearch = dialog.getByRole('region', { name: 'Notes found for “Venue”', exact: true })
      await notesSearch.waitFor()
      assert.deepEqual((await notesSearch.getByTestId('assistant-notes-search-space').allInnerTexts()).map(text => text.split('\n').filter(Boolean)), [
        ['Personal · Personal space', 'Venue at home', 'The assistant was given 1 of this space’s Notes.'],
        ['Team · Team space', 'Venue alpha', 'Venue quoted', 'The assistant was given 2 of this space’s Notes.'],
        ['Quiet home · Household space', 'Venue quiet', 'The assistant was given nothing of this space.'],
      ])
      assert.equal(await notesSearch.getByTestId('assistant-notes-search-gone').innerText(), 'The assistant was also given Notes of 1 space(s) you no longer read.')
      assert.equal(await notesSearch.getByTestId('assistant-notes-search-not-searched').innerText(),
        '2 more space(s) the assistant could use were not searched: a search covers at most 10 spaces. The assistant was not told of them.')
      assert.match(await notesSearch.getByTestId('assistant-notes-search-scope').innerText(), /the spaces you read whose own model egress was on when it searched, your personal space included only while its own was on/)
      assert.equal(await notesSearch.getByTestId('assistant-model-delivery').innerText(),
        'The model’s own read of each space, from its first 800 Notes, holds only Notes it may receive, which can differ from those listed here. It was given 4 in all; 1 it passed over were not given to it, nor told of: its Source does not allow the assistant or its model to use it.')
      // A search whose Spaces were not kept: its receipt says what the model got; no Space is listed, counted or re-read.
      const unkeptSearch = dialog.getByRole('region', { name: 'Notes found for “Budget”', exact: true })
      assert.equal(await unkeptSearch.getByTestId('assistant-notes-search-unavailable').innerText(),
        'The spaces this search covered were not kept, so its Notes cannot be read again here; ask again to see them now.')
      assert.equal(await unkeptSearch.getByTestId('assistant-notes-search-space').count(), 0)
      assert.equal(await unkeptSearch.getByTestId('assistant-notes-search-scope').count(), 0)
      assert.match(await unkeptSearch.getByTestId('assistant-model-delivery').innerText(), /Given to it in full \(2 in all\)\./)
      if (process.env.ASSISTANT_SHOTS) {
        await notesSearch.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-notes-search-${width}.png`, animations: 'disabled' })
      }
      // A complete delivery is stated, not left blank: the overview, the board, the Knowledge review counts, the evaluation,
      // the Reading setting and access, the Reader appearance, the WeChat connection and the voice switch's earlier read.
      assert.equal(await dialog.getByText('Given to the model in full (1).', { exact: true }).count(), 9)
      // A Project's Folders: titled, each Folder by its name and status as the person's page lists it; its repository URL
      // (which may embed a pasted credential) is never shown on the card.
      assert.deepEqual(await dialog.getByRole('region', { name: 'Project folders', exact: true }).getByRole('listitem').allInnerTexts(),
        ['Venue contracts · active', 'Old drafts · archived'])
      assert.deepEqual(await dialog.getByRole('region', { name: 'Project folder details', exact: true }).getByRole('listitem').allInnerTexts(),
        ['Venue contracts · active'])
      // Each Folder card says what the model received of its rows — identifiers (its own and its Project's) and status alone,
      // how many — never "in full"; the list's counts are of the model's own page, which can hold other Folders than the card.
      const folderFields = 'each folder’s ID, its project’s ID, kind, status and whether it is primary — not its name, description or repository.'
      const modelPage = 'The model reads its own page of this list (primary folders first, then by ID), which can hold different folders than those listed here. '
      const folderPage = count => `${modelPage}Given to it as identifiers and status only (${count}): ${folderFields}`
      assert.equal(await dialog.getByRole('region', { name: 'Project folders', exact: true }).getByTestId('assistant-model-delivery').innerText(), folderPage(2))
      assert.equal(await dialog.getByRole('region', { name: 'Project folder details', exact: true }).getByTestId('assistant-model-delivery').innerText(),
        'Given to the model as identifiers and status only (1): the folder’s ID, its project’s ID, kind, status and whether it is primary — not its name, description or repository.')
      assert.equal(await dialog.getByText('Given to the model in full (2).', { exact: true }).count(), 0)
      // A Task's progress given only in part: said so, never "in full".
      assert.equal(await dialog.getByRole('region', { name: 'Task progress', exact: true }).getByTestId('assistant-model-delivery').innerText(),
        'Given to the model only in part: some of this Task’s links or recent events, as they were when this read ran, were left out of its copy.')
      // A history event left out before the model's page was read: its reason said on the card, as the receipt keeps it.
      const history = dialog.getByRole('region', { name: 'Task work history', exact: true })
      assert.equal(await history.getByTestId('assistant-model-delivery').innerText(),
        '1 of these are shown to you only, not given to the model: you see it only through the Space’s oversight, or it records a Task–Inquiry link that has since been removed.')
      for (const card of [dialog.getByRole('region', { name: 'Task progress', exact: true }), history]) {
        await card.scrollIntoViewIfNeeded()
        const box = await card.boundingBox(), outer = await dialog.boundingBox()
        const note = await card.getByTestId('assistant-model-delivery').boundingBox()
        assert.ok(box && outer && note && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1
          && note.x + note.width <= box.x + box.width + 1, 'the Task progress and history cards and their notes stay inside the dialog')
        assert.ok(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'a Task card does not scroll sideways')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await history.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-task-work-${width}.png`, animations: 'disabled' })
      }
      // A Room's conversation list: the person sees each title. A receipt naming the current projection says the model
      // read its own page of each conversation's own record; an earlier build's receipt says only its count.
      const roomConversationCards = dialog.getByRole('region', { name: 'Room conversations', exact: true })
      const roomMessages = dialog.getByRole('region', { name: 'Room conversation messages', exact: true })
      assert.equal(await roomConversationCards.count(), 2)
      for (const index of [0, 1]) assert.deepEqual(await roomConversationCards.nth(index).getByRole('listitem').allInnerTexts(), ['Tile order · active'])
      assert.equal(await roomConversationCards.nth(0).getByTestId('assistant-model-delivery').innerText(),
        'The model reads its own page of this list (newest created first), which can hold different conversations than those listed here. Given to it as each conversation’s own record only (1): its ID, Room, Project, when it was created and who else reads it — not its title, last update, messages or how many there are.')
      assert.equal(await roomConversationCards.nth(1).getByTestId('assistant-model-delivery').innerText(),
        'From an earlier version of this read: its record counts what of this list was given to the model (1), which can differ from the conversations listed here — not what of each conversation it got.')
      // An earlier build's transcript cards (no projection, or the earlier private `1`): the person's re-read lists the
      // message; the note claims nothing of who wrote it. A current receipt's card says the model paged through the
      // messages people wrote, and how many it got in part.
      assert.equal(await roomMessages.count(), 3)
      for (const index of [0, 1, 2]) assert.deepEqual(await roomMessages.nth(index).getByRole('listitem').allInnerTexts(), ['Sam: Order the grey tiles'])
      assert.equal(await roomMessages.nth(0).getByTestId('assistant-model-delivery').innerText(),
        'From an earlier version of this read: its record counts the messages of this conversation given to the model (1) and those it read but did not give (1: that Space was not a model source then (such as a household Space)), which can differ from those listed here — not what of each it got or who wrote it.')
      assert.equal(await roomMessages.nth(1).getByTestId('assistant-model-delivery').innerText(),
        'From an earlier version of this read: its record counts the messages of this conversation given to the model (1) and those it read but did not give (2: its source could not be confirmed), which can differ from those listed here — not what of each it got or who wrote it.')
      assert.equal(await roomMessages.nth(2).getByTestId('assistant-model-delivery').innerText(),
        'The model pages through only the messages people wrote in this conversation, so its page can differ from the messages listed here: 2 were given to it, each with its author, time and text. Agent replies, notices, copied references, text shared from a private source (such as a Gmail summary) and attachments are not given to it. Given in part (1): without their attachments, or as one passage of a long text it can read on from.')
      for (const card of [roomConversationCards.nth(0), roomConversationCards.nth(1), roomMessages.nth(0), roomMessages.nth(1), roomMessages.nth(2)]) {
        await card.scrollIntoViewIfNeeded()
        const box = await card.boundingBox(), outer = await dialog.boundingBox()
        const note = await card.getByTestId('assistant-model-delivery').boundingBox()
        assert.ok(box && outer && note && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1
          && note.x + note.width <= box.x + box.width + 1, 'the Room conversation cards and their notes stay inside the dialog')
        assert.ok(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'a Room conversation card does not scroll sideways')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await roomConversationCards.nth(0).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-room-conversations-${width}.png`, animations: 'disabled' })
        await roomMessages.nth(2).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-room-messages-${width}.png`, animations: 'disabled' })
      }
      assert.ok(!(await dialog.innerText()).includes('synthetic-token'))
      assert.equal(await dialog.getByRole('region', { name: 'Discussion access', exact: true }).getByTestId('assistant-entry-setting').innerText(),
        'You can change this project’s discussions · No')
      const voiceCards = dialog.getByRole('region', { name: 'Voice transcription', exact: true })
      assert.equal(await voiceCards.count(), 3)
      const voiceCard = voiceCards.nth(0)
      assert.equal(await voiceCard.getByTestId('assistant-entry-setting').innerText(), 'Voice input in conversations · Off')
      assert.equal(await voiceCard.getByText('No results', { exact: true }).count(), 0)
      // The switch is the value this page read and the note below the turn's last read of it — said on both receipt cards, so an
      // earlier success beside a switch turned Off since is not read as the model having been told Off.
      const voiceScope = 'This is the voice transcription switch as read when this page of messages was last loaded, so it can differ from what the assistant read. The note below covers only the assistant’s last read of this switch in this turn — whether the model got it then. A change since then reaches the model only if the assistant reads it again.'
      assert.equal(await voiceCard.getByTestId('assistant-entry-setting-scope').innerText(), voiceScope)
      assert.equal(await voiceCard.getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: model egress is off for that Space.')
      const voiceEarlier = voiceCards.nth(1)
      assert.equal(await voiceEarlier.getByTestId('assistant-entry-setting').innerText(), 'Voice input in conversations · Off')
      assert.equal(await voiceEarlier.getByTestId('assistant-entry-setting-scope').innerText(), voiceScope)
      assert.equal(await voiceEarlier.getByTestId('assistant-model-delivery').innerText(), 'Given to the model in full (1).')
      // With no receipt: current, and no note below named.
      assert.equal(await voiceCards.nth(2).getByTestId('assistant-entry-setting').innerText(), 'Voice input in conversations · On')
      assert.equal(await voiceCards.nth(2).getByTestId('assistant-entry-setting-scope').innerText(),
        'This is the voice transcription switch as read when this page of messages was last loaded.')
      assert.equal(await voiceCards.nth(2).getByTestId('assistant-model-delivery').count(), 0)
      // Only the voice card explains its switch: the other one-setting cards are unchanged.
      assert.equal(await dialog.getByTestId('assistant-entry-setting-scope').count(), 3)
      for (const card of [voiceCard, voiceEarlier, voiceCards.nth(2)]) {
        const box = await card.boundingBox(), outer = await dialog.boundingBox()
        assert.ok(box && outer && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1, 'the voice card stays inside the dialog')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await voiceEarlier.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-voice-${width}.png`, animations: 'disabled' })
      }
      // Reading positions: each card names its document (whatever the order), then how far now and furthest, never the
      // quoted place; the note says the model got progress and times only, and that the line above is what this page read.
      // None kept: a line saying so; a Source snapshot's card says the model is never given it, and a Team Space's that it
      // was not given it; a refused re-read names no document.
      const positions = dialog.getByRole('region', { name: 'Reading position', exact: true })
      assert.equal(await positions.count(), 4)
      assert.deepEqual(await positions.getByTestId('assistant-reader-document').allInnerTexts(), [
        ...(width === 1280 ? ['Document: Source item · example-item', 'Document: Source snapshot · other-snapshot']
          : ['Document: Source snapshot · other-snapshot', 'Document: Source item · example-item']),
        'Document: Source item · team-item'])
      const positionOf = name => positions.filter({ has: browserPage.getByTestId('assistant-reader-document').getByText(name, { exact: true }) })
      const itemPosition = positionOf('Document: Source item · example-item'), nonePosition = positionOf('Document: Source snapshot · other-snapshot')
      const teamPosition = positionOf('Document: Source item · team-item')
      assert.deepEqual(await itemPosition.getByRole('listitem').allInnerTexts(), ['Current place: 42% · Furthest read: 60%'])
      assert.doesNotMatch(await itemPosition.innerText(), /Synthetic|synthetic-hash/)
      const positionNote = 'Given to the model as progress and times only: whether you have a position in this document and, if so, how far you were and when that was reported, as read in this turn — not the quoted place, its position in the text or the document version. The position above is as read when this page of messages was last loaded, so it can differ from what the model got.'
      assert.equal(await itemPosition.getByTestId('assistant-model-delivery').innerText(), positionNote)
      assert.equal(await nonePosition.getByText('You have no reading position in this document yet.', { exact: true }).count(), 1)
      // A Source snapshot's position stays on the person's card, never given to the model.
      assert.equal(await nonePosition.getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: the text of a Source snapshot or a research report, and your reading position, Note or annotations in one, are never given to it.')
      assert.equal(await teamPosition.getByText('You have no reading position in this document yet.', { exact: true }).count(), 1)
      assert.equal(await teamPosition.getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: where you are in a document, the Note you keep for it and your annotations are your own activity, given to the model only from your Personal Space (so was a document’s text from other Spaces, in reads made before it could be given).')
      const refusedPosition = positions.filter({ hasText: 'Document not found' })
      assert.equal(await refusedPosition.count(), 1)
      assert.equal(await refusedPosition.getByTestId('assistant-reader-document').count(), 0)
      assert.doesNotMatch(await refusedPosition.innerText(), /gone-item/)
      for (const card of [itemPosition, nonePosition, teamPosition]) {
        const box = await card.boundingBox(), outer = await dialog.boundingBox()
        const line = await card.getByTestId('assistant-reader-document').boundingBox()
        assert.ok(box && outer && line && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1
          && line.x + line.width <= box.x + box.width + 1, 'the position card and its document line stay inside the dialog')
      }
      // Document notes: each names its document, then that a Note is kept and its status — never its title or text.
      const notes = dialog.getByRole('region', { name: 'Document note', exact: true })
      assert.equal(await notes.count(), 3)
      assert.deepEqual(await notes.getByTestId('assistant-reader-document').allInnerTexts(), [
        'Document: Source item · example-item', 'Document: Research note · bare-note', 'Document: Source item · team-item'])
      assert.deepEqual(await notes.nth(0).getByRole('listitem').allInnerTexts(), ['You keep a Note for this document · active'])
      assert.equal(await notes.nth(0).getByTestId('assistant-model-delivery').innerText(),
        'Given to the model as the Note’s ID and status only: whether you keep a Note for this document, as read in this turn — not its Space, title or text. The Note above is as read when this page of messages was last loaded, so it can differ from what the model got.')
      assert.doesNotMatch(await notes.nth(0).innerText(), /note-1|personal-space/)
      assert.equal(await notes.nth(1).getByText('You keep no Note for this document.', { exact: true }).count(), 1)
      // That none was kept is what the model was given (the read's one row), under the same note.
      assert.match(await notes.nth(1).getByTestId('assistant-model-delivery').innerText(), /^Given to the model as the Note’s ID and status only: whether you keep a Note/)
      assert.equal(await notes.nth(2).getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: where you are in a document, the Note you keep for it and your annotations are your own activity, given to the model only from your Personal Space (so was a document’s text from other Spaces, in reads made before it could be given).')
      // Document annotations: each names its document, then each annotation by its label and the text it marks.
      const annotations = dialog.getByRole('region', { name: 'Document annotations', exact: true })
      assert.equal(await annotations.count(), 4)
      assert.deepEqual(await annotations.getByTestId('assistant-reader-document').allInnerTexts(), [
        'Document: Source item · example-item', 'Document: Source item · kept-item', 'Document: Source item · empty-item', 'Document: Source item · summary-item'])
      assert.deepEqual(await annotations.nth(0).getByRole('listitem').allInnerTexts(), ['Key clause · Synthetic quoted line'])
      assert.match(await annotations.nth(0).getByTestId('assistant-model-delivery').innerText(),
        /^Given to the model \(1\) as each annotation’s id, type, quoted text, label, colour, anchor state and times — not its anchor, owner or sharing/)
      assert.equal(await annotations.nth(1).getByTestId('assistant-model-delivery').innerText(),
        '1 of these are shown to you only, not given to the model: its Source does not allow the assistant or its model to use it.')
      assert.doesNotMatch(await annotations.nth(0).innerText(), /ann-1|synthetic-owner|personal-space/)
      assert.equal(await annotations.nth(2).getByTestId('assistant-model-delivery').innerText(),
        'The model was given no annotations of this document: there were none then. The annotations above are as read when this page of messages was last loaded, so they can differ from what the model got.')
      assert.deepEqual(await annotations.nth(3).getByRole('listitem').allInnerTexts(), ['An annotation you can see exists, without its label or quote'])
      assert.equal(await annotations.nth(3).getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: where you are in a document, the Note you keep for it and your annotations are your own activity, given to the model only from your Personal Space (so was a document’s text from other Spaces, in reads made before it could be given).')
      for (const card of [annotations.nth(0), annotations.nth(1), annotations.nth(2), annotations.nth(3)]) {
        const box = await card.boundingBox(), outer = await dialog.boundingBox()
        assert.ok(box && outer && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1, 'the annotations card stays inside the dialog')
      }
      // An annotation's discussions: the opening comment, its status and count; never an author or id.
      const threads = dialog.getByRole('region', { name: 'Annotation discussions', exact: true })
      assert.equal(await threads.count(), 1)
      assert.deepEqual(await threads.getByRole('listitem').allInnerTexts(), ['2 comments · Synthetic opening comment · open'])
      assert.doesNotMatch(await threads.innerText(), /synthetic-owner|thread-1|Synthetic reply/)
      assert.match(await threads.getByTestId('assistant-model-delivery').innerText(),
        /^Given to the model \(1\) as each discussion’s id, status and times with its comments’ text and times — not who wrote them/)
      // Source versions: each by its capture time, the current one marked; one version by its title and capture time.
      const versions = dialog.getByRole('region', { name: 'Source versions', exact: true })
      assert.equal(await versions.getByRole('listitem').count(), 3)
      assert.match((await versions.getByRole('listitem').allInnerTexts())[0], /^Captured .+ · Current version$/)
      assert.doesNotMatch((await versions.getByRole('listitem').allInnerTexts())[1], /Current version/)
      // Each version's id, capture time and whether it is current are all the read has: given in full.
      assert.equal(await versions.getByTestId('assistant-model-delivery').innerText(), 'Given to the model in full (3).')
      const version = dialog.getByRole('region', { name: 'Source version', exact: true })
      assert.match((await version.getByRole('listitem').allInnerTexts())[0], /^Captured .+ · Synthetic earlier analysis$/)
      assert.match(await version.getByTestId('assistant-model-delivery').innerText(),
        /^Given to the model as the version’s title, capture time and one passage of its plain text in whole characters/)
      for (const card of [threads.nth(0), versions.nth(0), version.nth(0)]) {
        const box = await card.boundingBox(), outer = await dialog.boundingBox()
        assert.ok(box && outer && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1, 'a Reader history card stays inside the dialog')
        assert.ok(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'a Reader history card does not scroll sideways')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await threads.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-reader-history-${width}.png`, animations: 'disabled' })
      }
      // Reader documents: each names its document, then its title alone; the note says what the model got of its text,
      // or why it got none — a Personal and a Team document's text given alike, an earlier Team receipt's or a
      // snapshot's text named as withheld with the reading it belongs to.
      const readerDocuments = dialog.getByRole('region', { name: 'Reader document', exact: true })
      assert.equal(await readerDocuments.count(), 5)
      assert.deepEqual(await readerDocuments.getByTestId('assistant-reader-document').allInnerTexts(), [
        'Document: Source item · example-item', 'Document: Source item · team-shared-item', 'Document: Source item · team-item',
        'Document: Source snapshot · other-snapshot', 'Document: Source item · file-item'])
      assert.deepEqual(await readerDocuments.getByRole('listitem').allInnerTexts(),
        ['Synthetic reading title', 'Synthetic team shared reading', 'Synthetic team reading', 'Synthetic snapshot reading', 'Synthetic file-backed reading'])
      for (const given of [readerDocuments.nth(0), readerDocuments.nth(1)]) {
        assert.match(await given.getByTestId('assistant-model-delivery').innerText(),
          /^Given to the model as the document’s title and one passage of its plain text in whole characters, with where the passage starts and ends and which version of the text it is from/)
      }
      assert.equal(await readerDocuments.nth(2).getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: where you are in a document, the Note you keep for it and your annotations are your own activity, given to the model only from your Personal Space (so was a document’s text from other Spaces, in reads made before it could be given).')
      assert.equal(await readerDocuments.nth(3).getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: the text of a Source snapshot or a research report, and your reading position, Note or annotations in one, are never given to it.')
      assert.equal(await readerDocuments.nth(4).getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: its source could not be confirmed.')
      for (const card of [readerDocuments.nth(0), readerDocuments.nth(1), readerDocuments.nth(2), readerDocuments.nth(3), readerDocuments.nth(4)]) {
        const box = await card.boundingBox(), outer = await dialog.boundingBox()
        assert.ok(box && outer && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1, 'the Reader document card stays inside the dialog')
        assert.ok(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'a Reader document card does not scroll sideways')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await readerDocuments.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-reader-document-${width}.png`, animations: 'disabled' })
        await positions.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-position-${width}.png`, animations: 'disabled' })
        await notes.nth(0).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-document-note-${width}.png`, animations: 'disabled' })
        await annotations.nth(0).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-document-annotations-${width}.png`, animations: 'disabled' })
      }
      // Knowledge review: each count on its own line under its label; the route's English summary is not repeated.
      const reviewCard = dialog.getByRole('region', { name: 'Knowledge review', exact: true })
      assert.deepEqual(await reviewCard.getByRole('listitem').allInnerTexts(), ['Knowledge changes awaiting review: 3',
        'Of these, new Knowledge items: 1', 'Of these, updates to existing Knowledge: 2', 'Revalidation results needing no review: 4'])
      assert.ok(!(await reviewCard.innerText()).includes('need review:'))
      assert.equal(await reviewCard.getByTestId('assistant-model-delivery').innerText(), 'Given to the model in full (1).')
      // Screening criteria: a short list whole on its line with no control; a long one cut, its last term recoverable.
      const screeningCards = dialog.getByRole('region', { name: 'Screening criteria', exact: true })
      assert.equal(await screeningCards.count(), 2)
      assert.deepEqual(await screeningCards.nth(0).getByRole('listitem').allInnerTexts(), [
        'Include keywords or concepts · railway, heritage', 'Required evidence fields · sample size',
        'Published from · 2026-01-01', 'study design · field survey'])
      assert.equal(await screeningCards.nth(0).getByRole('button').count(), 0)
      const excludeRow = screeningCards.nth(1).getByRole('listitem')
      assert.equal(await excludeRow.count(), 1)
      const excludeLine = `Exclude keywords or concepts · ${EXCLUDE_TERMS.join(', ')}`
      assert.ok(EXCLUDE_TERMS.length >= 21 && excludeLine.length > 300)
      assert.equal((await excludeRow.innerText()).split('\n')[0], excludeLine.slice(0, 300))
      assert.ok(!(await excludeRow.innerText()).includes(EXCLUDE_TERMS.at(-1)))
      assert.equal(await excludeRow.getByTestId('assistant-whole-value').count(), 0)
      const revealTerms = excludeRow.getByRole('button', { name: 'Show all values', exact: true })
      assert.equal(await revealTerms.getAttribute('aria-expanded'), 'false')
      if (process.env.ASSISTANT_SHOTS) {
        await excludeRow.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-screening-collapsed-${width}.png`, animations: 'disabled' })
      }
      await revealTerms.click()
      const terms = excludeRow.getByTestId('assistant-whole-value')
      await terms.waitFor()
      assert.equal(await terms.innerText(), EXCLUDE_TERMS.join(', '))
      assert.ok((await terms.innerText()).endsWith(EXCLUDE_TERMS.at(-1)))
      assert.equal(await terms.locator('*').count(), 0)
      const termsBox = await terms.boundingBox(), screeningBox = await screeningCards.nth(1).boundingBox()
      assert.ok(termsBox && screeningBox && termsBox.x >= screeningBox.x - 1 && termsBox.x + termsBox.width <= screeningBox.x + screeningBox.width + 1,
        'the whole list stays inside its card')
      assert.equal(await excludeRow.getByRole('button', { name: 'Hide all values', exact: true }).getAttribute('aria-expanded'), 'true')
      if (process.env.ASSISTANT_SHOTS) {
        await terms.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-screening-expanded-${width}.png`, animations: 'disabled' })
      }
      // Reader appearance: one line per setting, in the Reader panel's own words, with what the model received.
      const appearanceCards = dialog.getByRole('region', { name: 'Reader appearance', exact: true })
      assert.equal(await appearanceCards.count(), 3)
      const appearanceCard = appearanceCards.nth(0)
      assert.deepEqual(await appearanceCard.locator('dl > div').allInnerTexts(), ['Text size · Auto', 'Line spacing · Relaxed',
        'Column width · Medium', 'Typeface · Serif', 'Page colour · Sepia'])
      assert.equal(await appearanceCard.getByTestId('assistant-model-delivery').innerText(), 'Given to the model in full (1).')
      // The rows are the settings this page read, and the delivery note is of the turn's last read of them — so a
      // setting changed since a successful read, or one withheld then, is not taken for what the model got. Only this card says so.
      const appearanceScope = 'These are your settings as read when this page of messages was last loaded, so they can differ from what the assistant read. The note below covers only the assistant’s last read of these settings in this turn — whether the model got them then. A change you made afterwards reaches the model only if the assistant reads them again.'
      assert.equal(await appearanceCard.getByTestId('assistant-reader-appearance-scope').innerText(), appearanceScope)
      assert.deepEqual(await appearanceCards.nth(1).locator('dl > div').allInnerTexts(), ['Text size · 20px', 'Line spacing · Compact',
        'Column width · Narrow', 'Typeface · Sans', 'Page colour · Dark'])
      assert.equal(await appearanceCards.nth(1).getByTestId('assistant-reader-appearance-scope').innerText(), appearanceScope)
      assert.equal(await appearanceCards.nth(1).getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: model egress is off for that Space.')
      // With no receipt, the card says only that the settings are current, and names no note below.
      assert.deepEqual(await appearanceCards.nth(2).locator('dl > div').allInnerTexts(), ['Text size · 16px', 'Line spacing · Normal',
        'Column width · Full width', 'Typeface · Sans', 'Page colour · Match app'])
      assert.equal(await appearanceCards.nth(2).getByTestId('assistant-reader-appearance-scope').innerText(),
        'These are your settings as read when this page of messages was last loaded.')
      assert.equal(await appearanceCards.nth(2).getByTestId('assistant-model-delivery').count(), 0)
      assert.equal(await dialog.getByTestId('assistant-reader-appearance-scope').count(), 3)
      assert.equal(await dialog.getByRole('region', { name: 'Personal settings', exact: true }).getByText(/current settings/).count(), 0)
      const appearanceBox = await appearanceCard.boundingBox(), dialogBox = await dialog.boundingBox()
      assert.ok(appearanceBox && dialogBox && appearanceBox.x >= dialogBox.x && appearanceBox.x + appearanceBox.width <= dialogBox.x + dialogBox.width + 1,
        'the appearance card stays inside the dialog')
      if (process.env.ASSISTANT_SHOTS) {
        await appearanceCard.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-reader-appearance-${width}.png`, animations: 'disabled' })
      }
      // The WeChat connection: its status as the Connectors page words it, said to be current, with that turn's receipt.
      const wechatCards = dialog.getByRole('region', { name: 'WeChat connection', exact: true })
      assert.equal(await wechatCards.count(), 2)
      const wechatCard = wechatCards.nth(0)
      assert.deepEqual(await wechatCard.locator('dl > div').allInnerTexts(), ['WeChat · Scan confirmed. Waiting for a message from WeChat.'])
      assert.equal(await wechatCard.getByTestId('assistant-wechat-connector-scope').innerText(), 'This is your WeChat connection status as read when this page of messages was last loaded, so it can differ from what the assistant read. The note below covers only the assistant’s last read of this status in this turn — whether the model got it then. A change since then reaches the model only if the assistant reads it again.')
      assert.equal(await wechatCard.getByTestId('assistant-model-delivery').innerText(), 'Given to the model in full (1).')
      // With no receipt: current, and no note below named.
      assert.deepEqual(await wechatCards.nth(1).locator('dl > div').allInnerTexts(), ['WeChat · Connected'])
      assert.equal(await wechatCards.nth(1).getByTestId('assistant-wechat-connector-scope').innerText(),
        'This is your WeChat connection status as read when this page of messages was last loaded.')
      assert.equal(await wechatCards.nth(1).getByTestId('assistant-model-delivery').count(), 0)
      const wechatBox = await wechatCard.boundingBox()
      assert.ok(wechatBox && wechatBox.x >= dialogBox.x && wechatBox.x + wechatBox.width <= dialogBox.x + dialogBox.width + 1, 'the WeChat card stays inside the dialog')
      if (process.env.ASSISTANT_SHOTS) {
        await wechatCard.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-wechat-connector-${width}.png`, animations: 'disabled' })
      }
      // The Reading setting: on, off (withheld from the model, still shown to the person), and no result.
      const readingCards = dialog.getByRole('region', { name: 'Reading settings', exact: true })
      assert.equal(await readingCards.count(), 3)
      const settingText = 'Show this project’s recommendations in My reading · '
      assert.equal(await readingCards.nth(0).getByTestId('assistant-entry-setting').innerText(), `${settingText}On`)
      assert.equal(await readingCards.nth(0).getByText('No results available.').count(), 0)
      assert.equal(await readingCards.nth(1).getByTestId('assistant-entry-setting').innerText(), `${settingText}Off`)
      assert.equal(await readingCards.nth(1).getByText('No results available.').count(), 0)
      await readingCards.nth(1).getByText('Shown to you only, not given to the model: model egress is off for that Space.', { exact: true }).waitFor()
      assert.equal(await readingCards.nth(2).getByTestId('assistant-entry-setting').count(), 0)
      await readingCards.nth(2).getByText('No results available.', { exact: true }).waitFor()
      // Source links: each by its kind and what the read gives of it, never "no results" while a row is shown.
      const linkCards = dialog.getByRole('region', { name: 'Where this person or organization was recorded from', exact: true })
      assert.equal(await linkCards.count(), 3)
      const linkRows = linkCards.nth(0).getByRole('listitem')
      assert.equal(await linkRows.count(), 3)
      assert.deepEqual((await linkRows.allInnerTexts()).slice(0, 2),
        ['External link · https://example.org/ada-lovelace', 'Activity record · activity-met-ada · Met at the analytical engine demo'])
      assert.equal(await linkCards.nth(0).getByText('No results available.').count(), 0)
      await linkCards.nth(0).getByText('Given to the model in full (3).', { exact: true }).waitFor()
      // The long reference: its line shortened, the whole value hidden until asked for, then shown as plain text — the
      // short ones carry no control.
      const longRow = linkRows.nth(2)
      const shown = (await longRow.innerText()).split('\n')[0]
      assert.equal(shown, `External link · ${LONG_REFERENCE.slice(0, 120)}… · Archive <b>scan</b>`)
      assert.equal(await linkRows.nth(0).getByRole('button').count(), 0)
      assert.equal(await longRow.getByTestId('assistant-whole-value').count(), 0)
      const reveal = longRow.getByRole('button', { name: 'Show the full reference', exact: true })
      assert.equal(await reveal.getAttribute('aria-expanded'), 'false')
      if (process.env.ASSISTANT_SHOTS) {
        await longRow.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-source-links-collapsed-${width}.png`, animations: 'disabled' })
      }
      await reveal.click()
      const whole = longRow.getByTestId('assistant-whole-value')
      await whole.waitFor()
      assert.equal(await whole.innerText(), LONG_REFERENCE)
      assert.equal(await whole.locator('*').count(), 0)
      const wholeBox = await whole.boundingBox(), linkCardBox = await linkCards.nth(0).boundingBox()
      assert.ok(wholeBox && linkCardBox && wholeBox.x >= linkCardBox.x - 1 && wholeBox.x + wholeBox.width <= linkCardBox.x + linkCardBox.width + 1,
        'the whole reference stays inside its card')
      assert.equal(await longRow.getByRole('button', { name: 'Hide the full reference', exact: true }).getAttribute('aria-expanded'), 'true')
      // The note and the reference stay plain text.
      assert.equal(await longRow.locator('b').count(), 0)
      assert.deepEqual(await linkCards.nth(1).getByRole('listitem').allInnerTexts(), ['Activity record · activity-quiet-call'])
      assert.equal(await linkCards.nth(1).getByRole('button').count(), 0)
      assert.equal(await linkCards.nth(1).getByText('No results available.').count(), 0)
      assert.equal(await linkCards.nth(2).getByRole('listitem').count(), 0)
      await linkCards.nth(2).getByText('No results available.', { exact: true }).waitFor()
      // The card lists 20 rows and says how many more the page holds.
      assert.equal(await dialog.getByText('Chore 20', { exact: true }).count(), 0)
      // A catalog carries no person content, so it adds no card.
      assert.equal(await dialog.getByText('Catalog text never shown').count(), 0)
      // A Run is named by its type and status: its output stays off the card's lines.
      assert.equal(await dialog.getByText('Run output text').count(), 0)
      assert.equal(await project.getAttribute('href'), '/spaces/team-space/projects/example-project')
      if (process.env.ASSISTANT_SHOTS) {
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-project-list-${width}.png`, animations: 'disabled' })
        await dialog.getByText('Not available: Task not found', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-entry-read-${width}.png`, animations: 'disabled' })
        await dialog.getByText('Draft launch copy · in_progress', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-object-cards-${width}.png`, animations: 'disabled' })
        await dialog.getByText('Round 1 closed: its summary is not visible to you', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-closeouts-${width}.png`, animations: 'disabled' })
        await dialog.getByText('Launch checklist', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-task-links-${width}.png`, animations: 'disabled' })
        await dialog.getByText('Drafted the press note', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-task-progress-${width}.png`, animations: 'disabled' })
        await dialog.getByText('planning · running', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-runs-${width}.png`, animations: 'disabled' })
        await dialog.getByText('Kitchen renovation · active', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-room-detail-${width}.png`, animations: 'disabled' })
        await dialog.getByText('Score 0.8 · Recommends accepting', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-evaluation-${width}.png`, animations: 'disabled' })
        await readingCards.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-reading-setting-${width}.png`, animations: 'disabled' })
        await dialog.getByRole('region', { name: 'Project folders', exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-project-folders-${width}.png`, animations: 'disabled' })
        await dialog.getByRole('region', { name: 'Knowledge review', exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-knowledge-review-${width}.png`, animations: 'disabled' })
        await dialog.getByRole('region', { name: 'Screening criteria', exact: true }).nth(0).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-screening-criteria-${width}.png`, animations: 'disabled' })
        await linkCards.nth(0).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-source-links-${width}.png`, animations: 'disabled' })
        await linkCards.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-source-links-summary-${width}.png`, animations: 'disabled' })
        await linkCards.nth(2).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-source-links-empty-${width}.png`, animations: 'disabled' })
        await dialog.getByText('Shown to you only, not given to the model: it is outside the Spaces the assistant may share.', { exact: true }).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-summary-delivery-${width}.png`, animations: 'disabled' })
      }
      // Two cards whose selectors are stored alike (both redacted) stay two cards by the server's display identity:
      // refreshed, reordered and shrunk, each shows its own latest delivery and none is left behind with a stale count.
      const requestMessage = messages.find(message => message.id === 'project-request')
      const baseReads = requestMessage.account_reads
      const unkept = "This read's selector was not kept; ask again to see it now."
      const redactedCard = (cardId, count) => ({ kind: 'entry', read: 'relations.people.list', space_id: 'team-space',
        query: { q: '[REDACTED_SECRET]' }, error: { status: 410, detail: unkept }, card_id: cardId,
        model_delivery: { delivered: true, count, withheld: 0 } })
      const peopleDeliveries = expected => browserPage.waitForFunction(expected => JSON.stringify(
        [...document.querySelectorAll('[role="dialog"] section[aria-label="People"]')].map(section =>
          section.querySelector('[data-testid="assistant-model-delivery"]')?.textContent ?? '')) === JSON.stringify(expected), expected)
      const full = count => `Given to the model in full (${count}).`
      requestMessage.account_reads = [...baseReads, redactedCard('receipt-volunteer', 2), redactedCard('receipt-organizer', 1)]
      await peopleDeliveries([full(2), full(1)])
      assert.equal(await dialog.getByText(`Not available: ${unkept}`, { exact: true }).count(), 2)
      if (process.env.ASSISTANT_SHOTS) {
        await dialog.getByRole('region', { name: 'People', exact: true }).last().scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-redacted-cards-${width}.png`, animations: 'disabled' })
      }
      requestMessage.account_reads = [...baseReads, redactedCard('receipt-organizer', 4), redactedCard('receipt-volunteer', 3)]
      await peopleDeliveries([full(4), full(3)])
      requestMessage.account_reads = [...baseReads, redactedCard('receipt-volunteer', 5)]
      await peopleDeliveries([full(5)])
      assert.equal(await dialog.getByText(`Not available: ${unkept}`, { exact: true }).count(), 1)
      // A Folder list's note counts the model's own page, never the rows the card lists: a card listing one Folder while the
      // model's page gave it one other; the whole read withheld; the model's page partly given, all withheld, or empty —
      // each beside a card of the person's own page, with a page size its counts fit (a Folder page withholds only rows
      // of its own window). A query the model was given only the error of says so, never "empty".
      const folderDeliveries = expected => browserPage.waitForFunction(expected => JSON.stringify(
        [...document.querySelectorAll('[role="dialog"] section[aria-label="Project folders"]')].map(section =>
          section.querySelector('[data-testid="assistant-model-delivery"]')?.textContent ?? '')) === JSON.stringify(expected), expected)
      const folderRow = (id, name) => ({ id, project_id: 'example-project', name, description: null, kind: 'docs', is_primary: false, repo_url: null, status: 'active' })
      const folderCard = (cardId, items, delivery, { limit = 1, offset = 1, total = 2 } = {}) => ({ kind: 'entry', read: 'projects.folders',
        space_id: 'team-space', params: { projectId: 'example-project' }, query: { limit: String(limit), offset: String(offset) },
        card_id: cardId, result: { items, total, limit, offset }, model_delivery: delivery })
      // A Notes list card re-reads the person's own page (here its first Note of four) while the receipt counts the
      // model's own page, holding only Notes it may receive: three passed over before the one given, or a run passed
      // over with none given. The note speaks of that page, never of the Notes listed here.
      const noteCard = (cardId, items, delivery) => ({ kind: 'entry', read: 'notes.list', space_id: 'team-space', query: { q: 'Venue', limit: '1' },
        card_id: cardId, result: { items, total: 4, limit: 1, offset: 0 }, model_delivery: delivery })
      const noteRow = (id, title) => ({ id, title, status: 'active', excerpt: null, updated_at: '2026-12-01T10:00:00Z' })
      const notesPage = 'The model’s own read of this list, from its first 800 Notes, holds only Notes it may receive, which can differ from those listed here. '
      // A page the model once read on to by the cursor its first page gave it (before Notes became one first batch): the
      // card shows no rows (that page was the model's, and the browser's first page is not it). It says the model read on
      // only when the receipt delivered that page; a refused or withheld request says only that it asked.
      const continuedNoteCard = (cardId, delivery) => ({ kind: 'entry', read: 'notes.list', space_id: 'team-space',
        query: { q: 'Venue', limit: '1', cursor: `mpc1.${'0'.repeat(152)}` }, card_id: cardId, model_page: 'continued', model_delivery: delivery })
      // Each says only what was asked and what the receipt proves: never a previous page, nor the list's first 800 Notes.
      const continuedNotes = 'The model asked to read on in this list with a cursor, and its receipt says it was given a result (below). That result is not kept, and nothing is read again here.'
      const askedNotes = 'The model asked to read on in this list with a cursor. The note below says what its receipt records; nothing is shown or read again here.'
      const refusedQuery = 'limit must be between 1 and 200'
      const refusedNote = 'When the model ran this query, it was given only the query’s error — no results.'
      const unrecordedNote = 'The model was given no results for this query. This older record does not say whether it got an empty result or only the query’s error.'
      // Receipts recorded before they told an empty page from a refusal (no rows, neither mark): a Folder list, a Folder
      // detail readable on the card's re-read now and a Task refused now — none claims either, whatever the card shows.
      // And a Knowledge review whose model count left out the results of two Knowledge items, its counts re-read now
      // (a Candidate has arrived since): the note explains only what the model was given then, never that the counts
      // shown now match it.
      const receiptCards = [
        folderCard('folders-unrecorded', [], { delivered: true, count: 0, withheld: 0 }, { offset: 3 }),
        { kind: 'entry', read: 'projects.folder', space_id: 'team-space', params: { projectId: 'example-project', folderId: 'f10' },
          card_id: 'folder-unrecorded-readable', result: folderRow('f10', 'Archive'), model_delivery: { delivered: true, count: 0, withheld: 0 } },
        { kind: 'entry', read: 'tasks.get', space_id: 'team-space', params: { taskId: 'unrecorded' }, card_id: 'task-unrecorded',
          error: { status: 404, detail: 'Task not found' }, model_delivery: { delivered: true, count: 0, withheld: 0 } },
        { kind: 'entry', read: 'knowledge.candidates.review_summary', space_id: 'team-space', params: { projectId: 'second-project' },
          card_id: 'review-partial', result: { pending: 2, promotion: 1, revalidation: 1, no_impact: 5,
            summary: '2 Knowledge changes need review: 1 updates and 1 new promotions. 5 revalidation results needed no review.' },
          model_delivery: { delivered: true, count: 1, withheld: 2, withheld_reason: 'source_not_released' } },
      ]
      const partialReviewNote = 'When this was read for the model, its count of revalidation results needing no review left out those of 2 Knowledge items it could not be given: its Source does not allow the assistant or its model to use it.'
      requestMessage.account_reads = [...baseReads,
        folderCard('folders-other-page', [folderRow('f3', 'Field notes')], { delivered: true, count: 1, withheld: 0 }),
        folderCard('folders-withheld', [folderRow('f4', 'Budget')], { delivered: false, reason: 'source_not_disclosed' }),
        folderCard('folders-partial', [folderRow('f5', 'Receipts'), folderRow('f7', 'Ledger')],
          { delivered: true, count: 1, withheld: 1, withheld_reason: 'source_not_released' }, { limit: 2, offset: 0, total: 3 }),
        folderCard('folders-all-withheld', [folderRow('f6', 'Invoices')], { delivered: true, count: 0, withheld: 1, withheld_reason: 'source_not_released' }),
        folderCard('folders-empty', [], { delivered: true, count: 0, withheld: 0, empty: true }, { offset: 2 }),
        noteCard('notes-partial', [noteRow('n1', 'Venue quote')], { delivered: true, count: 1, withheld: 3, withheld_reason: 'source_not_released' }),
        noteCard('notes-passed-over', [noteRow('n1', 'Venue quote')], { delivered: true, count: 0, withheld: 799, withheld_reason: 'source_not_released' }),
        continuedNoteCard('notes-continued', { delivered: true, count: 1, withheld: 2, withheld_reason: 'source_not_released' }),
        continuedNoteCard('notes-continued-given', { delivered: true, count: 1, withheld: 0 }),
        continuedNoteCard('notes-continue-refused', { delivered: true, count: 0, withheld: 0, refused: true }),
        continuedNoteCard('notes-continue-withheld', { delivered: false, reason: 'source_not_disclosed' }),
        // An older zero receipt that cannot tell an empty page from the query's error keeps the neutral title; one marked
        // empty was given a result, and its note says it was empty.
        continuedNoteCard('notes-continue-unrecorded', { delivered: true, count: 0, withheld: 0 }),
        continuedNoteCard('notes-continued-empty', { delivered: true, count: 0, withheld: 0, empty: true }),
        // The query's own refusal, given to the model as it is on the card: not an empty page.
        { kind: 'entry', read: 'projects.folders', space_id: 'team-space', params: { projectId: 'example-project' }, query: { limit: '0' },
          card_id: 'folders-refused', error: { status: 422, detail: refusedQuery }, model_delivery: { delivered: true, count: 0, withheld: 0, refused: true } },
        // A Folder the person could not read when the model asked (refused), readable on the card's re-read now; and one
        // given then, gone now: each note says what the model was given at the time, whatever the card shows.
        { kind: 'entry', read: 'projects.folder', space_id: 'team-space', params: { projectId: 'example-project', folderId: 'f8' },
          card_id: 'folder-now-readable', result: folderRow('f8', 'Seating plan'), model_delivery: { delivered: true, count: 0, withheld: 0, refused: true } },
        { kind: 'entry', read: 'projects.folder', space_id: 'team-space', params: { projectId: 'example-project', folderId: 'f9' },
          card_id: 'folder-now-gone', error: { status: 404, detail: 'Project Folder not found' }, model_delivery: { delivered: true, count: 1, withheld: 0 } },
        ...receiptCards,
        // Another list read on by the opaque `page_token` its first page gave the model: the card counts rows from the
        // continued page's own receipt, never the browser's re-read first page (whose rows it does not show).
        ...[['tasks-continued', { delivered: true, count: 3, withheld: 2, withheld_reason: 'source_not_released' }],
          ['tasks-continued-given', { delivered: true, count: 4, withheld: 0 }]].map(([cardId, delivery]) => ({ kind: 'entry', read: 'tasks.mine',
          space_id: 'personal-space', query: { limit: '5', page_token: `mpt1.${'0'.repeat(256)}` }, card_id: cardId, model_page: 'continued', model_delivery: delivery })),
        // A continued Plan page whose receipt counts a Plan given as its own record alone: said of the model's page.
        { kind: 'entry', read: 'plans.list', space_id: 'personal-space', query: { limit: '5', page_token: `mpt1.${'1'.repeat(256)}` },
          card_id: 'plans-continued', model_page: 'continued', model_delivery: { delivered: true, count: 2, withheld: 0, narrowed: 1 } }]
      const notReleased = 'its Source does not allow the assistant or its model to use it'
      await folderDeliveries([folderPage(2),
        folderPage(1),
        'Shown to you only, not given to the model: that Space was not disclosed before sending.',
        `${modelPage}1 on its page were not given to it: ${notReleased}. The other 1 were given as identifiers and status only: ${folderFields}`,
        `${modelPage}None of the 1 on its page were given to it: ${notReleased}.`,
        `${modelPage}Its page was empty.`,
        refusedNote, unrecordedNote])
      const noteCards = dialog.getByRole('region', { name: 'Notes', exact: true })
      await noteCards.nth(1).waitFor()
      assert.deepEqual(await Promise.all([0, 1].map(index => noteCards.nth(index).getByTestId('assistant-model-delivery').innerText())), [
        `${notesPage}It was given 1; 3 it passed over were not given to it, nor told of: ${notReleased}.`,
        `${notesPage}What it got was empty: the 799 it passed over were not given to it, nor told of: ${notReleased}.`])
      for (let index = 0; index < 2; index += 1) {
        assert.ok((await noteCards.nth(index).getByRole('listitem').allInnerTexts()).some(line => line.includes('Venue quote')))
        assert.ok(!(await noteCards.nth(index).getByTestId('assistant-model-delivery').innerText()).includes('of these'))
      }
      for (const [index, note] of [[2, `It was given 1; 2 it passed over were not given to it, nor told of: ${notReleased}.`], [3, 'Given to it in full (1).'], [7, 'What it got was empty.']]) {
        assert.equal(await noteCards.nth(index).getByTestId('assistant-model-page-continued').innerText(), continuedNotes)
        assert.equal(await noteCards.nth(index).getByTestId('assistant-model-delivery').innerText(), note)
        assert.equal(await noteCards.nth(index).getByRole('listitem').count(), 0)
        assert.doesNotMatch(await noteCards.nth(index).innerText(), /Venue quote|No results|mpc1|previous page|800/)
      }
      for (const [index, note] of [[4, refusedNote], [5, 'Shown to you only, not given to the model: that Space was not disclosed before sending.'], [6, unrecordedNote]]) {
        assert.equal(await noteCards.nth(index).getByTestId('assistant-model-page-continued').innerText(), askedNotes)
        assert.equal(await noteCards.nth(index).getByTestId('assistant-model-delivery').innerText(), note)
        assert.equal(await noteCards.nth(index).getByRole('listitem').count(), 0)
        assert.doesNotMatch(await noteCards.nth(index).innerText(), /Venue quote|No results|mpc1|previous page|800|was given a result/)
      }
      const folderCards = dialog.getByRole('region', { name: 'Project folders', exact: true })
      for (const [index, names] of [[1, ['Field notes']], [2, ['Budget']], [3, ['Receipts', 'Ledger']], [4, ['Invoices']]]) {
        assert.deepEqual(await folderCards.nth(index).getByRole('listitem').allInnerTexts(), names.map(name => `${name} · active`))
        // The note never points at the card's rows ("of these"): it speaks of the model's page.
        assert.ok(!(await folderCards.nth(index).getByTestId('assistant-model-delivery').innerText()).includes('of these'))
      }
      assert.equal(await folderCards.nth(5).getByText('No results available.', { exact: true }).count(), 1)
      // The refused card shows the query's error once and its note never calls the model's page empty or given.
      assert.equal(await folderCards.nth(6).getByText(`Not available: ${refusedQuery}`, { exact: true }).count(), 1)
      assert.ok(!/empty|Given/.test(await folderCards.nth(6).getByTestId('assistant-model-delivery').innerText()))
      const continuedTasks = dialog.getByRole('region', { name: 'Your tasks', exact: true }).filter({ has: browserPage.getByTestId('assistant-model-page-continued') })
      assert.equal(await continuedTasks.count(), 2)
      for (const [index, note] of [[0, `It was given 3 rows of this list; 2 it passed over were not given to it, nor told of: ${notReleased}.`], [1, 'It was given 4 rows of this list.']]) {
        assert.equal(await continuedTasks.nth(index).getByTestId('assistant-model-page-continued').innerText(), continuedNotes)
        assert.equal(await continuedTasks.nth(index).getByTestId('assistant-model-delivery').innerText(), note)
        assert.equal(await continuedTasks.nth(index).getByRole('listitem').count(), 0)
        assert.doesNotMatch(await continuedTasks.nth(index).innerText(), /Chore|mpt1|previous page/)
      }
      // Its rows given only in part are told of the model's page, never as "of these" rows the card does not show.
      const continuedPlans = dialog.getByRole('region', { name: 'Plans', exact: true })
      assert.equal(await continuedPlans.getByTestId('assistant-model-page-continued').innerText(), continuedNotes)
      assert.equal(await continuedPlans.getByTestId('assistant-model-delivery').innerText(),
        'It was given 2 rows of this list. 1 of them were given to it only as their own record — status, source Task and counts — without name, description or plan content.')
      assert.doesNotMatch(await continuedPlans.innerText(), /of these|in full|shown to you only|mpt1/)
      const detailCards = dialog.getByRole('region', { name: 'Project folder details', exact: true })
      assert.deepEqual(await Promise.all([1, 2].map(index => detailCards.nth(index).getByTestId('assistant-model-delivery').innerText())), [refusedNote,
        'Given to the model as identifiers and status only (1): the folder’s ID, its project’s ID, kind, status and whether it is primary — not its name, description or repository.'])
      assert.equal(await detailCards.nth(2).getByText('Not available: Project Folder not found', { exact: true }).count(), 1)
      // The unrecorded receipts: an empty Folder page, a Folder shown on the card now and a Task refused now each keep the
      // neutral note; the second Knowledge review says what its model count left out.
      assert.equal(await folderCards.nth(7).getByText('No results available.', { exact: true }).count(), 1)
      assert.ok((await detailCards.nth(3).innerText()).includes('Archive'))
      assert.equal(await detailCards.nth(3).getByTestId('assistant-model-delivery').innerText(), unrecordedNote)
      const unrecordedTask = dialog.getByRole('region', { name: 'Task details', exact: true }).filter({ hasText: unrecordedNote })
      assert.equal(await unrecordedTask.getByText('Not available: Task not found', { exact: true }).count(), 1)
      const reviewCards = dialog.getByRole('region', { name: 'Knowledge review', exact: true })
      assert.equal(await reviewCards.count(), 2)
      assert.equal(await reviewCards.nth(1).getByTestId('assistant-model-delivery').innerText(), partialReviewNote)
      assert.deepEqual(await reviewCards.nth(1).getByRole('listitem').allInnerTexts(), ['Knowledge changes awaiting review: 2',
        'Of these, new Knowledge items: 1', 'Of these, updates to existing Knowledge: 1', 'Revalidation results needing no review: 5'])
      assert.doesNotMatch(await reviewCards.nth(1).innerText(), /other counts|as shown/i)
      for (const [cards, count] of [[folderCards, 8], [detailCards, 4], [unrecordedTask, 1], [reviewCards, 2], [noteCards, 8]]) for (let index = 0; index < count; index += 1) {
        const box = await cards.nth(index).boundingBox()
        const note = await cards.nth(index).getByTestId('assistant-model-delivery').boundingBox()
        assert.ok(note.x >= box.x && note.x + note.width <= box.x + box.width + 1, `Folder card ${index} note stays inside its card`)
        assert.ok(note.y + note.height <= box.y + box.height + 1, `Folder card ${index} note ends inside its card`)
      }
      if (process.env.ASSISTANT_SHOTS) {
        await folderCards.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-project-folders-states-${width}.png`, animations: 'disabled' })
        await folderCards.nth(4).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-project-folders-withheld-${width}.png`, animations: 'disabled' })
        await folderCards.nth(6).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-project-folders-refused-${width}.png`, animations: 'disabled' })
        await detailCards.nth(2).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-project-folder-reread-${width}.png`, animations: 'disabled' })
        await detailCards.nth(3).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-receipt-unrecorded-${width}.png`, animations: 'disabled' })
        await reviewCards.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-knowledge-review-partial-${width}.png`, animations: 'disabled' })
        await noteCards.nth(0).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-notes-model-page-${width}.png`, animations: 'disabled' })
        await noteCards.nth(2).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-notes-continued-${width}.png`, animations: 'disabled' })
        await noteCards.nth(6).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-notes-continue-unrecorded-${width}.png`, animations: 'disabled' })
      }
      requestMessage.account_reads = baseReads
      await peopleDeliveries([])
      await folderDeliveries([folderPage(2)])
      assert.equal(await dialog.getByText('Reply in progress…').count(), 0)
      await draft.fill('New message')
      await dialog.locator('input[aria-label="Attach text file"]').setInputFiles({
        name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Attached notes'),
      })
      await dialog.getByText(/notes.txt/).waitFor()
      await dialog.getByLabel('Choose images').setInputFiles({
        name: 'example.png', mimeType: 'image/png', buffer: Buffer.from('sample'),
      })
      await dialog.getByRole('img', { name: 'example.png' }).waitFor()
      delayPoll = true
      await dialog.getByRole('button', { name: 'Send', exact: true }).click()
      await dialog.getByRole('alert').waitFor()
      if (width === 390) await browserPage.evaluate(() => {
        delete visualViewport.height
        visualViewport.dispatchEvent(new Event('resize'))
      })
      assert.equal(await dialog.getByRole('textbox', { name: 'Write a message' }).inputValue(), 'New message')
      await stalePollStarted
      await dialog.getByRole('button', { name: 'Send', exact: true }).click()
      // Read the accepted message while a pre-send poll is still held.
      await dialog.getByText('Shared reply', { exact: true }).waitFor()
      // Still unconfirmed when it started, the held poll asks after the lost send by its request id.
      const staleResponse = browserPage.waitForResponse(response => response.url().includes(assistant + '?offset=0'))
      releasePoll()
      await staleResponse
      await dialog.getByRole('textbox', { name: 'Write a message' }).fill('@Ada Next message')
      assert(await dialog.getByRole('button', { name: 'Send', exact: true }).isDisabled())
      await dialog.getByRole('status').getByText('Waiting to start…').waitFor()
      runStatus = 'running'
      await dialog.getByRole('status').getByText('Reply in progress…').waitFor()
      const stop = dialog.getByRole('button', { name: 'Stop', exact: true })
      await stop.waitFor()
      assert.equal(await dialog.locator('a[href*="/runs/"]').count(), 0)
      await stop.click()
      await dialog.getByText('Reply in progress…').waitFor({ state: 'hidden' })
      await dialog.getByText('Shared reply').waitFor()
      assert.deepEqual(attempts[0], attempts[1])
      assert.equal(attempts[0].text, 'New message\n\nnotes.txt\n\nAttached notes')
      assert.equal(attempts[0].input_parts[0].media_id, 'test-image')
      const editor = dialog.getByRole('textbox', { name: 'Write a message' })
      await editor.focus()
      await browserPage.keyboard.press('Alt+Shift+KeyV')
      await dialog.getByRole('button', { name: 'Stop recording and transcribe' }).click()
      await browserPage.waitForFunction(() => document.querySelector('textarea[aria-label="Write a message"]')?.value === '@Ada Next message\n\nVoice transcript')
      assert.equal(attempts.length, 2)
      await dialog.getByText('To Ada', { exact: true }).waitFor()
      await editor.fill('')
      voiceTranscript = '@Ada dictated'
      await editor.focus()
      await browserPage.keyboard.press('Alt+Shift+KeyV')
      await dialog.getByRole('button', { name: 'Stop recording and transcribe' }).click()
      await browserPage.waitForFunction(() => document.querySelector('textarea[aria-label="Write a message"]')?.value === '@Ada dictated')
      await dialog.getByText('To Assistant', { exact: true }).waitFor()
      await editor.fill('')
      voiceTranscript = 'Voice transcript'
      await editor.fill('@Ada Voice draft')
      await editor.evaluate(element => {
        window.voiceDraftSeen = false
        const value = Object.getOwnPropertyDescriptor(element, 'value')
          ?? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
        Object.defineProperty(element, 'value', {
          configurable: true,
          get() { return value.get.call(this) },
          set(next) {
            if (next.includes('Voice transcript')) window.voiceDraftSeen = true
            value.set.call(this, next)
          },
        })
      })
      if (width === 390) {
        await dialog.getByRole('button', { name: 'Switch to hold to talk' }).click()
        const hold = dialog.getByRole('button', { name: 'Hold to talk', exact: true })
        await hold.hover()
        await browserPage.mouse.down()
        await dialog.getByText(/Release to send/).waitFor()
        await browserPage.mouse.up()
      } else {
        await dialog.getByRole('button', { name: 'Record voice and transcribe', exact: true }).click()
        await dialog.getByRole('button', { name: 'Stop recording and send' }).click()
      }
      await dialog.getByText('Reply in progress…').waitFor()
      assert.equal(attempts[2]?.literal, true)
      assert.equal(attempts[2]?.typed_end, '@Ada Voice draft'.length)
      assert.equal(attempts[2]?.participant_revision, undefined)
      assert.equal(attempts[2]?.text, '@Ada Voice draft\n\nVoice transcript')
      assert.equal(await browserPage.evaluate(() => window.voiceDraftSeen), false)
      await dialog.getByRole('button', { name: 'Tasks', exact: true }).click()
      await dialog.getByRole('button', { name: 'Search', exact: true }).click()
      await dialog.getByText('Authorized task').waitFor()
      await dialog.getByRole('button', { name: 'Materials', exact: true }).click()
      await dialog.getByRole('textbox', { name: 'Search your materials' }).fill('revoked')
      await dialog.getByRole('button', { name: 'Search', exact: true }).click()
      await dialog.getByRole('alert').getByText(/This material is unavailable/).waitFor()
      await dialog.getByRole('button', { name: 'Notifications', exact: true }).click()
      await dialog.getByText('Authorized task').waitFor()
      // The Room handoff: the person chooses a Room, a conversation and an Agent, and the panel only links to that Room.
      const sentBefore = attempts.length
      await dialog.getByRole('button', { name: 'Rooms', exact: true }).click()
      await dialog.getByRole('button', { name: 'Room', exact: true }).click()
      await dialog.getByRole('option', { name: 'Thesis Room · Team' }).click()
      await dialog.getByRole('button', { name: 'Agent', exact: true }).click()
      await dialog.getByRole('option', { name: 'Literature Reviewer' }).click()
      await dialog.getByRole('button', { name: 'Conversation', exact: true }).click()
      await dialog.getByRole('option', { name: 'Chapter 2 sources' }).click()
      const openRoom = dialog.getByRole('link', { name: 'Open in Room' })
      assert.equal(await openRoom.getAttribute('href'),
        '/spaces/team-space/projects/thesis-project/rooms?room=thesis-room&conversation=chapter-session&recipient=reviewer-agent')
      assert(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth))
      assert.equal(attempts.length, sentBefore)
      if (process.env.ASSISTANT_SHOTS) {
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-rooms-${width}.png`, animations: 'disabled' })
      }
      await dialog.getByRole('button', { name: 'Chat', exact: true }).click()
      await dialog.getByRole('textbox', { name: 'Write a message' }).fill('Keep this draft')
      await transcript.evaluate(list => { list.scrollTop = 0 })
      const minimize = dialog.getByRole('button', { name: width < 768 ? 'Back' : 'Minimize', exact: true })
      if (width >= 768) {
        await trigger.evaluate(button => button.style.setProperty('--project-content-right-inset', '120px'))
        const target = await trigger.boundingBox()
        assert(target)
        const pauseExit = await browserPage.addStyleTag({
          content: '[data-assistant-panel][data-state="closed"] { animation-play-state: paused !important; }',
        })
        await minimize.click()
        const closing = browserPage.locator('[data-assistant-panel][data-state="closed"]')
        const frames = await closing.evaluate(node => {
          const animation = node.getAnimations().find(entry => entry.animationName === 'assistant-minimize')
          if (!animation) throw new Error('Launcher exit animation missing')
          const duration = animation.effect.getComputedTiming().duration
          return [0, 0.5, 0.99].map(fraction => {
            animation.currentTime = duration * fraction
            const { x, y, width, height } = node.getBoundingClientRect()
            return { x: x + width / 2, y: y + height / 2, width, height }
          })
        })
        assert(frames[0].y < frames[1].y && frames[1].y < frames[2].y)
        assert(frames[0].width > frames[1].width && frames[1].width > frames[2].width)
        assert(Math.abs(frames[2].x - (target.x + target.width / 2)) < 4)
        assert(Math.abs(frames[2].y - (target.y + target.height / 2)) < 4)
        await pauseExit.evaluate(style => style.remove())
        await trigger.evaluate(button => button.style.removeProperty('--project-content-right-inset'))
      } else {
        await minimize.click()
      }
      await dialog.waitFor({ state: 'hidden' })
      await browserPage.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Personal assistant')
      await trigger.click()
      assert.equal(await dialog.getByRole('textbox', { name: 'Write a message' }).inputValue(), 'Keep this draft')
      await expectAtLatest()
      await dialog.getByText('Reply in progress…').waitFor()
      await dialog.getByRole('button', { name: width < 768 ? 'Back' : 'Minimize', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await trigger.getAttribute('aria-describedby'), null)
      busy = false
      messages.push({ id: 'new-while-closed', role: 'assistant', content: 'Reply arrived while closed' })
      await browserPage.waitForFunction(() =>
        document.querySelector('[aria-label="Personal assistant"]')?.getAttribute('aria-describedby') === 'personal-assistant-unread')
      await trigger.click()
      await dialog.getByText('Reply arrived while closed').waitFor()
      // The last turn failed. An ordinary failure states it; a route that never settled says nothing was sent,
      // the conversation is kept and resending continues it.
      const turnStatus = dialog.getByRole('status').filter({ hasText: /last reply|not sent/ })
      const genericFailure = 'The assistant could not finish the last reply.'
      const routeHint = 'The model connection changed while this message was being prepared, so it was not sent. Your conversation is kept; send the message again to continue it.'
      failed = true
      await turnStatus.getByText(genericFailure, { exact: true }).waitFor()
      assert.equal(await dialog.getByText(routeHint).count(), 0)
      assert.equal(await dialog.locator('a[href*="/runs/"]').count(), 0)
      failureCode = 'model_route_unsettled'
      await turnStatus.getByText(routeHint, { exact: true }).waitFor()
      assert.equal(await dialog.getByText(genericFailure).count(), 0)
      assert.equal(await dialog.getByRole('button', { name: 'Stop', exact: true }).count(), 0)
      if (process.env.ASSISTANT_SHOTS) {
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-route-unsettled-${width}.png`, animations: 'disabled' })
      }
      // Sending the failed turn's message again is a new request, never a replay of the accepted one.
      await dialog.getByRole('textbox', { name: 'Write a message' }).fill(attempts[2].text)
      await dialog.getByRole('button', { name: 'Send', exact: true }).click()
      await dialog.getByText('Reply in progress…').waitFor()
      assert.equal(attempts.length, 4)
      assert.equal(attempts[3].text, attempts[2].text)
      assert.match(attempts[3].request_id, /^[0-9a-f-]{36}$/)
      assert.equal(new Set(attempts.map(attempt => attempt.request_id)).size, 3)
      assert.notEqual(attempts[3].request_id, attempts[2].request_id)
      assert.equal(await dialog.getByText(routeHint).count(), 0)
      failed = false
      failureCode = null
      busy = false
      await dialog.getByText('Reply in progress…').waitFor({ state: 'hidden' })

      // A send whose response is lost while an unrelated turn shows as failed: the read is asked about this send, says
      // nothing of it (its receipt is unknown), and resending keeps the same request id, so a retry stays idempotent.
      failed = true
      await turnStatus.getByText(genericFailure, { exact: true }).waitFor()
      const composer = dialog.getByRole('textbox', { name: 'Write a message' })
      await composer.fill('Book the venue')
      lose = 'unknown'
      const earlier = new Set(attempts.map(attempt => attempt.request_id))
      const askedUnknown = browserPage.waitForResponse(response => {
        const asked = new URL(response.url()).searchParams.get('request_id')
        return !!asked && !earlier.has(asked)
      })
      await dialog.getByRole('button', { name: 'Send', exact: true }).click()
      await dialog.getByRole('alert').waitFor()
      const unknownId = attempts.at(-1).request_id
      assert.equal(new URL((await askedUnknown).url()).searchParams.get('request_id'), unknownId)
      assert.equal(await composer.inputValue(), 'Book the venue')
      // The retry is lost too, but this time it had queued a turn whose route never settled.
      lose = 'failed'
      const askedFailed = browserPage.waitForResponse(response => response.url().includes(`request_id=${unknownId}`)
        && requestOutcomes.has(unknownId))
      await dialog.getByRole('button', { name: 'Send', exact: true }).click()
      assert.equal(attempts.at(-1).request_id, unknownId)
      assert.deepEqual(attempts.at(-1), attempts.at(-2))
      // The read confirms that this request's own turn failed: resending the same message is a new request.
      assert.deepEqual((await (await askedFailed).json()).request, { request_id: unknownId, failed: true })
      await turnStatus.getByText(routeHint, { exact: true }).waitFor()
      const before = attempts.length
      await dialog.getByRole('button', { name: 'Send', exact: true }).click()
      await dialog.getByText('Reply in progress…').waitFor()
      assert.equal(attempts.length, before + 1)
      assert.equal(attempts.at(-1).text, 'Book the venue')
      assert.notEqual(attempts.at(-1).request_id, unknownId)
      assert.match(attempts.at(-1).request_id, /^[0-9a-f-]{36}$/)
      failed = false
      failureCode = null
      busy = false
      await dialog.getByText('Reply in progress…').waitFor({ state: 'hidden' })
      if (width >= 768) {
        await browserPage.emulateMedia({ reducedMotion: 'reduce' })
        // If an exit animation still wins the CSS cascade, it will stay paused
        // and the following assertion that the dialog closes will fail.
        await browserPage.addStyleTag({
          content: '[data-assistant-panel][data-state="closed"] { animation-play-state: paused !important; }',
        })
      }
      await dialog.getByRole('button', { name: width < 768 ? 'Back' : 'Minimize', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      const checked = browserPage.waitForResponse(response => response.url().endsWith(assistant + '/latest-reply'))
      await checked
      assert.equal(await trigger.getAttribute('aria-describedby'), null)

      // The same receipts in Chinese after a reload: a refused query, an explicitly empty page, the unrecorded zero
      // receipts (a Folder list, a Folder readable now, a Task refused now), and both Knowledge review cards.
      requestMessage.account_reads = [...baseReads,
        folderCard('folders-empty', [], { delivered: true, count: 0, withheld: 0, empty: true }, { offset: 2 }),
        { kind: 'entry', read: 'projects.folders', space_id: 'team-space', params: { projectId: 'example-project' }, query: { limit: '0' },
          card_id: 'folders-refused', error: { status: 422, detail: refusedQuery }, model_delivery: { delivered: true, count: 0, withheld: 0, refused: true } },
        noteCard('notes-partial', [noteRow('n1', 'Venue quote')], { delivered: true, count: 1, withheld: 3, withheld_reason: 'source_not_released' }),
        continuedNoteCard('notes-continued', { delivered: true, count: 1, withheld: 2, withheld_reason: 'source_not_released' }),
        continuedNoteCard('notes-continue-refused', { delivered: true, count: 0, withheld: 0, refused: true }),
        continuedNoteCard('notes-continue-unrecorded', { delivered: true, count: 0, withheld: 0 }),
        continuedNoteCard('notes-continued-empty', { delivered: true, count: 0, withheld: 0, empty: true }),
        ...receiptCards]
      await browserPage.evaluate(() => localStorage.setItem('rainver:locale', 'zh-CN'))
      await browserPage.reload()
      await browserPage.getByRole('button', { name: '个人助理', exact: true }).click()
      const zhDialog = browserPage.getByRole('dialog', { name: '个人助理' })
      const zhUnrecorded = '助理模型未从此查询收到任何结果。此旧记录未说明当时是空结果还是只有查询错误。'
      const zhFolders = zhDialog.getByRole('region', { name: '项目文件夹', exact: true })
      await zhFolders.nth(3).waitFor()
      assert.deepEqual(await Promise.all([1, 2, 3].map(index => zhFolders.nth(index).getByTestId('assistant-model-delivery').innerText())), [
        '助理模型按自己的分页读取此列表（主文件夹优先，再按 ID），所得文件夹可能与此处列出的不同。模型页为空。',
        '助理模型执行此查询时只收到了查询错误，未收到任何结果。', zhUnrecorded])
      const zhNotes = zhDialog.getByRole('region', { name: '笔记', exact: true })
      assert.equal(await zhNotes.nth(0).getByTestId('assistant-model-delivery').innerText(),
        '助理模型从此列表的前 800 条笔记中自行读取，所得只有它可以接收的笔记，可能与此处列出的不同。1 项交给了助理模型；它跳过的 3 项未交给它，也未告知它：其来源不允许助理或其模型使用。')
      assert.equal(await zhNotes.nth(1).getByTestId('assistant-model-page-continued').innerText(),
        '助理模型曾带游标请求继续读取此列表，回执表明它得到了结果（见下方说明）。该结果不保存，此处也不重新读取。')
      assert.equal(await zhNotes.nth(1).getByTestId('assistant-model-delivery').innerText(),
        '1 项交给了助理模型；它跳过的 2 项未交给它，也未告知它：其来源不允许助理或其模型使用。')
      assert.equal(await zhNotes.nth(1).getByRole('listitem').count(), 0)
      // A refused request to read on says only that the model asked, and the note that it got only the error.
      assert.equal(await zhNotes.nth(2).getByTestId('assistant-model-page-continued').innerText(),
        '助理模型曾带游标请求继续读取此列表。它的回执记录见下方说明；此处不显示结果，也不重新读取。')
      assert.equal(await zhNotes.nth(2).getByTestId('assistant-model-delivery').innerText(), '助理模型执行此查询时只收到了查询错误，未收到任何结果。')
      // An older zero receipt with neither mark keeps the neutral title and says only that no result was given; one
      // marked empty says it was given a result, which was empty.
      assert.equal(await zhNotes.nth(3).getByTestId('assistant-model-page-continued').innerText(),
        '助理模型曾带游标请求继续读取此列表。它的回执记录见下方说明；此处不显示结果，也不重新读取。')
      assert.equal(await zhNotes.nth(3).getByTestId('assistant-model-delivery').innerText(), zhUnrecorded)
      assert.doesNotMatch(await zhNotes.nth(3).innerText(), /得到了结果/)
      assert.equal(await zhNotes.nth(4).getByTestId('assistant-model-page-continued').innerText(),
        '助理模型曾带游标请求继续读取此列表，回执表明它得到了结果（见下方说明）。该结果不保存，此处也不重新读取。')
      assert.equal(await zhNotes.nth(4).getByTestId('assistant-model-delivery').innerText(), '所得为空。')
      if (process.env.ASSISTANT_SHOTS) {
        await zhNotes.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-notes-model-page-zh-${width}.png`, animations: 'disabled' })
      }
      const zhDetail = zhDialog.getByRole('region', { name: '项目文件夹详情', exact: true }).filter({ hasText: 'Archive' })
      assert.equal(await zhDetail.getByTestId('assistant-model-delivery').innerText(), zhUnrecorded)
      assert.equal(await zhDialog.getByRole('region', { name: '任务详情', exact: true }).filter({ hasText: zhUnrecorded }).count(), 1)
      const zhReviews = zhDialog.getByRole('region', { name: '知识审阅', exact: true })
      assert.deepEqual(await zhReviews.nth(0).getByRole('listitem').allInnerTexts(), ['待审阅的知识变更 3 项', '其中新知识条目 1 项',
        '其中已有知识的更新 2 项', '无需审阅的复核结果 4 条'])
      assert.equal(await zhReviews.nth(1).getByTestId('assistant-model-delivery').innerText(),
        '当时交给助理模型的“无需审阅的复核结果”计数不含 2 个当时不能交给它的知识条目的结果：其来源不允许助理或其模型使用。')
      assert.deepEqual(await zhReviews.nth(1).getByRole('listitem').allInnerTexts(), ['待审阅的知识变更 2 项', '其中新知识条目 1 项',
        '其中已有知识的更新 1 项', '无需审阅的复核结果 5 条'])
      assert.doesNotMatch(await zhReviews.nth(1).innerText(), /其余计数|与此处一致/)
      const zhAppearance = zhDialog.getByRole('region', { name: '阅读器外观', exact: true })
      assert.deepEqual(await Promise.all([0, 1, 2].map(index => zhAppearance.nth(index).getByTestId('assistant-reader-appearance-scope').innerText())), [
        ...Array(2).fill('以上是最近一次加载这一页消息时读取的你的设置，可能与助手读取时不同。下方说明只对应助手这一轮最后一次读取此项，即那次模型是否得到这些设置；之后的修改只有在助手再次读取时才可能交给模型。'),
        '以上是最近一次加载这一页消息时读取的你的设置。'])
      const zhWechats = zhDialog.getByRole('region', { name: '微信连接', exact: true })
      const zhWechat = zhWechats.nth(0)
      assert.deepEqual(await zhWechat.locator('dl > div').allInnerTexts(), ['微信 · 已确认扫码，等待微信消息。'])
      assert.equal(await zhWechat.getByTestId('assistant-wechat-connector-scope').innerText(),
        '以上是最近一次加载这一页消息时读取的你的微信连接状态，可能与助手读取时不同。下方说明只对应助手这一轮最后一次读取此项，即那次模型是否得到这一状态；之后的变化只有在助手再次读取时才可能交给模型。')
      assert.equal(await zhWechats.nth(1).getByTestId('assistant-wechat-connector-scope').innerText(), '以上是最近一次加载这一页消息时读取的你的微信连接状态。')
      const zhVoices = zhDialog.getByRole('region', { name: '语音转写', exact: true })
      assert.deepEqual(await Promise.all([0, 1, 2].map(index => zhVoices.nth(index).getByTestId('assistant-entry-setting').innerText())),
        ['对话中的语音输入 · 已关闭', '对话中的语音输入 · 已关闭', '对话中的语音输入 · 已开启'])
      assert.deepEqual(await Promise.all([0, 1, 2].map(index => zhVoices.nth(index).getByTestId('assistant-entry-setting-scope').innerText())), [
        ...Array(2).fill('以上是最近一次加载这一页消息时读取的语音转写开关，可能与助手读取时不同。下方说明只对应助手这一轮最后一次读取此项，即那次模型是否得到这一开关；之后的变化只有在助手再次读取时才可能交给模型。'),
        '以上是最近一次加载这一页消息时读取的语音转写开关。'])
      assert.equal(await zhVoices.nth(2).getByTestId('assistant-model-delivery').count(), 0)
      const zhRoomConversations = zhDialog.getByRole('region', { name: 'Room 对话', exact: true })
      assert.deepEqual(await Promise.all([0, 1].map(index => zhRoomConversations.nth(index).getByTestId('assistant-model-delivery').innerText())), [
        '助理模型按自己的分页读取此列表（按创建时间从新到旧），所得对话可能与此处列出的不同。模型页中 1 项仅以对话自身记录交给助理模型：对话 ID、所属 Room 与项目、创建时间，以及还有谁能读取，不含标题、最近更新时间、消息或对话总数。',
        '此记录来自此读取的早期版本：记录显示助理模型收到此列表中的 1 项对话，可能与此处列出的不同；记录未说明每项对话交给了模型哪些内容。'])
      const zhRoomMessages = zhDialog.getByRole('region', { name: 'Room 对话消息', exact: true })
      assert.equal(await zhRoomMessages.count(), 3)
      assert.equal(await zhRoomMessages.nth(0).getByTestId('assistant-model-delivery').innerText(),
        '此记录来自此读取的早期版本：记录显示助理模型收到此对话的 1 条消息，另有 1 条已读取但未交给模型：当时该空间不能作为模型来源（如家庭空间）。这些可能与此处列出的消息不同；记录未说明每条消息交给了模型哪些内容，也未说明由谁写成。')
      assert.equal(await zhRoomMessages.nth(1).getByTestId('assistant-model-delivery').innerText(),
        '此记录来自此读取的早期版本：记录显示助理模型收到此对话的 1 条消息，另有 2 条已读取但未交给模型：无法确证内容来源。这些可能与此处列出的消息不同；记录未说明每条消息交给了模型哪些内容，也未说明由谁写成。')
      assert.equal(await zhRoomMessages.nth(2).getByTestId('assistant-model-delivery').innerText(),
        '助理模型只在此对话中由成员写下的消息里自行分页读取，所得可能与此处列出的消息不同：交给模型 2 条，每条含作者、时间和正文。Agent 回复、通知、复制进来的引用、从私人来源分享的内容（如 Gmail 摘要）和附件都不交给模型。 其中 1 条只交了一部分：不含附件，或只是长文中的一段，模型可以接着往下读。')
      for (const card of [zhRoomConversations.nth(0), zhRoomConversations.nth(1), zhRoomMessages.nth(0), zhRoomMessages.nth(1), zhRoomMessages.nth(2)]) {
        await card.scrollIntoViewIfNeeded()
        const box = await card.boundingBox(), outer = await zhDialog.boundingBox()
        assert.ok(box && outer && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1, 'a Room conversation card stays inside the dialog (zh)')
        assert.ok(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'a Room conversation card does not scroll sideways (zh)')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await zhRoomMessages.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-room-cards-zh-${width}.png`, animations: 'disabled' })
      }
      const zhPositions = zhDialog.getByRole('region', { name: '阅读位置', exact: true })
      assert.deepEqual(await zhPositions.getByTestId('assistant-reader-document').allInnerTexts(), [
        ...(width === 1280 ? ['文档：来源条目 · example-item', '文档：来源快照 · other-snapshot'] : ['文档：来源快照 · other-snapshot', '文档：来源条目 · example-item']),
        '文档：来源条目 · team-item'])
      const zhPositionOf = name => zhPositions.filter({ has: browserPage.getByTestId('assistant-reader-document').getByText(name, { exact: true }) })
      const zhPosition = zhPositionOf('文档：来源条目 · example-item')
      assert.deepEqual(await zhPosition.getByRole('listitem').allInnerTexts(), ['当前位置：42% · 最远读到：60%'])
      assert.equal(await zhPosition.getByTestId('assistant-model-delivery').innerText(),
        '仅以进度和时间交给助理模型：本轮读取时你在这份文档中有无阅读位置，有则给出读到的进度及其上报时间，不含所在位置的引文、文中位置或文档版本。上方位置是最近一次加载这一页消息时读取的值，可能与模型拿到的不同。')
      assert.equal(await zhPositionOf('文档：来源快照 · other-snapshot').getByText('你在这份文档中还没有阅读位置。', { exact: true }).count(), 1)
      assert.equal(await zhPositionOf('文档：来源快照 · other-snapshot').getByTestId('assistant-model-delivery').innerText(),
        '这次结果只给你看，未交给助理模型：来源快照或研究报告的正文，以及其中的阅读位置、笔记或批注，一律不交给它。')
      assert.equal(await zhPositionOf('文档：来源条目 · team-item').getByTestId('assistant-model-delivery').innerText(),
        '这次结果只给你看，未交给助理模型：你在文档中的阅读位置、为它保留的笔记和你的批注是你本人的活动，只在你的个人空间中交给助理模型（在其他空间的文档正文可交给模型之前，所做读取中的此类正文也是如此）。')
      const zhReaderDocuments = zhDialog.getByRole('region', { name: '阅读文档', exact: true })
      assert.equal(await zhReaderDocuments.count(), 5)
      for (const given of [zhReaderDocuments.nth(0), zhReaderDocuments.nth(1)]) {
        assert.match(await given.getByTestId('assistant-model-delivery').innerText(),
          /^仅以标题和一段完整字符的纯文本交给助理模型，并注明这段文字的起止位置和所属正文版本；/)
      }
      assert.equal(await zhReaderDocuments.nth(2).getByTestId('assistant-model-delivery').innerText(),
        '这次结果只给你看，未交给助理模型：你在文档中的阅读位置、为它保留的笔记和你的批注是你本人的活动，只在你的个人空间中交给助理模型（在其他空间的文档正文可交给模型之前，所做读取中的此类正文也是如此）。')
      assert.equal(await zhReaderDocuments.nth(3).getByTestId('assistant-model-delivery').innerText(),
        '这次结果只给你看，未交给助理模型：来源快照或研究报告的正文，以及其中的阅读位置、笔记或批注，一律不交给它。')
      for (const card of [zhReaderDocuments.nth(0), zhReaderDocuments.nth(1), zhReaderDocuments.nth(2), zhReaderDocuments.nth(3), zhReaderDocuments.nth(4)]) {
        const box = await card.boundingBox(), outer = await zhDialog.boundingBox()
        assert.ok(box && outer && box.x >= outer.x && box.x + box.width <= outer.x + outer.width + 1, 'a Reader document card stays inside the dialog (zh)')
        assert.ok(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'a Reader document card does not scroll sideways (zh)')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await zhReaderDocuments.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-reader-document-zh-${width}.png`, animations: 'disabled' })
        await zhPosition.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-position-zh-${width}.png`, animations: 'disabled' })
      }
      for (const card of [zhFolders.nth(3), zhDetail, zhReviews.nth(1), zhAppearance.nth(1), zhWechat, zhVoices.nth(1)]) {
        const box = await card.boundingBox()
        const note = await card.getByTestId('assistant-model-delivery').boundingBox()
        assert.ok(note.x >= box.x && note.x + note.width <= box.x + box.width + 1 && note.y + note.height <= box.y + box.height + 1, 'zh note stays inside its card')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await zhFolders.nth(3).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-receipts-zh-${width}.png`, animations: 'disabled' })
        await zhReviews.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-knowledge-review-zh-${width}.png`, animations: 'disabled' })
        await zhAppearance.nth(0).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-reader-appearance-zh-${width}.png`, animations: 'disabled' })
        await zhWechat.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-wechat-connector-zh-${width}.png`, animations: 'disabled' })
        await zhVoices.nth(1).scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-voice-zh-${width}.png`, animations: 'disabled' })
      }

    } finally {
      releasePoll()
      await browserPage.close()
    }
  })
}

// A page of the conversation reads its live-value cards (the voice switch, Reader appearance, WeChat connection) when it is
// loaded: the latest page on each poll, an earlier page once, when "Load earlier messages" fetches it. The cards say so, and
// each keeps its own turn's receipt — so a switch turned Off since shows Off on the latest page and stays as loaded on the
// earlier page, without any re-read of that page.
for (const width of [1280, 390]) {
  test(`personal assistant earlier page keeps the values it loaded at ${width}px`, async () => {
    const browserPage = await browser.newPage({ viewport: { width, height: 740 }, hasTouch: width === 390, serviceWorkers: 'block' })
    browserPage.setDefaultTimeout(8_000)
    let voiceOn = true
    const voice = model_delivery => ({ kind: 'entry', read: 'conversation_inputs.voice', space_id: 'personal-space',
      result: { available: voiceOn }, ...(model_delivery && { model_delivery }) })
    const given = { delivered: true, count: 1, withheld: 0 }
    // As the server pages (50 a page, newest last), each card read when its page is served.
    const turns = {
      'old-turn': () => [voice(given),
        { kind: 'reader_appearance', appearance: { font_size: null, line_height: 'relaxed', width: 'medium', font: 'serif', theme: 'sepia' }, model_delivery: given },
        { kind: 'wechat_connector', status: 'connected', model_delivery: given }],
      'new-turn': () => [voice({ delivered: false, reason: 'model_egress_disabled' }), voice()],
    }
    const all = [
      { id: 'old-turn', role: 'user', content: 'Is voice input on?' },
      { id: 'old-reply', role: 'assistant', content: 'Voice input is on.' },
      ...Array.from({ length: 48 }, (_, i) => ({ id: `filler-${i}`, role: 'assistant', content: `Filler message ${i}` })),
      { id: 'new-turn', role: 'user', content: 'Is it still on?' },
      { id: 'new-reply', role: 'assistant', content: 'Newest reply' },
    ]
    const offsets = []
    try {
      await browserPage.route('**/*', async route => {
        const url = new URL(route.request().url())
        if (url.origin !== origin) return route.abort()
        const json = (data, status = 200) => route.fulfill({ json: data, status })
        if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
        switch (url.pathname) {
          case '/api/v1/me': return json({ id: 'current-user', display_name: 'Casey', default_space_id: space.id, account_handle: 'account-handle' })
          case '/api/v1/me/summary': return json({ spaces: [], accessible_spaces_count: 1, recent_runs: [], recent_participation: [],
            pending_proposals_count: 0, assigned_tasks_count: 0 })
          case '/api/v1/me/reading': return json({ items: [], total: 0, limit: 3, offset: 0, has_more: false, spaces: [] })
          case '/api/v1/me/tasks': return json({ items: [], total: 0 })
          case '/api/v1/me/spaces': return json([space, { id: 'personal-space', name: 'Personal', type: 'personal', role: 'owner' }])
          case '/api/v1/me/keyboard-shortcuts/voice_record': return json({ binding: 'default' })
          case '/api/v1/conversation-inputs/voice': return json({ available: voiceOn })
          case '/api/v1/me/plugins/effective': return json({ spaces: [] })
          case assistant: {
            const offset = Number(url.searchParams.get('offset') ?? 0)
            offsets.push(offset)
            const window = all.slice(Math.max(0, all.length - offset - 51), all.length - offset)
            return json({ messages: window.slice(-50).map(message => ({ ...message, ...(turns[message.id] && { account_reads: turns[message.id]() }) })),
              has_older: window.length > 50, busy: false, failed: false, model_sources: modelSources })
          }
          case assistant + '/latest-reply': return json({ reply_id: 'new-reply' })
          case assistant + '/model': return json({ ready: true, options: [profile], selection: { mode: 'automatic' } })
          default:
            if (url.pathname.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: '' })
            return json([])
        }
      })
      await browserPage.goto(origin + '/')
      await browserPage.getByRole('button', { name: 'Personal assistant' }).click()
      const dialog = browserPage.getByRole('dialog', { name: 'Personal assistant' })
      await dialog.getByText('Newest reply', { exact: true }).waitFor()
      const voiceCards = dialog.getByRole('region', { name: 'Voice transcription', exact: true })
      assert.equal(await voiceCards.count(), 2)
      assert.equal(await dialog.getByText('Is voice input on?', { exact: true }).count(), 0)

      // The earlier page, fetched once at the next offset, with its turn's cards: On, as read when it loaded.
      await dialog.getByRole('button', { name: 'Load earlier messages', exact: true }).click()
      await dialog.getByText('Is voice input on?', { exact: true }).waitFor()
      assert.deepEqual(offsets.filter(offset => offset > 0), [50])
      assert.equal(await dialog.getByRole('button', { name: 'Load earlier messages', exact: true }).count(), 0)
      assert.equal(await voiceCards.count(), 3)
      const [earlier, latest, latestBare] = [0, 1, 2].map(index => voiceCards.nth(index))
      const setting = card => card.getByTestId('assistant-entry-setting').innerText()
      const receiptScope = 'This is the voice transcription switch as read when this page of messages was last loaded, so it can differ from what the assistant read. The note below covers only the assistant’s last read of this switch in this turn — whether the model got it then. A change since then reaches the model only if the assistant reads it again.'
      const earlierState = async () => ({
        setting: await setting(earlier),
        scope: await earlier.getByTestId('assistant-entry-setting-scope').innerText(),
        note: await earlier.getByTestId('assistant-model-delivery').innerText(),
      })
      const earlierLoaded = { setting: 'Voice input in conversations · On', scope: receiptScope, note: 'Given to the model in full (1).' }
      assert.deepEqual(await earlierState(), earlierLoaded)
      assert.deepEqual(await Promise.all([latest, latestBare].map(setting)), Array(2).fill('Voice input in conversations · On'))
      // The earlier page's Reader appearance and WeChat cards say the same of their values, beside their own receipts.
      const appearance = dialog.getByRole('region', { name: 'Reader appearance', exact: true })
      assert.equal(await appearance.getByTestId('assistant-reader-appearance-scope').innerText(), 'These are your settings as read when this page of messages was last loaded, so they can differ from what the assistant read. The note below covers only the assistant’s last read of these settings in this turn — whether the model got them then. A change you made afterwards reaches the model only if the assistant reads them again.')
      assert.equal(await appearance.getByTestId('assistant-model-delivery').innerText(), 'Given to the model in full (1).')
      const wechat = dialog.getByRole('region', { name: 'WeChat connection', exact: true })
      assert.deepEqual(await wechat.locator('dl > div').allInnerTexts(), ['WeChat · Connected'])
      assert.equal(await wechat.getByTestId('assistant-wechat-connector-scope').innerText(), 'This is your WeChat connection status as read when this page of messages was last loaded, so it can differ from what the assistant read. The note below covers only the assistant’s last read of this status in this turn — whether the model got it then. A change since then reaches the model only if the assistant reads it again.')
      assert.equal(await wechat.getByTestId('assistant-model-delivery').innerText(), 'Given to the model in full (1).')

      // The switch is turned Off. The latest page's next poll reads Off; the earlier page still shows what it loaded.
      voiceOn = false
      const polled = offsets.length
      await latestBare.getByTestId('assistant-entry-setting').filter({ hasText: 'Voice input in conversations · Off' }).waitFor()
      assert.ok(offsets.length > polled)
      assert.equal(await setting(latest), 'Voice input in conversations · Off')
      assert.deepEqual(await earlierState(), earlierLoaded)
      assert.deepEqual(offsets.filter(offset => offset > 0), [50], 'the earlier page is not fetched again')
      // Each card keeps its own turn's receipt; the latest bare card names no note below.
      assert.equal(await latest.getByTestId('assistant-entry-setting-scope').innerText(), receiptScope)
      assert.equal(await latest.getByTestId('assistant-model-delivery').innerText(),
        'Shown to you only, not given to the model: model egress is off for that Space.')
      assert.equal(await latestBare.getByTestId('assistant-entry-setting-scope').innerText(),
        'This is the voice transcription switch as read when this page of messages was last loaded.')
      assert.equal(await latestBare.getByTestId('assistant-model-delivery').count(), 0)
      const dialogBox = await dialog.boundingBox()
      for (const card of [earlier, latest, latestBare, appearance, wechat]) {
        await card.scrollIntoViewIfNeeded()
        const box = await card.boundingBox()
        assert.ok(box && dialogBox && box.x >= dialogBox.x && box.x + box.width <= dialogBox.x + dialogBox.width + 1, 'the card stays inside the dialog')
      }
      if (process.env.ASSISTANT_SHOTS) {
        await earlier.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-paged-earlier-${width}.png`, animations: 'disabled' })
        await latest.scrollIntoViewIfNeeded()
        await browserPage.screenshot({ path: `${process.env.ASSISTANT_SHOTS}/assistant-paged-latest-${width}.png`, animations: 'disabled' })
      }
    } finally {
      await browserPage.close()
    }
  })
}
