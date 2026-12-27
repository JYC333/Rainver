import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// Every list over all of a person's Spaces, on the built app with synthetic APIs only. The fixture answers each Space
// from its own rows, refuses any all-Spaces read that names a browsed Space and any Space the person is not in, and
// keeps two Spaces of one name. Screenshots go to ALL_SPACES_SHOTS (default /tmp/rainver-all-spaces-shots).
const shots = process.env.ALL_SPACES_SHOTS ?? '/tmp/rainver-all-spaces-shots'
mkdirSync(shots, { recursive: true })
const now = '2026-12-22T09:00:00.000Z', me = 'alex'
const mine = { id: 'space-mine', name: 'Alex', type: 'personal', role: 'owner' }
const lab = { id: 'space-lab', name: 'North Lab', type: 'team', role: 'admin' }
const family = { id: 'space-family', name: 'North Lab', type: 'household', role: 'member' }
const spaces = [mine, lab, family]
const at = n => new Date(Date.parse(now) - n * 60_000).toISOString()

/** What one Space holds of one kind; `lab` has more than a page of tasks and activity. */
function rowsOf(kind, space) {
  const count = space === lab && ['tasks', 'activity'].includes(kind) ? 60 : 2
  const person = { owner_user_id: me, created_by_user_id: me, user_id: me }
  return Array.from({ length: count }, (_, n) => {
    const base = { id: `${kind}-${space.id}-${n}`, space_id: space.id, title: `${kind} ${n + 1} in ${space.type}`, status: 'active', visibility: 'space_shared', access_level: 'full',
      created_at: at(n * 3 + spaces.indexOf(space)), updated_at: at(n * 3 + spaces.indexOf(space)), project_id: null, project_folder_id: null, tags: [], ...person }
    const name = base.title
    switch (kind) {
      case 'activity': return { ...base, source_type: 'user_capture', content: `Captured ${name}`, status: 'raw', metadata_json: {}, agent_id: null, occurred_at: base.created_at }
      case 'proposals': return { ...base, proposal_type: 'memory_create', proposed_title: name, proposed_content: '{}', status: 'pending', urgency: 'normal', risk_level: 'low', preview: false, payload_json: {}, rationale: null }
      case 'tasks': return { ...base, task_role: 'source', task_type: 'general', status: 'ready', priority: n % 2 ? 'high' : 'normal', risk_level: 'low', description: null, assigned_user_id: me, board_id: null, due_at: null }
      case 'memory': return { ...base, content: `Remember ${name}`, type: 'semantic', scope: 'user', namespace: null, confidence: 0.9, importance: 0.5, version: 1, deleted_at: null, created_by: me }
      case 'knowledge_items': return { ...base, knowledge_kind: 'concept', slug: null, content_preview: `About ${name}`, excerpt: null, verification_status: 'unverified', reflection_status: 'none', confidence: 0.8, version: 1 }
      case 'knowledge_sources': return { ...base, source_type: 'web_page', uri: `https://example.test/${base.id}`, source_activity_id: null }
      case 'focus_areas': return { ...base, name, description: null }
      case 'source_items': return { ...base, item_type: 'article', connection_id: null, source_uri: `https://example.test/${base.id}`, canonical_uri: null, source_domain: 'example.test', author: 'A. Author',
        occurred_at: base.created_at, first_seen_at: base.created_at, last_seen_at: base.created_at, excerpt: `Excerpt of ${name}`, read_status: 'unread', content_state: 'content_saved', retention_policy: 'full_snapshot', metadata_json: {},
        deletion: n ? null : { kind: 'page', project_name: null } }
      case 'artifacts': return { ...base, artifact_type: 'report', surface_role: 'operational', run_id: null, exportable: true, preview: false, mime_type: 'text/markdown' }
      case 'plans': return { ...base, name, description: `Plan for ${space.type}`, source_task_id: `task-${space.id}`, current_version: { version: 1, node_count: 3, status: 'approved' } }
      case 'projects': return { ...base, name, description: `Shared work of ${space.type}`, current_user_can_read: true, current_user_can_write: true, settings_json: null, current_focus: null, archived_at: null }
      default: return base
    }
  })
}
// The same links are saved in every Space, so a row's key repeats: only its Space tells the copies apart.
const reading = space => Array.from({ length: 2 }, (_, n) => ({ key: `read-${n}`, space_id: space.id, source_item_id: `item-${space.id}-${n}`, source_item_ids: [`item-${space.id}-${n}`],
  title: `Reading ${n + 1} in ${space.type}`, source_uri: null, occurred_at: now, summary: 'A short synthetic summary.', access_level: 'full', reader_origin: 'library', read_status: 'unread', dismissed: false, favorite: false,
  available_at: at(n), contributions: [], topics: [], material_links: [], reading_progress: null, deletion: n ? null : { kind: 'file', project_name: null } }))
const note = (space, n) => ({ id: `note-${space.id}-${n}`, title: `Note ${n} in ${space.type}`, space_id: space.id, space_name: space.name, version: 1, updated_at: at(n), status: 'active', can_read_content: true, can_edit: true,
  project_id: null, restore_status: 'active', favorite: false, position: null })
const event = (space, id, title, hour) => ({ id, title, description: null, space_id: space.id, created_by_user_id: me, created_at: now, updated_at: now,
  schedule: { kind: 'timed', starts_at: `2026-12-22T${String(hour).padStart(2, '0')}:00:00Z`, ends_at: `2026-12-22T${hour + 1}:00:00Z`, time_zone: 'UTC' } })
const automation = space => ({ id: `auto-${space.id}`, space_id: space.id, owner_user_id: me, agent_id: `agent-${space.id}`, project_id: null, project_folder_id: null, name: `Digest of ${space.type}`, trigger_type: 'schedule', status: 'active',
  config_json: { target_type: 'agent_run', prompt: 'Summarize.', schedule: { kind: 'calendar', times: ['07:30'], weekdays: [1, 3], timezone: 'UTC' } }, next_run_at: at(-600), last_fired_at: null, created_at: now, updated_at: now, access: 'owner' })
const myAgent = space => ({ agent_id: `agent-${space.id}`, space_id: space.id, space_name: space.name, name: `Helper of ${space.type}`, description: null, status: 'active', access: 'owner', management: 'manage', can_open_detail: true, can_direct_chat: true,
  plugin_id: null, home_project: null, usable_room_count: 0, locations: [] })
const source = space => ({ source_connection_id: `src-${space.id}`, name: `Feed of ${space.type}`, provider: 'RSS', space: { id: space.id, name: space.name, type: space.type }, project: null, scope: 'personal', owner: { kind: 'you', name: null }, status: 'active',
  repair_status: 'ok', access_level: 'full', account: 'none', used: false, state: 'unused', problem: null, stats: { items: 3, channels: 1, last_collected_at: now, last_success_at: now, failures: 0, next_check_at: null }, follows: [], changes: [], duplicates: [], manage_path: null })
const digest = space => ({ status: 'available', digest: { id: `digest-${space.id}`, digest_type: 'personal', owner_user_id: me, project_id: null, digest_date: '2026-12-21', timezone: 'UTC', period_start_utc: '2026-12-21T00:00:00.000Z', period_end_utc: '2026-12-21T23:59:59.999Z',
  generation_kind: 'scheduled', generated_at: now, profile_maturity: null, status: 'ready', settings: {}, created_at: now, updated_at: now, team_aggregates_available: false, team_blind_spot_domains: [],
  items: [{ id: `digest-item-${space.id}`, source_item_id: `item-${space.id}-0`, section: 'interest', position: 0, quota_slot: 'interest:1', matched_topic_id: null, serendipity_pool_item_id: null, target_domain_key: null, discovery_origin: null, score: 0.8, component_scores: {},
    rationale: 'Synthetic.', title: `Edition of ${space.type}`, source_uri: null, source_domain: null, author: null, excerpt: null, occurred_at: now, domain_key: 'robotics', depth: 'overview', genre: 'news', summary: 'A short synthetic summary.', stance_target: null, stance_target_key: null,
    stance_polarity: 'neutral', stance_confidence: 0, read_status: 'unread', serendipity_feedback: null, anonymous_read_count: null }] } })
const attention = { items: [], next_cursor: null, counts: { needs_you: 0, recently_finished: 0, working: 0, waiting: 0, idle: 0 }, as_of: now }
const snapshot = { type: 'attention.snapshot', seq: 1, version: 'f', unread_count: 0, notices: [], page: attention }

const boardsOf = space => Array.from({ length: space === lab ? 205 : 1 }, (_, n) => ({ id: `board-${space.id}-${n}`, space_id: space.id, name: `Plan ${n + 1}`, status: 'active' }))

/** One person's server. `world` can change while a page is open: memberships, a Space that cannot answer, accepted proposals. */
async function serve(page, world = {}) {
  Object.assign(world, { memberships: world.memberships ?? spaces, failing: world.failing ?? new Set(), hidden: new Set(), events: [event(mine, 'e-mine', 'Dentist', 9), event(family, 'e-family', 'School play', 11)], calls: [], writes: [], errors: [], missing: new Set() })
  page.on('pageerror', error => world.errors.push(error.stack ?? error.message))
  const member = id => world.memberships.find(space => space.id === id)
  const held = (kind, space) => rowsOf(kind, space).filter(row => !world.hidden.has(row.id))
  const readable = space => reading(space).filter(row => !world.hidden.has(row.source_item_id))
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), method = request.method()
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort()
    if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
    const path = url.pathname.slice('/api/v1'.length), query = url.searchParams, asked = (await request.allHeaders())['x-rainver-space-id']
    const ok = json => route.fulfill({ json }), no = (status, detail) => route.fulfill({ status, json: { detail } })
    world.calls.push({ path, asked, method, search: url.search })
    const limit = Number(query.get('limit') ?? 50), offset = Number(query.get('offset') ?? 0)
    const slice = rows => ({ items: rows.slice(offset, offset + limit), total: rows.length, limit, offset })
    const merged = read => {
      assert.equal(asked, undefined, `${path} is the person's, never a browsed Space's`)
      const answers = world.memberships.filter(space => !world.failing.has(space.id))
      const rows = answers.flatMap(read).sort((a, b) => String(b.updated_at ?? b.available_at).localeCompare(String(a.updated_at ?? a.available_at)))
      return { ...slice(rows), has_more: offset + limit < rows.length, spaces: world.memberships.map(space => world.failing.has(space.id) ? { space_id: space.id, status: 'failed', total: null } : { space_id: space.id, status: 'ok', total: read(space).length }) }
    }
    const matches = row => ['status', 'priority', 'urgency'].every(key => !query.get(key) || row[key] === undefined || row[key] === query.get(key)) && (!query.get('q') || JSON.stringify(row).includes(query.get('q')))
    if (path.startsWith('/me/lists/') && world.listsDown) return no(503, 'No Space can answer')
    if (path.startsWith('/me/lists/')) return ok(merged(space => path === '/me/lists/boards' ? boardsOf(space) : held(path.split('/').at(-1), space).filter(matches)))
    if (path === '/me/reading') {
      // A place in the list names the Spaces it began with; one the person has left since ends it.
      const [start, ids] = query.get('cursor')?.split('|') ?? [0, world.memberships.map(space => space.id).join()]
      if (ids.split(',').some(id => !member(id))) return no(409, 'The reading list changed')
      const size = world.readingPage ?? 30, all = merged(readable).spaces, rows = world.memberships.filter(space => !world.failing.has(space.id)).flatMap(readable).sort((a, b) => b.available_at.localeCompare(a.available_at)), end = Number(start) + size
      return ok({ items: rows.slice(Number(start), end), total: rows.length, next_cursor: end < rows.length ? `${end}|${ids}` : null, spaces: all })
    }
    if (path === '/me/notes') {
      const rows = world.memberships.flatMap(space => [note(space, 1), note(space, 2)]).filter(row => !query.get('source') || row.space_id === query.get('source'))
      return ok({ items: rows, has_more: false })
    }
    if (path === '/me/notes/organizer') return ok({ personal_space_id: mine.id, spaces: world.memberships.map(({ id, name }) => ({ id, name })), folders: [], projects: [] })
    if (path === '/me/notes/graph') return ok({ incoming: [], outgoing: [], graph: { nodes: [], edges: [], view: {}, layout: {} } })
    if (path === '/me') return ok({ id: me, display_name: 'Alex', email: 'alex@example.test', default_space_id: lab.id, instance_role: 'member' })
    if (path === '/me/spaces') return world.spacesDown ? no(503, 'Down') : ok(world.memberships)
    if (path === '/me/summary') return ok({ pending_proposals_count: 2 * world.memberships.length, assigned_tasks_count: 64, recent_runs: [], recent_participation: [], accessible_spaces_count: world.memberships.length,
      spaces: world.memberships.map(space => ({ space_id: space.id, name: space.name, type: space.type, pending_proposals_count: 2, assigned_tasks_count: 2, recent_failed_runs_count: 0 })) })
    if (path === '/me/pending') return ok(world.memberships.flatMap(space => held('proposals', space)))
    if (path === '/me/tasks') return ok(slice(world.memberships.flatMap(space => rowsOf('tasks', space))))
    if (path === '/me/timeline') return ok([])
    if (path === '/me/agents') { const rows = world.memberships.filter(space => !query.get('space') || space.id === query.get('space')).map(myAgent); return ok({ ...slice(rows), revision: 'r' }) }
    if (path === '/me/agent-attention/snapshot') return ok(snapshot)
    if (path.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: '' })
    if (path === '/me/agent-attention') return ok(attention)
    if (path === '/me/information-center/follows') return ok({ follows: [], unavailable_spaces: [] })
    if (path === '/me/information-center/items') return ok({ items: [], unavailable_spaces: [], next_cursor: null, truncated: false })
    if (path === '/me/information-center/sources') { const sources = world.memberships.filter(space => !query.get('space_id') || space.id === query.get('space_id')).map(source); return ok({ sources, counts: { total: sources.length, used: 0, unused: sources.length, paused: 0, attention: 0 }, truncated: false, next_cursor: null, unavailable_spaces: [] }) }
    if (path === '/me/plugins/effective') return ok({ spaces: [] })
    if (path === '/queries/monitoring.status.mine') return ok({ status: 'succeeded', data: { ok: true, checked_at: now, audience: 'private', items: [], next_cursor: null, counts: {}, withheld: [], truncated: [], unavailable: [], next_step: '' } })
    if (asked && !member(asked)) return no(403, 'Space access denied')
    const space = member(/^\/spaces\/([^/]+)/.exec(path)?.[1] ?? asked)
    if (!space) return no(400, 'A Space is needed')
    if (world.refusing?.has(space.id)) return no(403, 'Refused')
    if (world.failing.has(space.id)) return no(503, 'This Space cannot answer')
    if (path.startsWith('/calendar/events')) {
      if (space.type === 'team') return no(404, 'No calendar here')
      if (method === 'POST') { const body = request.postDataJSON(); const made = { ...event(space, `e-${world.writes.length}`, body.title, 15), ...body }; world.events.push(made); world.writes.push({ path, space: asked, body }); return route.fulfill({ status: 201, json: { status: 'succeeded', data: { event_id: made.id, space_id: space.id } } }) }
      return ok({ items: world.events.filter(item => item.space_id === space.id && item.schedule.starts_at.slice(0, 10) >= query.get('start_date') && item.schedule.starts_at.slice(0, 10) < query.get('end_date')), next_offset: null })
    }
    const rejected = /^\/proposals\/(.+)\/reject$/.exec(path)?.[1]
    if (rejected && method === 'POST') { world.writes.push({ path, space: asked }); if (!rejected.includes(space.id)) return no(404, 'Not in this Space'); world.hidden.add(rejected); return ok({ status: 'succeeded', data: { id: rejected, status: 'rejected' } }) }
    const [, act] = /^\/actions\/(source\.item\.(?:remove|restore)|file\.(?:use\.remove|restore))$/.exec(path) ?? []
    if (act) {
      const body = request.postDataJSON(), id = body.source_item_id ?? body.use?.id ?? body.file_id.replace('file-', '')
      world.writes.push([act, body, asked])
      world.hidden[act.endsWith('remove') ? 'add' : 'delete'](id)
      return ok({ status: 'succeeded', data: act === 'file.use.remove' ? { file_id: `file-${id}`, trashed: true, purge_after: at(-43_200), kept: [] } : { id, space_id: asked } })
    }
    if (method !== 'GET') { world.writes.push({ path, space: asked, body: request.postDataJSON() }); return no(503, 'Nothing is written in this fixture') }
    if (path.endsWith('/members')) return ok([{ user_id: me, display_name: 'Alex' }])
    if (path.endsWith('/automations')) return ok([automation(space)])
    if (path.endsWith('/information-briefings/personal')) return ok({ can_generate: false, daily_enabled: false, latest: null, latest_briefing: null, history: [] })
    if (path.endsWith('/reading')) return ok({ items: reading(space), total: 2, next_cursor: null })
    if (path.endsWith('/retrieval-settings')) return ok({ context_ops_review_mode: 'private_only', context_ops_scan_mode: 'admins' })
    if (path === '/agents') return ok([{ id: `agent-${space.id}`, space_id: space.id, name: `Helper of ${space.type}`, status: 'active', agent_kind: 'standard' }])
    if (path === '/projects/projects-space-lab-0/board') return ok({ cards: [] })
    if (['updates', 'conversations', 'folders'].some(part => path === '/projects/projects-space-lab-0/' + part)) return ok(slice([]))
    if (path === '/projects/projects-space-lab-0/mainline-room') return ok({ room: { id: 'room-lab', space_id: lab.id,
      project_id: 'projects-space-lab-0', title: 'North Lab', status: 'active', is_mainline: true }, viewer_can_write: true })
    if (path === '/rooms/room-lab/conversations') return ok(slice([]))
    if (path === '/projects/projects-space-lab-0' && space === lab) return ok(rowsOf('projects', lab)[0])
    if (path === '/projects/projects-space-lab-0/overview' && space === lab) return ok({ project: rowsOf('projects', lab)[0], brief: null, attention: [] })
    if (path === '/tasks/tasks-space-lab-0' && space === lab) return ok(rowsOf('tasks', lab)[0])
    if (path === '/projects') return ok(slice(rowsOf('projects', space)))
    if (path === '/boards') return ok(slice(boardsOf(space)))
    const one = { '/tasks': 'tasks', '/activity': 'activity', '/proposals': 'proposals', '/memory': 'memory', '/knowledge/items': 'knowledge_items', '/knowledge/sources': 'knowledge_sources', '/focus-areas': 'focus_areas',
      '/sources/items': 'source_items', '/sessions': 'sessions', '/artifacts': 'artifacts', '/plans': 'plans' }[path]
    if (one) { const rows = held(one, space).filter(matches); return ok(one === 'plans' ? rows.slice(offset, offset + limit) : one === 'focus_areas' ? rows : slice(rows)) }
    if (path === '/publications') return ok({ items: [{ id: `pub-${space.id}`, source_space_id: lab.id, source_resource_type: 'artifact', source_resource_id: 'a', version: 1, title: `Shared with ${space.type}`, snapshot: { payload: {} },
      target_space_ids: [space.id], status: 'active', created_at: now, updated_at: now, import: null }] })
    if (path.endsWith('/information-digests/personal')) return ok(digest(space))
    if (path.includes('annotation')) return ok({ episodes: [] })
    if (path === '/knowledge/summary') return ok({ notes: { active: 2, archived: 0, deleted: 0, total: 2 }, wiki: { active: 2 }, sources: { total: 2 } })
    if (path === '/knowledge/notes') return ok(slice([note(space, 1), note(space, 2)]))
    const opened = /^\/knowledge\/notes\/(note-.+-\d)$/.exec(path)
    if (opened) return ok({ ...note(space, Number(opened[1].at(-1))), id: opened[1], content_format: 'prosemirror_json', content_schema_version: 1, content_json: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'b' }, content: [{ type: 'text', text: 'Synthetic body' }] }] },
      plain_text: 'Synthetic body', excerpt: null, placements: [], primary_project_id: null, created_at: now })
    if (/^\/knowledge\/notes\/.+\/(links|backlinks|shares|revisions)$/.test(path) || ['/notes/collections', '/providers/usable', '/sources/goals', '/evolution/assets'].includes(path)) return ok([])
    world.missing.add(path)
    return no(404, 'Outside the all-Spaces fixture')
  })
  return world
}

let server, browser, base
before(async () => {
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  base = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

async function open(options, world) {
  const { locale = 'en', theme = 'light', width = 1280 } = options
  const page = await browser.newPage({ viewport: { width, height: width < 640 ? 844 : 860 }, reducedMotion: 'reduce', serviceWorkers: 'block', timezoneId: 'UTC', isMobile: width < 640, hasTouch: width < 640 })
  page.setDefaultTimeout(8000)
  await page.clock.setFixedTime(new Date(now))
  await page.addInitScript(([locale, theme]) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, [locale, theme])
  return { page, world: await serve(page, world), switcher: page.getByRole('button', { name: locale === 'en' ? 'Switch space' : '切换空间' }) }
}

// Every all-Spaces page: what must be on it from more than one Space.
const team = 'team', home = 'household', own = 'personal'
const PAGES = [
  ['/home', [`proposals 1 in ${team}`, `proposals 1 in ${home}`]],
  ['/activity', [`activity 1 in ${team}`, `activity 1 in ${home}`]],
  ['/proposals', [`proposals 1 in ${team}`, `proposals 1 in ${home}`]],
  ['/projects', [`projects 1 in ${team}`, `projects 1 in ${home}`]],
  ['/tasks', [`tasks 1 in ${team}`, `tasks 1 in ${home}`]],
  ['/calendar', ['Dentist', 'School play']],
  ['/automations', [`Digest of ${team}`, `Digest of ${home}`]],
  ['/agent-work', []],
  ['/information', []],
  ['/information?tab=sources', [`Feed of ${team}`, `Feed of ${home}`]],
  ['/library', [`Reading 1 in ${team}`, `Reading 1 in ${home}`], '/library/reading'],
  ['/library/reading', [`Reading 1 in ${team}`, `Reading 1 in ${home}`]],
  ['/library/digests', [`Edition of ${team}`, `Edition of ${home}`]],
  ['/library/items/articles', [`source_items 1 in ${team}`, `source_items 1 in ${home}`]],
  ['/knowledge/home', [`Note 1 in ${team}`, `knowledge_items 1 in ${home}`]],
  ['/knowledge/notes', [`Note 1 in ${team}`, `Note 1 in ${home}`]],
  ['/knowledge/wiki', [`knowledge_items 1 in ${team}`, `knowledge_items 1 in ${home}`]],
  ['/knowledge/sources', [`knowledge_sources 1 in ${team}`, `knowledge_sources 1 in ${home}`]],
  ['/knowledge/cards', []],
  ['/knowledge/domains', [`focus_areas 1 in ${team}`, `focus_areas 1 in ${home}`]],
  ['/memory', [`memory 1 in ${team}`, `memory 1 in ${home}`]],
  ['/sessions', [`sessions 1 in ${team}`, `sessions 1 in ${home}`]],
  ['/plans', [`plans 1 in ${team}`, `plans 1 in ${home}`]],
  ['/artifacts', [`artifacts 1 in ${team}`, `artifacts 1 in ${home}`]],
  ['/publications', [`Shared with ${team}`, `Shared with ${home}`]],
  ['/my-agents', [`Helper of ${team}`, `Helper of ${home}`]],
  ['/choose-space?to=%2Fskills', []],
]
const VARIANTS = [
  { locale: 'en', theme: 'light', width: 1280 }, { locale: 'zh-CN', theme: 'dark', width: 1280 },
  { locale: 'zh-CN', theme: 'light', width: 390 }, { locale: 'en', theme: 'dark', width: 390 },
]
for (const variant of VARIANTS) {
  test(`Every list over all Spaces (${Object.values(variant).join(', ')})`, async t => {
    // A few pages at a time: each on its own page, so one never waits on another.
    for (let next = 0; next < PAGES.length; next += 5) {
      await Promise.all(PAGES.slice(next, next + 5).map(([path, texts, landing]) => t.test(path, async () => {
        const { page, world, switcher } = await open(variant)
        try {
          await page.goto(base + path)
          await switcher.waitFor()
          // On a phone the places come first, and the list is in one of them.
          if (path === '/knowledge/notes' && variant.width < 768) await page.getByRole('button', { name: variant.locale === 'en' ? 'All notes' : '全部笔记', exact: true }).click()
          for (const text of texts) await page.getByText(text, { exact: false }).filter({ visible: true }).first().waitFor()
          if (!texts.length) await page.waitForLoadState('networkidle')
          assert.equal(await switcher.innerText(), variant.locale === 'en' ? 'All spaces' : '所有空间')
          assert.equal(new URL(page.url()).pathname, landing ?? path.split('?')[0])
          // Two Spaces of one name are never one label, and nothing is wider than the screen.
          if (texts.length) assert.ok(await page.getByText(variant.locale === 'en' ? /North Lab · (Team|Family) Space/ : /North Lab · (团队|家庭)空间/).count() > 0, 'names which North Lab')
          const main = await page.evaluate(() => { const el = document.querySelector('main'); return [el.scrollWidth, el.clientWidth] })
          assert.ok(main[0] <= main[1] + 1, `${path} is ${main[0]} wide in ${main[1]}`)
          // A card clips what is wider than it, so its controls are measured against the card itself.
          const cut = await page.evaluate(() => [...document.querySelectorAll('main .overflow-hidden')].filter(card => card.className.includes('reading-card')).flatMap(card => {
            const edge = card.getBoundingClientRect().right
            return [...card.querySelectorAll('button, a')].filter(control => control.getBoundingClientRect().right > edge).map(control => control.textContent)
          }))
          assert.deepEqual(cut, [], `${path} has controls cut off by their card`)
          await page.evaluate(() => document.fonts.ready)
          await page.screenshot({ path: `${shots}/${path.replace(/^\//, '').replace(/[^a-z-]+/g, '-')}-${variant.locale}-${variant.theme}-${variant.width}.png`, animations: 'disabled' })
          assert.deepEqual(world.errors, [])
          assert.deepEqual(world.writes, [])
        } catch (error) { await page.screenshot({ path: `${shots}/failed${path.replace(/[^a-z-]+/g, '-')}.png` }).catch(() => {}); console.error(`[${path}] outside the fixture: ${[...world.missing]}; page errors: ${world.errors}`); throw error } finally { await page.close() }
      })))
    }
  })
}

// What a person added goes from a list in its own Space, after a question, and comes back from the message.
for (const variant of VARIANTS) {
  test(`Deleting from the reading lists (${Object.values(variant).join(', ')})`, async () => {
    const { page, world } = await open(variant), en = variant.locale === 'en', tag = Object.values(variant).join('-')
    const shot = name => page.screenshot({ path: `${shots}/delete-${name}-${tag}.png`, animations: 'disabled' })
    const page1 = `source_items-${lab.id}-0`, pdf = `item-${lab.id}-0`
    try {
      for (const [path, title, neighbour, removed, restored] of [
        ['/library/items/articles', 'source_items 1 in team', 'source_items 1 in household', ['source.item.remove', { source_item_id: page1 }], ['source.item.restore', { source_item_id: page1 }]],
        ['/library/reading?view=all', 'Reading 1 in team', 'Reading 1 in household', ['file.use.remove', { use: { kind: 'source_item', id: pdf } }], ['file.restore', { file_id: `file-${pdf}` }]],
      ]) {
        const name = removed[0].split('.')[0]
        await page.goto(base + path)
        const remove = page.getByRole('button', { name: `${en ? 'Delete' : '删除'} ${title}` })
        await remove.scrollIntoViewIfNeeded()
        await shot(`${name}-list`)
        await remove.click()
        const dialog = page.getByRole('dialog')
        await dialog.waitFor()
        await shot(`${name}-question`)
        await dialog.getByRole('button', { name: en ? 'Delete' : '删除', exact: true }).click()
        // Behind the open question nothing has a role, so the row can only be looked for once that is gone.
        await dialog.waitFor({ state: 'detached' })
        const undo = page.getByRole('button', { name: en ? 'Undo' : '撤销' })
        await undo.waitFor()
        await remove.waitFor({ state: 'detached' })
        assert.equal(await page.getByText(title, { exact: true }).count(), 0)
        await page.getByText(neighbour).first().waitFor()
        assert.deepEqual(world.writes.at(-1), [...removed, lab.id])
        await shot(`${name}-deleted`)
        await undo.click()
        await remove.waitFor()
        assert.deepEqual(world.writes.at(-1), [...restored, lab.id])
        await undo.waitFor({ state: 'detached' })
        await shot(`${name}-back`)
      }
      assert.deepEqual(world.errors, [])
    } finally { await page.close() }
  })
}

// An object requests its own Space even when navigation stays over all of them.
for (const variant of [...VARIANTS, { locale: 'en', theme: 'light', width: 900 }]) {
  test(`Project details retain the list scope (${Object.values(variant).join(', ')})`, async () => {
    const { page, world, switcher } = await open(variant)
    const en = variant.locale === 'en'
    const label = en ? 'All spaces' : '所有空间'
    const card = page.getByRole('link', { name: 'projects 1 in team', exact: true })
    const back = page.getByRole('link', { name: en ? 'Back to projects' : '返回项目列表' })
    const rail = page.getByRole('navigation', { name: en ? 'Global navigation' : '全局导航' })
    const detail = '/spaces/space-lab/projects/projects-space-lab-0'
    const tag = Object.values(variant).join('-')
    const shot = name => page.screenshot({ path: `${shots}/scope-${name}-${tag}.png`, animations: 'disabled' })
    try {
      await page.goto(base + '/projects')
      await card.click()
      await back.waitFor()
      assert.equal(new URL(page.url()).pathname, detail)
      assert.ok(world.calls.some(call => call.path === '/projects/projects-space-lab-0' && call.asked === lab.id))
      assert.equal(await switcher.isVisible(), true)
      assert.equal(await switcher.innerText(), label)
      await page.locator('[data-project-header-slot]').getByText(en ? /North Lab · Team Space/ : /North Lab · 团队空间/).waitFor()
      assert.equal(await switcher.getAttribute('title'), label)
      assert.equal(await back.getAttribute('href'), '/projects')
      assert.ok(await page.evaluate(() => document.querySelector('header').scrollWidth <= document.documentElement.clientWidth))
      await shot('detail')
      await page.goBack()
      await card.waitFor()
      await page.goForward()
      await back.waitFor()
      assert.equal(await back.getAttribute('href'), '/projects')
      await page.reload()
      await back.waitFor()
      assert.equal(await switcher.getAttribute('title'), label)
      if (variant.width >= 768) {
        for (const path of ['/tasks', '/agent-work', '/activity']) assert.equal(await rail.locator(`a[href="${path}"]`).count(), 1)
      }
      await switcher.click()
      await page.getByRole('menuitem', { name: label }).waitFor()
      await shot('menu')
      await page.keyboard.press('Escape')
      await back.click()
      await page.getByText('projects 1 in household').waitFor()
      await shot('returned')
      await card.click()
      await back.waitFor()
      await switcher.click()
      await page.getByRole('menuitem', { name: en ? /Team Space/ : /团队空间/ }).click()
      await page.waitForURL(base + '/spaces/space-lab/projects')
      await card.click()
      await back.waitFor()
      assert.equal(await back.getAttribute('href'), '/spaces/space-lab/projects')
      assert.match(await switcher.getAttribute('title'), /North Lab/)
      await back.click()
      await card.waitFor()
      assert.equal(await page.getByText('projects 1 in household').count(), 0)
      assert.deepEqual(world.errors, [])
    } finally { await page.close() }
  })
}

test('Task details keep the list origin across modules, but a fresh URL has no origin', async () => {
  const { page, switcher, world } = await open({})
  const rail = page.getByRole('navigation', { name: 'Global navigation' })
  const task = page.getByText('tasks 1 in team', { exact: true }).first()
  try {
    await page.goto(base + '/tasks')
    await task.click()
    const back = page.locator('main a[href="/tasks"]').first()
    await back.waitFor()
    const address = page.url()
    assert.ok(world.calls.some(call => call.path === '/tasks/tasks-space-lab-0' && call.asked === lab.id))
    await back.click()
    await page.getByText('tasks 1 in household').waitFor()
    await task.click()
    await back.waitFor()
    await rail.getByRole('link', { name: 'Projects', exact: true }).click()
    await page.getByText('projects 1 in household').waitFor()
    await page.goto(address)
    await page.locator('main a[href="/spaces/space-lab/tasks"]').first().waitFor()
    assert.match(await switcher.getAttribute('title'), /North Lab/)
    assert.deepEqual(world.errors, [])
  } finally { await page.close() }
})

test('Both navigations and the pages keep the scope; switching, reload, Back and Forward stay on the same list', async () => {
  const { page, world, switcher } = await open({})
  const at = path => page.waitForURL(base + path)
  const pick = async name => { await switcher.click(); await page.getByRole('menuitem', { name }).click() }
  try {
    await page.goto(`${base}/home`)
    const rail = page.getByRole('navigation', { name: 'Global navigation' })
    for (const [name, path] of [['Inbox', '/activity'], ['Projects', '/projects'], ['Tasks', '/tasks'], ['Calendar', '/calendar'], ['Automations', '/automations'], ['Information', '/information'], ['Knowledge', '/knowledge']]) {
      await rail.getByRole('link', { name, exact: true }).click()
      await page.waitForURL(url => url.pathname.startsWith(path))
      assert.equal(await switcher.innerText(), 'All spaces', `${name} keeps all Spaces`)
    }
    await page.goto(`${base}/tasks?status=ready`)
    await page.getByText('tasks 1 in team').waitFor()
    await pick(/Family Space/)
    await at(`/spaces/${family.id}/tasks?status=ready`)
    await page.getByText('tasks 1 in household').waitFor()
    assert.equal(await page.getByText('tasks 1 in team').count(), 0)
    await page.reload()
    await page.getByText('tasks 1 in household').waitFor()
    await page.goBack()
    await at('/tasks?status=ready')
    await page.getByText('tasks 1 in team').waitFor()
    await page.goForward()
    await at(`/spaces/${family.id}/tasks?status=ready`)
    // In one Space every entry stays there, and a row opens in its own Space from all of them.
    await rail.getByRole('link', { name: 'Knowledge', exact: true }).click()
    await page.waitForURL(url => url.pathname.startsWith(`/spaces/${family.id}/knowledge`))
    await pick('All spaces')
    await page.waitForURL(url => url.pathname.startsWith('/knowledge'))
    await page.goto(`${base}/knowledge/wiki`)
    assert.equal(await page.getByRole('link', { name: /knowledge_items 1 in household/ }).first().getAttribute('href'), `/spaces/${family.id}/knowledge/wiki/knowledge_items-${family.id}-0`)
    await pick(/Team Space/)
    await at(`/spaces/${lab.id}/knowledge/wiki`)
    assert.deepEqual(world.errors, [])
  } finally { await page.close() }
})

test('Lists go past the first page, name a Space that cannot answer, and drop one the person left', async () => {
  const { page, world } = await open({})
  try {
    await page.goto(`${base}/tasks`)
    await page.getByText('tasks 1 in household').waitFor()
    await page.getByRole('button', { name: 'Next page' }).click()
    await page.getByText('tasks 60 in team').waitFor()
    assert.ok(world.calls.some(call => call.path === '/me/lists/tasks' && call.search.includes('offset=50') && call.asked === undefined))

    world.failing.add(family.id)
    await page.goto(`${base}/knowledge/wiki`)
    await page.getByRole('link', { name: /knowledge_items 1 in team/ }).waitFor()
    const notice = page.getByRole('alert').filter({ hasText: 'North Lab · Family Space' })
    await notice.waitFor()
    await page.screenshot({ path: `${shots}/partial-en-light-1280.png`, animations: 'disabled' })
    world.failing.clear()
    await notice.getByRole('button', { name: 'Try again' }).click()
    await page.getByRole('link', { name: /knowledge_items 1 in household/ }).waitFor()
    await notice.waitFor({ state: 'hidden' })

    // Removed from the Space: its address says so instead of opening another, and all Spaces no longer holds its rows.
    world.memberships = [mine, lab]
    world.calls.length = 0
    await page.goto(`${base}/spaces/${family.id}/tasks`)
    await page.getByRole('alert').first().waitFor()
    await page.screenshot({ path: `${shots}/lost-space-en-light-1280.png`, animations: 'disabled' })
    assert.equal(new URL(page.url()).pathname, `/spaces/${family.id}/tasks`)
    assert.equal(await page.getByText(/tasks \d+ in/).count(), 0)
    await page.goto(`${base}/tasks`)
    await page.getByText('tasks 1 in team').waitFor()
    assert.equal(await page.getByText('tasks 1 in household').count(), 0)
    assert.deepEqual(world.errors, [])
  } finally { await page.close() }
})

test('The review badge counts every Space, and a decision goes to the Space of its row', async () => {
  const { page, world } = await open({})
  try {
    await page.goto(`${base}/proposals`)
    const inbox = page.getByRole('navigation', { name: 'Global navigation' }).getByRole('link', { name: 'Inbox', exact: true })
    await inbox.getByRole('status', { name: /^6 / }).waitFor()
    const theirs = page.getByText('proposals 1 in household', { exact: true })
    await theirs.locator('xpath=ancestor::*[.//button[normalize-space()="Reject"]][1]').getByRole('button', { name: 'Reject' }).click()
    await inbox.getByRole('status', { name: /^5 / }).waitFor()
    await theirs.waitFor({ state: 'hidden' })
    assert.deepEqual(world.writes.map(write => [write.path, write.space]), [[`/proposals/proposals-${family.id}-0/reject`, family.id]])
    await page.goto(`${base}/spaces/${lab.id}/tasks`)
    await inbox.getByRole('status', { name: /^2 / }).waitFor()
  } finally { await page.close() }
})

test('A new event over all calendars goes only to the Space the person names', async () => {
  const { page, world } = await open({})
  try {
    await page.goto(`${base}/calendar`)
    await page.getByText(/School play/).waitFor()
    await page.getByRole('button', { name: 'New event', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Title').fill('Picnic')
    await dialog.getByRole('button', { name: 'Calendar', exact: true }).click()
    // The team has no calendar, so it is not offered.
    assert.equal(await page.getByRole('option', { name: /Team Space/ }).count(), 0)
    await page.getByRole('option', { name: /North Lab/ }).click()
    await page.screenshot({ path: `${shots}/calendar-new-event-en-light-1280.png`, animations: 'disabled' })
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await page.getByText(/Picnic/).first().waitFor()
    assert.deepEqual(world.writes.map(write => [write.path, write.space]), [['/calendar/events', family.id]])
  } finally { await page.close() }
})

test('Notes keep one list and one mounted page from all Spaces into a note and back', async () => {
  const { page, world, switcher } = await open({})
  try {
    await page.goto(`${base}/knowledge/notes`)
    const theirs = page.getByText('Note 1 in household').first()
    await theirs.waitFor()
    await page.evaluate(() => { document.querySelector('main').querySelector('input').dataset.kept = 'yes' })
    await theirs.click()
    await page.waitForURL(`${base}/spaces/${family.id}/knowledge/notes/note-${family.id}-1`)
    await page.getByText('Synthetic body').waitFor()
    assert.equal(await page.locator('main [data-kept="yes"]').count(), 1, 'the list was not mounted again')
    assert.equal(await page.getByText('Note 1 in team').count() > 0, true, 'the list still covers every Space')
    assert.equal(await switcher.innerText(), 'All spaces')
    await page.screenshot({ path: `${shots}/note-open-en-light-1280.png`, animations: 'disabled' })
    await switcher.click()
    await page.getByRole('menuitem', { name: /Team Space/ }).click()
    await page.waitForURL(`${base}/spaces/${lab.id}/knowledge/notes`)
    await page.getByRole('listitem').filter({ hasText: 'Note 1 in household' }).waitFor({ state: 'hidden' })
    await page.getByText('Note 1 in team').first().waitFor()
    assert.deepEqual(world.errors, [])
  } finally { await page.close() }
})

for (const variant of [{ locale: 'en', theme: 'light', width: 1280 }, { locale: 'zh-CN', theme: 'dark', width: 1280 }, { locale: 'en', theme: 'dark', width: 390 }, { locale: 'zh-CN', theme: 'light', width: 390 }]) {
  const en = variant.locale === 'en', tag = Object.values(variant).join('-')
  const shot = (page, name) => page.screenshot({ path: `${shots}/${name}-${tag}.png`, animations: 'disabled' })
  const fits = async page => { const [content, width] = await page.evaluate(() => { const el = document.querySelector('main'); return [el.scrollWidth, el.clientWidth] }); assert.ok(content <= width + 1, `${content} wide in ${width}`) }

  test(`An incomplete answer is never an exact number, and the Board filter offers every Board (${tag})`, async () => {
    const { page, world } = await open(variant, { failing: new Set([family.id]) })
    try {
      await page.goto(`${base}/tasks`)
      const boards = page.getByRole('alert').filter({ hasText: en ? 'Could not read the boards of' : '的看板，看板筛选中不包含它们' })
      await boards.waitFor()
      const badge = page.getByRole('status', { name: en ? 'At least 4 reviews waiting; some spaces could not be read' : '至少 4 项待审；部分空间未能读取' }).filter({ visible: true })
      await badge.first().waitFor()
      await fits(page)
      if (variant.width > 640) await page.getByRole('button', { name: en ? 'Expand rail' : '展开导航栏' }).click()
      await shot(page, 'tasks-partial')
      if (variant.width > 640) assert.equal((await badge.first().innerText()).trim(), '4+')
      world.failing.clear()
      await boards.getByRole('button').click()
      await boards.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: 'All boards' }).click()
      await page.getByRole('option', { name: /^Plan 205 / }).waitFor()
      assert.equal(await page.getByRole('option', { name: /^Plan / }).count(), 207)
      await shot(page, 'tasks-boards')
      await page.keyboard.press('Escape')
      await page.goto(`${base}/proposals`)
      await page.getByText(en ? 'Changes waiting for a decision.' : '等待决定的更改。', { exact: false }).waitFor()
      await page.getByRole('status', { name: en ? '6 reviews waiting' : '6 项待审' }).filter({ visible: true }).first().waitFor()
      await fits(page)
      await shot(page, 'proposals-intro')
      assert.deepEqual(world.errors, [])
    } finally { await page.close() }
  })

  test(`A chosen Board is never dropped for every Task, and an unread count is unknown (${tag})`, async () => {
    const { page, world } = await open(variant, { spacesDown: true })
    const chosen = `/tasks?board=${family.id}~board-${family.id}-0`
    const reads = path => world.calls.filter(call => call.path === path).length
    const retry = page.getByRole('alert').getByRole('button', { name: en ? 'Try again' : '重试' })
    try {
      // The memberships cannot be read: nothing is listed for the Board, then only its own Space's Tasks.
      await page.goto(base + chosen)
      await page.getByRole('alert').filter({ hasText: en ? 'Could not check your spaces' : '未能检查你的空间' }).waitFor()
      await fits(page)
      await shot(page, 'tasks-board-unchecked')
      world.spacesDown = false
      await retry.click()
      await page.getByText('tasks 1 in household').first().waitFor()
      assert.equal(await page.getByText('tasks 1 in team').count(), 0)
      // The person has left its Space: the Board stays chosen until they choose otherwise.
      world.memberships = [mine, lab]
      await page.reload()
      await page.getByRole('alert').filter({ hasText: en ? 'The chosen board is no longer available to you' : '所选看板已不可用' }).waitFor()
      await fits(page)
      await shot(page, 'tasks-board-unavailable')
      assert.equal(reads('/me/lists/tasks'), 0)
      await page.getByRole('button', { name: en ? 'Unavailable board' : '不可用的看板' }).click()
      await page.getByRole('option', { name: 'All boards' }).click()
      await page.getByText('tasks 1 in team').first().waitFor()
      assert.equal(new URL(page.url()).search, '')
      // No Space answers: every one is named, and the count is unknown.
      Object.assign(world, { refusing: new Set([mine.id]), failing: new Set([lab.id]), listsDown: true })
      await page.reload()
      const boards = page.getByRole('alert').filter({ hasText: en ? /Could not read the boards of .*North Lab/ : /未能读取.*North Lab.*的看板/ })
      await boards.waitFor()
      await page.getByRole('status', { name: en ? 'Pending reviews could not be fully counted, so some may be waiting' : '未能完整统计待审数量，可能还有待审内容' }).filter({ visible: true }).first().waitFor()
      await fits(page)
      await shot(page, 'tasks-none-answered')
      assert.deepEqual(world.errors, [])
    } finally { await page.close() }
  })

  test(`Reading keeps two Spaces' copies apart, and starts again once a Space is left (${tag})`, async () => {
    const { page, world } = await open(variant, { readingPage: 3 })
    const warnings = []
    page.on('console', message => { if (message.type() === 'error') warnings.push(message.text()) })
    try {
      // The preview stands beside the list only where there is room for both.
      if (variant.width > 640) await page.setViewportSize({ width: 1680, height: 900 })
      await page.goto(`${base}/library/reading`)
      const row = kind => page.locator('[data-reading-row]').filter({ hasText: `Reading 1 in ${kind}` })
      await row(home).focus()
      if (variant.width > 640) {
        const preview = page.getByRole('complementary', { name: en ? 'Preview' : '预览' })
        await preview.getByRole('heading', { name: `Reading 1 in ${home}` }).waitFor()
        assert.match(await preview.getByRole('link').getAttribute('href'), new RegExp(`^/spaces/${family.id}/library/items/item-${family.id}-0`))
      }
      assert.equal(await page.locator('[data-preview-selected]').count(), 1)
      await fits(page)
      await shot(page, 'reading-copies')
      await row(home).getByRole('button', { name: en ? 'Mark read' : '标为已读' }).click()
      for (let tries = 0; tries < 50 && !world.writes.length; tries++) await page.waitForTimeout(50)
      assert.deepEqual([world.writes[0].space, world.writes[0].body.item_id], [family.id, `item-${family.id}-0`])
      // The fixture refuses the write; read the list again from its first page.
      await page.reload()
      await row(home).waitFor()
      world.memberships = [mine, lab]
      await page.getByRole('button', { name: en ? 'Load more' : '加载更多' }).click()
      await row(home).waitFor({ state: 'detached' })
      await row(team).waitFor()
      assert.equal(await page.locator('[data-reading-row]').count(), 3)
      await page.getByRole('button', { name: en ? 'Load more' : '加载更多' }).click()
      await page.getByText(`Reading 2 in ${team}`).filter({ visible: true }).first().waitFor()
      assert.equal(await page.locator('[data-reading-row]').count(), 4)
      assert.equal(await page.locator('[data-reading-row]').filter({ hasText: `in ${home}` }).count(), 0)
      await shot(page, 'reading-restarted')
      assert.deepEqual(warnings.filter(text => text.includes('same key')), [])
      assert.deepEqual(world.errors, [])
    } finally { await page.close() }
  })

  test(`Knowledge says when there is no Space, or the Spaces could not be read (${tag})`, async () => {
    const { page, world } = await open(variant, { memberships: [] })
    try {
      await page.goto(`${base}/knowledge/home`)
      await page.getByText(en ? 'No space to show' : '没有可显示的空间').waitFor()
      await shot(page, 'knowledge-no-space')
      world.spacesDown = true
      await page.reload()
      const failed = page.getByRole('main').getByRole('alert')
      await failed.waitFor()
      await shot(page, 'knowledge-failed')
      world.spacesDown = false
      world.memberships = [mine, lab]
      await page.getByRole('main').getByRole('button', { name: en ? 'Try again' : '重试' }).click()
      await page.getByText('Note 1 in team').first().waitFor()
      assert.deepEqual(world.errors, [])
    } finally { await page.close() }
  })
}
