import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The personal Information Center on the built app with synthetic APIs: reached from the Global Rail
// (desktop) or the More menu (phone); recommended results with reasons and provenance merged across two
// Spaces, a result whose Source forbids model egress, an unavailable Space; My follows with a merged topic,
// a paused Project topic, a failed check distinguished from "nothing new", a Project supply and the
// Organise and Supply dialogs (cross-Space supply explains the gap). A long list re-read late after Read → Back
// returns to its place in the Shell's scrolling main; a direct detail link is read by its key. The Project's
// Information tab reuses every view, the in-place detail and the merged library search, each read scoped to the
// Project by the server; an older `tab=library` link still lands there. The person-scoped reads never carry a
// browsed Space. The fixtures scope a Project read as the server does (only that Project's follows, copies, search
// places and library origins), filters cleared while switching tab keep both changes, and the five view tabs stay
// separate, spaced controls at every width.
const home = 'space-home', team = 'space-team', me = 'user-me', now = '2026-12-18T09:00:00Z'
const shots = process.env.INFORMATION_CENTER_SHOTS ?? '/tmp/rainver-information-center-shots'
const budget = { requests_per_run: 3, items_per_source: 20 }
const rel = (id, kind, from, to, extra = {}) => ({ id, kind, from, to, status: 'active', reason: null, created_by: 'person', created_at: now, revoked_at: null, revoked_by: null, readable: true, ...extra })
const memRef = { space_id: home, goal_id: 'g-mem' }, oldRef = { space_id: home, goal_id: 'g-old' }
const follow = (goal_id, patch) => ({ goal_id, space: { id: home, name: 'Personal', type: 'personal' }, project: null, title: null, summary: null, manager: { kind: 'you', name: null },
  scope: 'personal', status: 'running', can_manage: true, sources: [{ source_connection_id: 'src-arxiv', name: 'arXiv', shareable: true, health: 'ok', error: null }], interval_seconds: 86400, budget,
  usage: { planning_attempts: 1, planning_attempt_limit: 6 }, follow_state: null, relations: [], supplies: [], merged: false, ...patch })
const follows = [
  follow('g-mem', { title: 'AI Agent long-term memory and multi-agent collaboration, approaches usable in Rainver',
    // src-hidden: a Source this topic uses that the person does not read (the server leaves it unnamed).
    sources: [{ source_connection_id: 'src-arxiv', name: 'arXiv', shareable: true, health: 'ok', error: null }, { source_connection_id: 'src-blog', name: 'Paid newsletter', shareable: false, health: 'ok', error: null },
      { source_connection_id: 'src-hidden', name: null, shareable: false, health: 'needs_permission', error: 'source_unavailable' }],
    follow_state: { results: { last_outcome: 'new_items', last_new_items: 4, last_checked_at: '2026-12-18T06:00:00Z', next_check_at: '2026-12-19T06:00:00Z' } },
    relations: [rel('r-1', 'merged_into', oldRef, memRef)],
    supplies: [{ id: 'sg-1', space_id: home, goal_id: 'g-mem', target_project_id: 'p-notes', target_project_name: 'Rainver design notes', conditions: { selection: 'important', source_connection_ids: ['src-arxiv'] }, status: 'active', created_at: now, revoked_at: null, supplied_count: 3, state: 'supplying' }] }),
  follow('g-old', { title: 'Agent memory', merged: true, relations: [rel('r-1', 'merged_into', oldRef, memRef)],
    follow_state: { results: { last_outcome: 'no_new', last_new_items: 0, last_checked_at: '2026-12-18T05:00:00Z', next_check_at: '2026-12-19T05:00:00Z' } } }),
  follow('g-team', { space: { id: team, name: 'Lab team', type: 'team' }, project: { id: 'p-thesis', name: 'Thesis' }, scope: 'project', status: 'paused', title: 'Multi-agent planning benchmarks',
    manager: { kind: 'other', name: 'Alex' }, can_manage: false, interval_seconds: 604800, sources: [{ source_connection_id: 'src-team', name: 'Lab feed', shareable: false, health: 'error', error: 'Feed returned 503' }],
    follow_state: { results: { last_outcome: 'failed', last_new_items: 0, last_checked_at: '2026-12-17T08:00:00Z', next_check_at: null } } }),
]
// The Project's own follow and result: the Project view must show these and nothing of the person's other Projects.
const notes = { id: 'p-notes', name: 'Rainver design notes' }
follows.push(follow('g-notes', { title: 'Design notes reading list', scope: 'project', project: notes }))
const prov = (space_id, space_name, goal_id, goal_title, source_name, extra = {}) => ({ space_id, space_name, source_item_id: `si-${goal_id}-${source_name}`, goal_id, goal_title, project: null,
  source_connection_id: `src-${source_name}`, source_name, selection_status: 'important', delivery_kind: 'new_publication', collected_at: '2026-12-18T06:00:00Z', full_access: true, reader_path: `/spaces/${space_id}/library/read/x`, ...extra })
const items = [
  { key: 'k1', title: 'Hierarchical episodic memory for long-running LLM agents', url: 'https://example.test/papers/hem', published_at: '2026-12-16T00:00:00Z', first_collected_at: '2026-12-17T06:00:00Z',
    recommended: true, reason: { kind: 'important', topic: follows[0].title, text: 'Describes a write-back memory layer close to how Rainver keeps memory proposals.' }, external_model_allowed: true,
    provenance: [prov(home, 'Personal', 'g-mem', follows[0].title, 'arxiv'), prov(team, 'Lab team', 'g-team', 'Multi-agent planning benchmarks', 'team', { project: { id: 'p-thesis', name: 'Thesis' }, full_access: false, reader_path: null }),
      prov(team, 'Lab team', 'g-team2', 'Agent memory reading group', 'lab-wiki', { project: { id: 'p-thesis', name: 'Thesis' } })],
    read_path: `/spaces/${home}/library/read/x`, ranking: { score: 7, factors: ['important', 'several_topics', 'your_topic'],
      personal: { adjustment: 3, feedback: null, reasons: [{ target: 'topic', id: 'g-mem', name: 'Agent memory', basis: 'learned', weight: 1 }, { target: 'source', id: 'src-arxiv', name: 'arxiv', basis: 'setting', weight: 2 }] } } },
  { key: 'k2', title: 'Coordinating agent teams with shared blackboards', url: 'https://example.test/blog/blackboard', published_at: null, first_collected_at: '2026-12-18T06:00:00Z',
    recommended: true, reason: { kind: 'new_publication', topic: follows[0].title, text: null }, external_model_allowed: false,
    provenance: [prov(home, 'Personal', 'g-mem', follows[0].title, 'blog')], read_path: `/spaces/${home}/library/read/x`, ranking: { score: 3, factors: ['new_or_changed', 'your_topic'] } },
]
// k1 as the Project reads it: only the copy collected for this Project (its other copies belong to other places).
const projectItems = [{ ...items[0], provenance: [prov(home, 'Personal', 'g-notes', 'Design notes reading list', 'arxiv', { project: notes })], ranking: { score: 4, factors: ['important'] } }]
const all = [...items, { ...items[1], key: 'k3', title: 'Weekly digest: agent frameworks', recommended: false, reason: null, external_model_allowed: true }]
// A long first page of All results, so the workspace (not the window) scrolls and the place to come back to is deep.
const longAll = [...all, ...Array.from({ length: 24 }, (_, i) => ({ ...all[2], key: `f${i}`, title: `Earlier result ${i + 1}: agent tooling notes` }))]
const secondPage = { ...all[2], key: 'k4', title: 'Second page: agent memory survey' }
const live = (project, item_type, extra = {}) => ({ space_id: home, space_name: 'Personal', project, source_item_id: `si-${item_type}-${project?.id ?? 'me'}`, item_type, full_access: true, reader_path: `/spaces/${home}/library/read/x`, collected_at: now, freshness: 'live', trust: 'original_permission', ...extra })
const kept = (entry_id, captured_at, version_count) => ({ entry_id, space_id: home, space_name: 'Personal', captured_at, version_count, freshness: 'retained', trust: 'public_capture' })
const searchResults = [
  { key: 'url:hem', title: 'Hierarchical episodic memory for long-running LLM agents', url: 'https://example.test/papers/hem', published_at: '2026-12-16T00:00:00Z', first_seen_at: '2026-12-10T06:00:00Z', last_seen_at: now,
    retained: [kept('e-1', '2026-12-10T06:00:00Z', 2)], retainedProjects: ['p-notes'], live: [live(notes, 'external_url'), live({ id: 'p-thesis', name: 'Thesis' }, 'external_url', { space_id: team, space_name: 'Lab team', source_item_id: 'si-thesis' })],
    freshness: 'live', trust: 'original_permission', read_status: 'read', progress: 0.6, favorite: true },
  { key: 'item:upload', title: 'Memory design review (uploaded PDF)', url: null, published_at: null, first_seen_at: now, last_seen_at: now, retained: [], retainedProjects: [], live: [live(notes, 'file')],
    freshness: 'live', trust: 'original_permission', read_status: 'unread', progress: 0.25, favorite: false },
  { key: 'url:old', title: 'Kept only: agent memory benchmarks 2025', url: 'https://example.test/old', published_at: null, first_seen_at: '2026-11-01T06:00:00Z', last_seen_at: '2026-11-01T06:00:00Z',
    retained: [kept('e-2', '2026-11-01T06:00:00Z', 1)], retainedProjects: [], live: [], freshness: 'retained', trust: 'public_capture', read_status: 'unread', progress: 0, favorite: false },
]

// The fixtures scope like the server: a Project read (`space_id` + `project_id`) returns only that Project's follows,
// copies, search places and library origins, so the page is checked against what it would really receive.
const inScope = (url, spaceId, projectId) => (!url.searchParams.get('space_id') || spaceId === url.searchParams.get('space_id')) && (!url.searchParams.get('project_id') || projectId === url.searchParams.get('project_id'))
const scopedItems = (url, list) => url.searchParams.get('project_id') ? projectItems.filter(item => list.some(other => other.key === item.key)) : list
const scopedSearch = url => searchResults.flatMap(({ retainedProjects, ...result }) => {
  if (!url.searchParams.get('project_id')) return [result]
  const liveHere = result.live.filter(copy => inScope(url, copy.space_id, copy.project?.id ?? null))
  const keptHere = retainedProjects.includes(url.searchParams.get('project_id')) ? result.retained : []
  return liveHere.length || keptHere.length ? [{ ...result, live: liveHere, retained: keptHere, freshness: liveHere.length ? 'live' : 'retained' }] : []
})
const recEvidence = (read, starred, ignored = 0) => ({ read, starred, more_like_this: 0, not_interested: 0, ignored })
const recommendationPreferences = {
  scope: null,
  reset_at: null,
  topics: [
    { goal_id: 'g-mem', space_id: home, space_name: 'Personal', title: 'Agent memory', project: null, setting: 'learned', learned_weight: 1, effective_weight: 1, evidence: recEvidence(3, 0) },
    { goal_id: 'g-team', space_id: team, space_name: 'Lab team', title: 'Multi-agent planning benchmarks', project: { id: 'p-thesis', name: 'Thesis' }, setting: 'learned', learned_weight: -1, effective_weight: -1, evidence: recEvidence(0, 0, 2) },
  ],
  sources: [{ source_connection_id: 'src-arxiv', space_id: home, space_name: 'Personal', name: 'arxiv', setting: 'more', learned_weight: 0, effective_weight: 2, evidence: recEvidence(1, 1) }],
  feedback: [{ key: 'url:https://example.test/old-survey', title: 'Agent survey I did not want', signal: 'not_interested', created_at: '2026-12-17T08:00:00Z' }],
  hidden_feedback: 0,
}
// The server's answer for the Project tab: only that Project's topic and Source; the person's other marks are counted.
const projectRecommendationPreferences = {
  scope: { space_id: home, project_id: 'p-notes' },
  reset_at: null,
  topics: [{ goal_id: 'g-notes', space_id: home, space_name: 'Personal', title: 'Design notes reading list', project: { id: 'p-notes', name: 'Rainver design notes' }, setting: 'learned', learned_weight: 0, effective_weight: 0, evidence: recEvidence(0, 0) }],
  sources: [{ source_connection_id: 'src-notes', space_id: home, space_name: 'Personal', name: 'Design feed', setting: 'learned', learned_weight: 0, effective_weight: 0, evidence: recEvidence(0, 0) }],
  feedback: [],
  hidden_feedback: 1,
}
// The person's own alerts: one keyword condition and one urgent paused Source condition, two recent alerts and one
// alert on a result no longer readable (counted only).
const alertsOverview = {
  settings: { proactive: true, quiet_hours: { enabled: true, start: '22:00', end: '07:00', time_zone: 'Asia/Shanghai' }, urgent_during_quiet: true, channels: { in_app: true, wechat: false, wechat_connected: false, email_available: false } },
  rules: [
    { id: 'ar-1', kind: 'keyword', status: 'active', urgent: false, goal_id: 'g-mem', source_connection_id: null, space_id: home, keyword: 'deadline', target_name: 'Agent memory', available: true, created_at: now, updated_at: now },
    { id: 'ar-2', kind: 'source', status: 'paused', urgent: true, goal_id: null, source_connection_id: 'src-arxiv', space_id: home, keyword: null, target_name: 'arXiv', available: true, created_at: now, updated_at: now },
  ],
  alerts: [
    { id: 'al-1', basis: 'rule', rule_id: 'ar-1', reason: 'keyword', priority: 'normal', status: 'sent', key: 'k1', title: 'Hierarchical episodic memory for long-running LLM agents', space_id: home, goal_id: 'g-mem', created_at: now, due_at: null, sent_at: now },
    { id: 'al-2', basis: 'proactive', rule_id: null, reason: 'deadline', priority: 'high', status: 'held', key: 'k2', title: 'Workshop on agent memory: submissions close Friday', space_id: home, goal_id: 'g-mem', created_at: now, due_at: '2026-12-18T23:00:00Z', sent_at: null },
  ],
  hidden_alerts: 1,
}
async function fixtures(page, state) {
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', ''), method = route.request().method()
    if (path.startsWith('/me/information-center') && route.request().headers()['x-rainver-space-id']) state.spaceHeaders.push(path)
    let data
    if (state.delay && path === '/me/information-center/items') await new Promise(resolve => setTimeout(resolve, state.delay))
    if (path === '/me') data = { id: me, name: 'Jamie', email: `${me}@example.test`, default_space_id: home, instance_role: 'user', is_instance_admin: false }
    else if (path === '/me/spaces') data = [{ id: home, name: 'Personal', type: 'personal', role: 'owner' }, { id: team, name: 'Lab team', type: 'team', role: 'member' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/me/agent-attention/snapshot') data = { type: 'attention.snapshot', seq: 1, version: 'ic', unread_count: 0, page: { items: [], total: 0, limit: 100, offset: 0 }, notices: [] }
    else if (path === '/me/agent-attention/stream') return route.fulfill({ status: 503, body: '' })
    else if (path === '/me/information-center/follows') { state.followsQueries.push(url.search); data = { follows: follows.filter(f => inScope(url, f.space.id, f.project?.id ?? null)), unavailable_spaces: [] } }
    // A detail opened by its key is read on its own (`key=`), whatever page or view the list shows.
    else if (path === '/me/information-center/items' && url.searchParams.get('key')) { state.keyQueries.push(url.search); data = { items: scopedItems(url, [...longAll, secondPage]).filter(item => item.key === url.searchParams.get('key')), unavailable_spaces: [], truncated: false, next_cursor: null } }
    else if (path === '/me/information-center/items') { state.queries.push(url.search); if (url.searchParams.get('project_id') && !url.searchParams.get('space_id')) return route.fulfill({ status: 422, json: { detail: 'project_id requires space_id' } })
      const scoped = Boolean(url.searchParams.get('project_id'))
      data = url.searchParams.get('cursor') ? { items: scoped ? [] : [secondPage], unavailable_spaces: [], truncated: false, next_cursor: null } : { items: scopedItems(url, url.searchParams.get('view') === 'all' ? longAll : items), unavailable_spaces: scoped ? [] : ['space-gone'], truncated: !scoped && url.searchParams.get('view') === 'all', next_cursor: !scoped && url.searchParams.get('view') === 'all' ? 'page-2' : null } }
    else if (path === '/me/information-library/search') { state.searchQueries.push(url.search); data = { results: scopedSearch(url), next_cursor: null } }
    else if (path === '/me/information-center/relations') data = { relations: [follows[0].relations[0]] }
    else if (path === '/me/information-center/similar') data = { matches: [{ goal_id: 'g-mem', space_id: home, title: follows[0].title, score: 0.62, status: 'active', scope: 'personal', project_id: null, can_manage: true }] }
    else if (path === '/projects/p-notes') data = { id: 'p-notes', space_id: home, name: 'Rainver design notes', status: 'active', current_user_can_read: true, current_user_can_write: true, owner_user_id: me }
    else if (path === '/projects/p-notes/folders') data = { items: [], total: 0, limit: 200, offset: 0 }
    else if (path === '/projects/p-notes/overview') data = { project: { id: 'p-notes', name: 'Rainver design notes', status: 'active' }, brief: null, attention: [] }
    else if (path === '/sources/goals') data = { goals: [] }
    // The Project frame's mainline Room (every Project has one, ADR 0018).
    else if (path === '/rooms/room-notes/conversations') data = { items: [], total: 0, limit: 100, offset: 0 }
    else if (path === '/projects/p-notes/mainline-room') data = { room: { id: 'room-notes', project_id: 'p-notes', space_id: home, title: 'Rainver design notes' }, joined: true, viewer_can_write: true }
    else if (path === '/projects/p-notes/information-supply') data = { truncated: false, items: [{ source_item_id: 'si-1', title: items[0].title, url: items[0].url, published_at: null, collected_at: now, supplied_by: 'Jamie', supplied_by_all: ['Jamie'], grant_id: 'sg-1', grant_ids: ['sg-1'] }], supplies: [{ grant_id: 'sg-1', supplied_by: 'Jamie', selection: 'important', state: 'supplying', supplied_count: 1 }, { grant_id: 'sg-2', supplied_by: 'Alex', selection: 'all', state: 'paused_access', supplied_count: 0 }] }
    else if (path === `/spaces/${home}/projects/p-notes/reading`) { state.readingQueries.push(url.search); data = { items: [{ key: 'r-1', source_item_id: 'si-1', source_item_ids: ['si-1'], title: items[0].title, source_uri: items[0].url, occurred_at: null, summary: null, access_level: 'full', reader_origin: 'project', read_status: 'unread', dismissed: false, favorite: false, available_at: now, topics: [], material_links: [], contributions: [{ delivery_id: 'supply:sg-1', source_item_id: 'si-1', kind: 'project_supply', project_id: 'p-notes', project_name: 'Rainver design notes', digest_id: null, digest_date: null, timezone: null, available_at: now, position: 0, section: null, summary: null, rationale: null, supplied_by: 'Jamie' }] }], total: 1, next_cursor: null } }
    else if (path === '/me/information-library' && method === 'GET') { state.libraryQueries.push(url.search); data = { entries: [{ id: 'e-1', space_id: home, space_name: 'Personal', space_kind: 'personal', title: 'Kept: hierarchical episodic memory', url: 'https://example.test/papers/hem', status: 'retained', basis: 'follow', published_at: null, first_retained_at: now, last_collected_at: now, recollected_at: null, version_count: 1, byte_size: 900, excerpt: 'A write-back memory layer.', read_status: 'read', favorite: false, origins: [{ source_item_id: 'si-1', basis: 'follow', goal_id: 'g-notes', project_id: 'p-notes', project_name: 'Rainver design notes', source_name: 'arxiv', source_url: null, first_collected_at: now, last_collected_at: now }], same_text_entry_ids: [], scope_partial: false }], next_cursor: null, usage: { entries: 1, versions: 1, text_bytes: 900, stored_bytes: 600 } } }
    // The server filters by the requested Space/Project before paging (as `readSources` does); the page never filters.
    else if (path === '/me/information-center/sources') { state.sourcesQueries.push(url.search); const all = [
      { source_connection_id: 'src-notes', name: 'Design feed', provider: 'RSS', space: { id: home, name: 'Personal', type: 'personal' }, project: { id: 'p-notes', name: 'Rainver design notes' }, scope: 'project', owner: { kind: 'you', name: null }, status: 'active', repair_status: 'ok', access_level: 'full', account: 'none', used: true, state: 'healthy', problem: null, stats: { items: 4, channels: 1, last_collected_at: now, last_success_at: now, failures: 0, next_check_at: null }, follows: [], changes: [], duplicates: [], manage_path: '/sources/src-notes' },
      { source_connection_id: 'src-other', name: 'Unrelated personal feed', provider: 'RSS', space: { id: home, name: 'Personal', type: 'personal' }, project: null, scope: 'personal', owner: { kind: 'you', name: null }, status: 'active', repair_status: 'ok', access_level: 'full', account: 'none', used: true, state: 'healthy', problem: null, stats: { items: 2, channels: 1, last_collected_at: now, last_success_at: now, failures: 0, next_check_at: null }, follows: [], changes: [], duplicates: [], manage_path: null },
      { source_connection_id: 'src-team', name: 'Lab feed', provider: 'RSS', space: { id: team, name: 'Lab team', type: 'team' }, project: { id: 'p-thesis', name: 'Thesis' }, scope: 'project', owner: { kind: 'other', name: 'Alex' }, status: 'active', repair_status: 'failing', access_level: 'summary', account: null, used: true, state: 'failing', problem: { kind: 'failing', code: 'source_execution_failed', resolvable_by: 'source_owner', repair_path: null }, stats: { items: 12, channels: 1, last_collected_at: '2026-12-17T08:00:00Z', last_success_at: '2026-12-15T08:00:00Z', failures: 3, next_check_at: null }, follows: [{ goal_id: 'g-team', title: 'Multi-agent planning benchmarks', status: 'paused', binding_status: 'active', health: 'error', error: 'Feed returned 503', preference: 'none', preference_by: null, can_manage: false, latest_change_id: null }], changes: [], duplicates: [], manage_path: null },
    ]; const projectId = url.searchParams.get('project_id'), spaceId = url.searchParams.get('space_id')
      const scoped = all.filter(s => (!spaceId || s.space.id === spaceId) && (!projectId || s.project?.id === projectId))
      data = { sources: scoped, counts: { total: scoped.length, used: scoped.length, unused: 0, paused: 0, attention: scoped.filter(s => s.problem).length }, unavailable_spaces: [], truncated: false, next_cursor: null } }
    else if (path === '/projects') data = { items: [{ id: 'p-notes', space_id: home, name: 'Rainver design notes', status: 'active' }], total: 1, limit: 200, offset: 0 }
    // The person's own recommendation preferences: read and written only through their own endpoints.
    else if (path === '/me/information-center/recommendations/preferences' && method === 'GET') { state.preferencesQueries.push(url.search); data = url.searchParams.get('project_id') === 'p-notes' && url.searchParams.get('space_id') === home ? projectRecommendationPreferences : recommendationPreferences }
    else if (path.startsWith('/me/information-center/recommendations/') && method === 'POST') {
      const body = route.request().postDataJSON()
      state.recommendationWrites.push({ path, body })
      return route.fulfill({ json: { status: 'succeeded', data: path.endsWith('/shown') ? { recorded: body.keys.length } : path.endsWith('/reset') ? { reset_at: now } : path.endsWith('/feedback') ? body : { target: body.target, id: body.id, setting: body.setting } } })
    }
    else if (path === '/me/information-center/alerts' && method === 'GET') data = alertsOverview
    else if (path.startsWith('/me/information-center/alerts/') && method === 'POST') {
      const body = route.request().postDataJSON()
      state.alertWrites.push({ path, body })
      const rule = alertsOverview.rules.find(r => path.includes(r.id))
      return route.fulfill({ json: { status: 'succeeded', data: path.endsWith('/settings') ? { settings: alertsOverview.settings } : path.endsWith('/cancel') ? { rule_id: rule.id, cancelled: true } : { rule: { ...(rule ?? alertsOverview.rules[0]), ...body } } } })
    }
    else if (method !== 'GET') { state.writes.push(path); return route.fulfill({ status: 405, json: { detail: 'No writes in this fixture' } }) }
    else return route.fulfill({ status: 404, json: { detail: `Unavailable in information center fixture: ${path}` } })
    return route.fulfill({ json: data })
  })
}

let server, browser, baseUrl = process.env.LAYOUT_BASE_URL
before(async () => {
  await mkdir(shots, { recursive: true })
  if (!baseUrl) { server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } }); baseUrl = `http://127.0.0.1:${server.httpServer.address().port}` }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })
async function capture(page, name) {
  await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.deepEqual(await page.getByText('Unavailable in information center fixture:', { exact: false }).allTextContents(), [], 'No fixture API errors on the visible surface')
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }))
  assert.ok(size.content <= size.width + 1, JSON.stringify(size))
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true })
}
/** The five view tabs are separate, spaced, fully visible controls at every width (wrapping on a phone). */
async function tabsLayout(page, label) {
  const boxes = await page.getByRole('tablist').last().getByRole('tab').evaluateAll(tabs => tabs.map(tab => {
    const r = tab.getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, fits: tab.scrollWidth <= tab.clientWidth + 1 }
  }))
  assert.equal(boxes.length, 5, label)
  const viewport = await page.evaluate(() => document.documentElement.clientWidth)
  for (const [i, box] of boxes.entries()) {
    // A phone gets 44px touch targets (UI_STYLE_GUIDE); wider screens keep the shared tab size.
    const min = viewport < 640 ? 44 : 24
    assert.ok(box.fits && box.width >= Math.max(min, 40) && box.height >= min, `${label}: tab ${i} is a readable control ${JSON.stringify(box)}`)
    assert.ok(box.left >= 0 && box.right <= viewport + 1, `${label}: tab ${i} is on screen`)
    for (const other of boxes.slice(i + 1)) {
      const sameRow = Math.abs(other.top - box.top) < 4
      if (sameRow) assert.ok(other.left - box.right >= 2 || box.left - other.right >= 2, `${label}: tabs ${i} and the next keep a gap ${JSON.stringify([box, other])}`)
      else assert.ok(other.top >= box.bottom || box.top >= other.bottom, `${label}: wrapped rows do not overlap`)
    }
  }
}
const L = {
  en: { projectInformation: 'Information', library: 'My library', sources: 'All Sources', search: 'Search', merged: 'Live copies keep their own permission', openAll: 'Open in Information Center', current: 'Current', keptCopy: 'Kept copy', nav: 'Information', more: 'More', title: 'Information Center', all: 'All results', follows: 'My follows', relate: 'Organise', supply: 'Supply a Project', noModel: 'model', topic: 'Topic', showMore: 'Show more', supplied: 'Supplied by members’ follows', openMaterials: 'Open supplied items in Materials', suppliedBy: 'Supplied by Jamie', addToNote: 'Add to note', keepOrigin: 'Which copy to keep', space: 'Space', anySpace: 'All Spaces', teamTopic: 'Topic: Multi-agent planning benchmarks', teamSource: 'Details of the Source Lab feed', viewOnly: 'Only its owner or a Space admin', read: 'Read', exampleUrl: 'Follow https://arxiv.org/list/cs.RO/new for new robotics papers', projectLibrary: 'My library', projectSources: 'All Sources',
    forYou: 'For you: you often read Agent memory', notInterested: 'Not interested', markedLower: 'Shown lower from now on.', undo: 'Undo', preferences: 'Your preferences',
    preferenceFor: name => `Preference for ${name}`, showLess: 'Show less', resetPreferences: 'Reset preferences', resetConfirm: 'Reset', done: 'Done', alerts: 'Alerts', pause: 'Pause', alertKind: 'Condition', alertKindSource: 'New results from a Source', alertSource: 'Source', pickSource: 'Choose a Source', editKeyword: 'Edit keyword', keywordInput: 'Keyword for this condition', saveKeyword: 'Save keyword', keywordNote: 'checked again against the new keyword', projectPrefs: "Showing only this Project's topics", projectReset: "not only this Project's" },
  'zh-CN': { projectInformation: '信息', library: '我的信息库', sources: '全部来源', search: '搜索', merged: '实时内容保持原有权限', openAll: '在信息中心打开', current: '当前', keptCopy: '留存副本', nav: '信息中心', more: '更多', title: '信息中心', all: '全部结果', follows: '我的关注', relate: '整理', supply: '供给项目', noModel: '模型', topic: '主题', showMore: '显示更多', supplied: '成员关注供给的资料', openMaterials: '在资料中查看供给条目', suppliedBy: '由 Jamie 供给', addToNote: '加入笔记', keepOrigin: '选择要留存的出处', space: '空间', anySpace: '全部空间', teamTopic: '主题：Multi-agent planning benchmarks', teamSource: '来源 Lab feed 的详情', viewOnly: '只有所有者或空间管理员', read: '阅读', exampleUrl: '关注 https://arxiv.org/list/cs.RO/new 的机器人新论文', projectLibrary: '我的信息库', projectSources: '全部来源',
    forYou: '为你调整：你常读 Agent memory', notInterested: '不感兴趣', markedLower: '之后会排在更后面。', undo: '撤销', preferences: '我的偏好',
    preferenceFor: name => `${name} 的偏好`, showLess: '少推荐', resetPreferences: '重置偏好', resetConfirm: '重置', done: '完成', alerts: '提醒', pause: '暂停', alertKind: '条件', alertKindSource: '来源中的新结果', alertSource: '来源', pickSource: '选择来源', editKeyword: '修改关键词', keywordInput: '这个条件的关键词', saveKeyword: '保存关键词', keywordNote: '按新关键词重新核对', projectPrefs: '这里只列出本项目的关注', projectReset: '而不只是本项目的' },
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 900, 1280]) {
  test(`Information Center: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const state = { writes: [], alertWrites: [], recommendationWrites: [], preferencesQueries: [], queries: [], spaceHeaders: [], readingQueries: [], libraryQueries: [], sourcesQueries: [], searchQueries: [], followsQueries: [], keyQueries: [], delay: 0 }
    await fixtures(page, state)
    // The first batch of results the Recommended list really showed (recorded once they are on screen).
    const firstShown = page.waitForResponse(r => r.url().includes('/recommendations/shown'), { timeout: 30000 })
    const light = async () => { if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light')) }
    const t = L[locale]
    try {
      await page.goto(`${baseUrl}/settings`)
      await light()
      if (width < 768) {
        await page.getByRole('button', { name: t.more }).click()
        await page.getByRole('dialog').getByRole('link', { name: t.nav, exact: true }).click()
      } else {
        await page.getByRole('navigation', { name: locale === 'en' ? 'Global navigation' : '全局导航', exact: true }).getByRole('link', { name: t.nav, exact: true }).click()
      }
      await page.waitForURL(/\/information$/)
      await page.getByRole('heading', { level: 1, name: t.title }).last().waitFor()
      await page.getByText('Hierarchical episodic memory', { exact: false }).waitFor()
      // A result merged from several readable origins asks which copy to keep.
      await page.getByRole('button', { name: t.keepOrigin }).first().waitFor()
      await capture(page, `recommended-${locale}-${theme}-${width}`)
      await tabsLayout(page, `global ${width}`)

      // Recommended explains the person's own adjustments and takes feedback on a result, which can be undone.
      await page.getByText(t.forYou, { exact: false }).first().waitFor()
      const firstRow = page.getByRole('listitem').filter({ hasText: 'Hierarchical episodic memory' }).first()
      const posted = (end) => page.waitForResponse(r => r.url().includes(`/recommendations/${end}`) && r.request().method() === 'POST')
      const marked = posted('feedback')
      await firstRow.getByRole('button', { name: t.notInterested }).click()
      await marked
      await firstRow.getByText(t.markedLower).waitFor()
      assert.deepEqual(state.recommendationWrites.filter(w => w.path.endsWith('/feedback')).at(-1)?.body, { key: 'k1', signal: 'not_interested' })
      const undone = posted('feedback')
      await firstRow.getByRole('button', { name: t.undo }).click()
      await undone
      await firstRow.getByRole('button', { name: t.notInterested, pressed: false }).waitFor()
      assert.deepEqual(state.recommendationWrites.filter(w => w.path.endsWith('/feedback')).at(-1)?.body, { key: 'k1', signal: null })
      // Only results really shown on screen are recorded, in a batch.
      await firstShown
      const shown = state.recommendationWrites.filter(w => w.path.endsWith('/shown')).flatMap(w => w.body.keys)
      assert.ok(shown.includes('k1'), JSON.stringify(state.recommendationWrites))
      // The preferences open from Recommended: evidence, weights, settings, marked results and reset.
      await page.getByRole('button', { name: t.preferences }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByText('Multi-agent planning benchmarks').waitFor()
      await dialog.getByText('Agent survey I did not want').waitFor()
      await capture(page, `recommendation-preferences-${locale}-${theme}-${width}`)
      const box = await dialog.boundingBox()
      assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1, `preferences dialog fits ${width}: ${JSON.stringify(box)}`)
      await dialog.getByRole('button', { name: t.preferenceFor('Agent memory') }).click()
      const saved = posted('preferences')
      await page.getByRole('option', { name: t.showLess }).click()
      await saved
      await dialog.getByText('Agent memory').waitFor()
      assert.deepEqual(state.recommendationWrites.filter(w => w.path.endsWith('/preferences')).at(-1)?.body, { target: 'topic', space_id: home, id: 'g-mem', setting: 'less' })
      await dialog.getByRole('button', { name: t.resetPreferences }).click()
      const reset = posted('reset')
      await page.getByRole('button', { name: t.resetConfirm, exact: true }).click()
      await reset
      // The footer's own button has a name of its own, distinct from the dialog's corner close control.
      await dialog.getByRole('button', { name: t.done, exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
      assert.ok(state.recommendationWrites.some(w => w.path.endsWith('/reset') && w.body.confirm === true), JSON.stringify(state.recommendationWrites))

      // Alerts open from the header: settings, the person's conditions (pause / resume), recent alerts.
      await page.getByRole('button', { name: t.alerts, exact: true }).click()
      const alerts = page.getByRole('dialog')
      await alerts.getByText('Workshop on agent memory', { exact: false }).waitFor()
      assert.match(page.url(), /alerts=open/)
      await capture(page, `alerts-${locale}-${theme}-${width}`)
      const alertsBox = await alerts.boundingBox()
      assert.ok(alertsBox && alertsBox.x >= 0 && alertsBox.x + alertsBox.width <= width + 1, `alerts dialog fits ${width}: ${JSON.stringify(alertsBox)}`)
      const paused = page.waitForResponse(r => r.url().includes('/alerts/rules/ar-1') && r.request().method() === 'POST')
      await alerts.getByRole('button', { name: t.pause, exact: true }).click()
      await paused
      assert.deepEqual(state.alertWrites.at(-1), { path: '/me/information-center/alerts/rules/ar-1', body: { status: 'paused' } })
      // A keyword condition's keyword is edited in place; the note says what waits is checked again.
      await alerts.getByRole('button', { name: t.editKeyword, exact: true }).click()
      const keywordInput = alerts.getByRole('textbox', { name: t.keywordInput, exact: true })
      await keywordInput.waitFor()
      await alerts.getByText(t.keywordNote, { exact: false }).waitFor()
      await capture(page, `alerts-keyword-${locale}-${theme}-${width}`)
      const editBox = await keywordInput.boundingBox()
      assert.ok(editBox && editBox.x >= 0 && editBox.x + editBox.width <= width + 1, `keyword input fits ${width}: ${JSON.stringify(editBox)}`)
      await keywordInput.fill('submission deadline')
      const edited = page.waitForResponse(r => r.url().includes('/alerts/rules/ar-1') && r.request().method() === 'POST')
      await alerts.getByRole('button', { name: t.saveKeyword, exact: true }).click()
      await edited
      assert.deepEqual(state.alertWrites.at(-1), { path: '/me/information-center/alerts/rules/ar-1', body: { keyword: 'submission deadline' } })
      await keywordInput.waitFor({ state: 'detached' })
      // Adding a Source condition offers only the Sources the server named: never the unnamed one.
      await alerts.getByRole('button', { name: t.alertKind, exact: true }).click()
      await page.getByRole('option', { name: t.alertKindSource, exact: true }).click()
      await alerts.getByRole('button', { name: t.alertSource, exact: true }).click()
      const sourceOptions = await page.getByRole('option').allTextContents()
      assert.deepEqual(sourceOptions.map(text => text.trim()).sort(), [t.pickSource, 'Paid newsletter', 'arXiv', 'Lab feed'].sort(), JSON.stringify(sourceOptions))
      await capture(page, `alerts-source-${locale}-${theme}-${width}`)
      await page.keyboard.press('Escape')
      await alerts.getByRole('button', { name: t.done, exact: true }).click()
      await alerts.waitFor({ state: 'detached' })
      assert.doesNotMatch(page.url(), /alerts=open/)

      await page.getByRole('tab', { name: t.all }).click()
      await page.getByText('Weekly digest', { exact: false }).waitFor()
      assert.ok(state.queries.some(query => query.includes('view=all')), JSON.stringify(state.queries))
      await page.getByRole('button', { name: t.showMore }).last().click()
      await page.getByText('Second page: agent memory survey').waitFor()
      assert.ok(state.queries.some(query => query.includes('cursor=page-2')), JSON.stringify(state.queries))

      // Filters live in the address; details open in place (side panel / phone full screen) and Back closes them.
      await page.getByRole('button', { name: t.space, exact: true }).click()
      await page.getByRole('option', { name: 'Lab team' }).click()
      await page.waitForURL(/space=space-team/)
      await page.getByRole('button', { name: 'Hierarchical episodic memory for long-running LLM agents' }).click()
      const itemPanel = page.getByRole('dialog')
      await itemPanel.getByRole('button', { name: t.teamTopic }).waitFor()
      assert.match(page.url(), /detail=item%3Ak1/)
      await capture(page, `item-detail-${locale}-${theme}-${width}`)
      await itemPanel.getByRole('button', { name: t.teamTopic }).click()
      await page.getByRole('dialog').getByRole('button', { name: t.teamSource }).waitFor()
      await capture(page, `follow-detail-${locale}-${theme}-${width}`)
      await page.getByRole('dialog').getByRole('button', { name: t.teamSource }).click()
      await page.getByRole('dialog').getByText(t.viewOnly, { exact: false }).waitFor()
      await capture(page, `source-detail-${locale}-${theme}-${width}`)
      // Each detail opened from another replaced it: one Back returns to the filtered list.
      await page.goBack()
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      assert.match(page.url(), /tab=all&space=space-team$/)

      // Leaving for the Reader and coming back keeps the filters, the open pages and the scroll position, even when the
      // re-read arrives late: the place is the Shell's scrolling main, bound before anything overflows (never the window).
      await page.getByRole('button', { name: t.showMore }).last().click()
      await page.getByText('Second page: agent memory survey').waitFor()
      const scrolled = await page.getByText('Earlier result 18', { exact: false }).evaluate(element => {
        element.scrollIntoView({ block: 'start' })
        return document.querySelector('main[data-scroll-root]').scrollTop
      })
      assert.ok(scrolled > 300, `the long list scrolls inside main (${scrolled})`)
      assert.equal(await page.evaluate(() => window.scrollY), 0)
      state.delay = 900
      // The row's own Read link is in view, so following it leaves the place unchanged.
      await page.getByRole('listitem').filter({ hasText: 'Earlier result 18:' }).last().getByRole('link', { name: t.read, exact: true }).click()
      await page.waitForURL(/library\/read/)
      // The Reader starts at its own top: coming back must scroll main again, not merely keep it.
      await page.waitForFunction(() => sessionStorage.length > 0 && document.querySelector('main[data-scroll-root]').scrollTop === 0)
      await page.goBack()
      assert.match(page.url(), /tab=all&space=space-team$/)
      await page.getByText('Second page: agent memory survey').waitFor({ timeout: 8000 })
      await page.waitForFunction(expected => Math.abs(document.querySelector('main[data-scroll-root]').scrollTop - expected) < 4, scrolled)
      state.delay = 0
      // A direct link to a result on a later page, in another view, is read by its key: no "unavailable" first.
      await page.goto(`${baseUrl}/information?tab=follows&detail=item%3Ak4`)
      await light()
      await page.getByRole('dialog').getByText('Second page: agent memory survey').first().waitFor()
      assert.ok(state.keyQueries.some(query => query.includes('key=k4')), JSON.stringify(state.keyQueries))
      await page.goBack()
      await page.waitForURL(/tab=all&space=space-team$/)
      await page.getByText('Weekly digest', { exact: false }).waitFor()
      // Clearing the filter removes it from the address; the filters also narrow My follows.
      // Clearing the filter and switching tab at once (no wait between): both changes stay, so My follows is not
      // narrowed back to the Space just cleared.
      await page.getByRole('button', { name: t.space, exact: true }).click()
      await page.getByRole('option', { name: t.anySpace }).click()
      await page.getByRole('tab', { name: t.follows }).click()
      await page.waitForURL(url => url.search.includes('tab=follows') && !url.search.includes('space='))
      await page.getByText('Multi-agent planning benchmarks').first().waitFor()
      await page.getByText('Design notes reading list').first().waitFor()
      assert.equal(await page.getByRole('button', { name: t.space, exact: true }).textContent(), t.anySpace)
      assert.doesNotMatch(page.url(), /space=/)
      await page.getByRole('button', { name: t.exampleUrl }).waitFor()
      await capture(page, `follows-${locale}-${theme}-${width}`)

      await page.getByRole('button', { name: t.supply }).first().click()
      await page.getByRole('dialog').waitFor()
      await capture(page, `supply-dialog-${locale}-${theme}-${width}`)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })

      await page.getByRole('button', { name: t.relate }).first().click()
      await page.getByRole('dialog').waitFor()
      await capture(page, `relate-dialog-${locale}-${theme}-${width}`)
      await page.keyboard.press('Escape')

      // The Project side: the supply section in its parent reading overview, read through the Project's Space.
      await page.goto(`${baseUrl}/spaces/${home}/projects/p-notes/sources?tab=overview`)
      await light()
      const section = page.getByRole('region', { name: t.supplied })
      await section.waitFor()
      await section.getByText(t.openMaterials).waitFor()
      await section.scrollIntoViewIfNeeded()
      await section.screenshot({ path: `${shots}/project-supply-${locale}-${theme}-${width}.png` })
      // The supplied items are part of the one material list: the overview states the supply and links there, never listing them twice.
      assert.equal(await section.getByText('Hierarchical episodic memory', { exact: false }).count(), 0)
      await section.getByRole('link', { name: t.openMaterials }).click()
      await page.waitForURL(/tab=materials/)
      const row = page.getByRole('listitem').filter({ hasText: 'Hierarchical episodic memory' })
      await row.waitFor()
      await row.locator('[data-why-here]').getByText(t.suppliedBy).waitFor()
      await row.getByRole('button', { name: t.addToNote }).waitFor()
      assert.ok(state.readingQueries.at(-1).includes('origin=supply'), 'Materials asks the server for the supply origin')
      await capture(page, `project-materials-supply-${locale}-${theme}-${width}`)

      // The Project's Information tab: the same views and in-place details, every read restricted to this Project on the server.
      // On a phone the views are one step back, in the Materials list.
      if (width < 768) await page.getByRole('link', { name: locale === 'zh-CN' ? '全部资料' : 'All materials', exact: true }).click()
      await page.getByRole('tab', { name: t.projectInformation, exact: true }).click()
      await page.waitForURL(/tab=information/)
      await page.getByRole('link', { name: t.openAll }).waitFor()
      await page.getByText('Hierarchical episodic memory', { exact: false }).first().waitFor()
      assert.match(state.queries.at(-1), /space_id=space-home&project_id=p-notes/, JSON.stringify(state.queries))
      // Only this Project's copy and topic: no other Project, Space or the person's personal topic.
      assert.equal(await page.getByText('Thesis', { exact: false }).count(), 0)
      assert.equal(await page.getByText('Lab team', { exact: false }).count(), 0)
      await capture(page, `project-information-${locale}-${theme}-${width}`)
      // Preferences inside the Project ask only for this Project and say a reset is person-wide.
      await page.getByRole('button', { name: t.preferences }).click()
      const projectPrefs = page.getByRole('dialog')
      await projectPrefs.getByText(t.projectPrefs, { exact: false }).waitFor()
      await projectPrefs.getByText('Design feed').waitFor()
      assert.equal(await projectPrefs.getByText('Agent survey I did not want').count(), 0, 'no mark from elsewhere is read into the Project')
      assert.equal(await projectPrefs.getByText('Agent memory', { exact: true }).count(), 0)
      assert.match(state.preferencesQueries.at(-1), /space_id=space-home&project_id=p-notes/, JSON.stringify(state.preferencesQueries))
      await projectPrefs.getByRole('button', { name: t.resetPreferences }).click()
      await page.getByText(t.projectReset, { exact: false }).waitFor()
      await capture(page, `project-recommendation-reset-${locale}-${theme}-${width}`)
      await page.keyboard.press('Escape')
      await page.getByText(t.projectReset, { exact: false }).waitFor({ state: 'detached' })
      await projectPrefs.getByRole('button', { name: t.done, exact: true }).click()
      await projectPrefs.waitFor({ state: 'detached' })
      // Alerts are person-wide: the Project's Information never offers them.
      assert.equal(await page.getByRole('button', { name: t.alerts, exact: true }).count(), 0)
      await tabsLayout(page, `project ${width}`)
      await page.getByRole('button', { name: 'Hierarchical episodic memory for long-running LLM agents' }).click()
      await page.getByRole('dialog').waitFor()
      assert.match(page.url(), /tab=information.*detail=item%3Ak1/)
      await capture(page, `project-item-detail-${locale}-${theme}-${width}`)
      await page.goBack()
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      await page.getByRole('tab', { name: t.follows }).click()
      await page.getByText('Design notes reading list').first().waitFor()
      assert.equal(await page.getByText('Multi-agent planning benchmarks').count(), 0, 'another Project\'s follow is never shown')
      assert.match(state.followsQueries.at(-1), /space_id=space-home&project_id=p-notes/, JSON.stringify(state.followsQueries))
      await page.getByRole('tab', { name: t.library }).click()
      await page.getByText('Kept: hierarchical episodic memory').waitFor()
      assert.ok(state.libraryQueries.at(-1).includes('project_id=p-notes'), JSON.stringify(state.libraryQueries))
      assert.match(page.url(), /\/projects\/p-notes\/sources\?tab=information.*info=library/)
      // The library's default search merges kept copies with what is readable now, scoped to this Project by the server.
      await page.getByRole('searchbox', { name: t.search, exact: true }).or(page.getByRole('textbox', { name: t.search, exact: true })).fill('memory')
      await page.getByRole('search').getByRole('button', { name: t.search }).click()
      await page.getByText(t.merged, { exact: false }).waitFor()
      await page.getByText('Memory design review (uploaded PDF)').waitFor()
      await page.getByText(t.keptCopy, { exact: true }).first().waitFor()
      assert.match(state.searchQueries.at(-1), /q=memory.*space_id=space-home.*project_id=p-notes/, JSON.stringify(state.searchQueries))
      assert.equal(await page.getByText('Thesis', { exact: false }).count(), 0, 'a search place in another Project is never shown')
      // A kept copy found only outside this Project is not offered here.
      assert.equal(await page.getByText('Kept only: agent memory benchmarks 2025').count(), 0)
      await capture(page, `project-library-search-${locale}-${theme}-${width}`)
      await page.getByRole('tab', { name: t.sources }).click()
      await page.getByText('Design feed').waitFor()
      assert.equal(await page.getByText('Unrelated personal feed').count(), 0)
      assert.match(state.sourcesQueries.at(-1), /project_id=p-notes/, 'the Project tab asks the server for that Project only')
      await capture(page, `project-sources-${locale}-${theme}-${width}`)
      // An older Project link (`tab=library`) still opens the same place.
      await page.goto(`${baseUrl}/spaces/${home}/projects/p-notes/sources?tab=library`)
      await light()
      await page.getByText('Kept: hierarchical episodic memory').waitFor()
      assert.equal(await page.getByRole('tab', { name: t.projectInformation, exact: true, includeHidden: true }).getAttribute('aria-selected'), 'true')

      assert.deepEqual(state.spaceHeaders, [], 'Person-scoped reads never carry a browsed Space')
      // Browsing writes nothing but the person's own recommendation feedback, settings and showing records.
      assert.deepEqual(state.writes, [], 'Browsing writes nothing else')
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  })
}
