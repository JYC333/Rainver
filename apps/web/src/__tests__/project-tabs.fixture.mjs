import { L } from './project-workbench.harness.mjs'

// What the six tabs need beyond the shared workbench: Folders, reading materials, a usable notebook, private
// chats and a conversation that can really be started. Synthetic, and in memory only; `state` says what was done.
const now = '2026-12-01T10:00:00Z', space = 'space-home', project = 'project-busy', room = 'room-project-busy'
const folders = [
  { id: 'folder-managed', name: 'handbook', system_managed: true, repo_url: null },
  { id: 'folder-web', name: 'handbook', system_managed: false, repo_url: 'https://example.test/web.git' },
  { id: 'folder-api', name: 'api-server', system_managed: false, repo_url: 'https://example.test/api.git' },
].map(item => ({ project_id: project, space_id: space, kind: 'code', status: 'active', root_path: null, description: null, created_at: now, updated_at: now, ...item }))
const place = { 'folder-managed': ['server', null, '/data/projects/handbook', null, true], 'folder-web': ['remote', 'Studio laptop', '/home/avery/code/handbook', 'main', true], 'folder-api': ['remote', 'Office desktop', '/srv/work/api-server', 'release/2026-12', false] }
const material = (id, title, more = {}) => ({ key: id, source_item_id: id, source_item_ids: [id], title, source_uri: `https://example.test/${id}`, occurred_at: '2026-12-18T10:00:00Z', summary: null, access_level: 'full', reader_origin: 'project', read_status: 'unread', dismissed: false, favorite: id === 'm1', available_at: '2026-12-18T10:00:00Z', contributions: [], topics: [], material_links: [], ...more })
const node = (path, type = 'file') => ({ name: path.split('/').pop(), path, type, ...(type === 'file' ? { size: 2140 } : {}) })
const collection = (id, name, more = {}) => ({ id, name, space_id: space, parent_id: null, sort_order: 0, is_hidden: false, is_system: false, system_role: 'normal', created_at: now, updated_at: now, ...more })
const doc = text => ({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'first' }, content: text ? [{ type: 'text', text }] : [] }] })
const note = (id, title, text) => ({ id, title, space_id: space, can_read_content: true, can_edit: true, status: 'active', version: 1, primary_project_id: project, project_role: null, role_project_id: null,
  content_format: 'prosemirror_json', content_schema_version: 1, content_json: doc(text), plain_text: text, excerpt: text, placements: [{ collection_id: 'notebook', sort_order: 0 }], created_at: now, updated_at: now })
const automation = (id, name, project_id) => ({ id, name, project_id, space_id: space, status: 'active', trigger_type: 'schedule', target_type: 'agent', agent_id: 'agent-1', owner_user_id: 'user-avery', created_at: now, updated_at: now,
  config_json: { cron: '0 9 * * 1', timezone: 'Europe/London' }, next_run_at: '2026-12-28T09:00:00Z', last_fired_at: null })
const host = { host_id: 'host-1', host_name: 'Rainver', host_kind: 'server', online: true, managed_workspace_available: true, daemon_last_heartbeat_at: null }
const runtime = { agent_id: 'assistant', runtime_profile_id: 'runtime-1', runtime_key: 'claude_code', runtime_installation: 'own' }
const succeeded = data => ({ status: 'succeeded', data })

/** `noFolders`: a Project that has none yet. `draftsFail`: no edit can be kept on the server. `automaticWork`: what the automation center itself lists. */
export function tabsFixture(locale, { noFolders = false, draftsFail = false, automaticWork = [] } = {}) {
  const c = (en, zh) => L(locale, en, zh)
  const state = { calls: [], notes: [note('note-1', c('Interview notes', '访谈记录'), c('New colleagues look for the glossary first.', '新同事最先找的是术语表。')), note('note-2', c('Open questions', '待确认的问题'), c('Who owns permissions?', '权限章节由谁负责？'))], tasks: [], sessions: [], initialized: null }
  const listed = noFolders ? [] : folders
  const session = id => ({ id, title: null, space_id: space, project_id: project, project_folder_id: null, room_id: room, status: 'active', created_at: now, updated_at: now, last_message_at: null })
  const extra = (path, request, url) => {
    if (path === '/reader/search') return { annotations: [{ id: 'mark-1', document_type: 'file_version', document_id: 'v1', annotation_type: 'highlight', color: 'yellow', label: null, quote: c('Onboarding works when somebody has time for the questions.', '入职指南有人答疑时才有用。'), quote_truncated: false,
      page_index: 2, page_label: null, earlier_version: null, shared: false, is_mine: true, author_name: 'Me', origin: 'person', comments: { count: 1, first: c('Ask this in the interviews', '访谈时问这个'), first_origin: 'person' }, open_path: '/library/items/material-1?annotation=mark-1', created_at: '2026-12-20T08:00:00Z',
      document_title: c('Writing an onboarding guide', '怎样写入职指南'), matched_comment: c('Ask this in the interviews', '访谈时问这个') }],
      notes: [{ id: 'note-found', title: c('Notes on onboarding', '入职笔记'), updated_at: '2026-12-21T08:00:00Z', open_path: '/knowledge/notes/note-found' }], more_notes: false, next_cursor: null }
    if (path === '/reader/searchable-texts') return { items: [['pdf-1', 'none'], ['pdf-2', 'running'], ['pdf-3', 'no_text']].map(([id, state], index) => ({ source_item_id: id, title: c(`Field report ${index + 1}`, `实地报告 ${index + 1}`), open_path: `/library/items/${id}`, state })), next_cursor: null }
    const method = request.method(), body = method === 'GET' ? null : request.postDataJSON()
    if (method !== 'GET') state.calls.push({ path, body })
    const found = /^\/projects\/project-busy\/folders(?:\/([^/]+)(\/.*)?)?$/.exec(path)
    if (found) {
      if (!found[1]) return { items: listed, total: listed.length, limit: 200, offset: 0 }
      const [kind, name, root, branch, online] = place[found[1]] ?? []
      const git = { is_repo: Boolean(branch), branch, files: branch ? [{ path: 'README.md', status: 'modified' }] : [], truncated: false }
      switch (found[2]) {
        case '/locations': return [{ id: `loc-${found[1]}`, project_folder_id: found[1], status: 'active', execution_host_kind: kind, host_name: name, host_online: online, display_path: root, root_path: null, branch, git_head: null, execution_ready: online }]
        case '/tree': return url.searchParams.get('path') && url.searchParams.get('path') !== '.'
          ? { ...node('docs', 'dir'), children: [node('docs/onboarding.md'), node('docs/glossary.md')] }
          : { name: folders.find(item => item.id === found[1]).name, path: '.', type: 'dir', children: [node('docs', 'dir'), node('README.md'), node('CHANGELOG.md'), node('package.json')] }
        case '/file': return { path: url.searchParams.get('path'), content: `# Handbook\n\nStart with the first week.\n${'\nOne more line.'.repeat(60)}\n`, size: 938, line_count: 64, encoding: 'utf8', writable: true, sha256: 'a'.repeat(64), line_ending_mode: 'lf' }
        case '/file/revisions': return []
        case '/file/draft': return method === 'GET' ? { fulfill: { status: 200, json: null } } : draftsFail ? { fulfill: { status: 503, json: { detail: 'offline' } } } : undefined
        case '/search': return online === false
          ? { fulfill: { status: 503, json: { code: 'host_offline', detail: 'offline', host_name: name } } }
          : { items: [{ path: 'docs/onboarding.md', name: 'onboarding.md', size: 2140 }], incomplete: false }
      }
      return found[2]?.startsWith('/git') ? git : undefined
    }

    // Notes: a notebook with two notes; a new one is kept, so opening it reads what was written.
    if (path === '/notes/collections') return [collection('inbox', 'Inbox', { is_system: true, system_role: 'inbox' }), collection('notebook', c('Team knowledge base', '团队知识库'))]
    if (path === '/actions/knowledge.collection.ensure_project') return succeeded({ id: 'notebook', space_id: space, deleted: false, project_ids: [project] })
    if (path === '/actions/knowledge.note.create') {
      const created = { ...note(`note-${state.notes.length + 1}`, body.title, ''), content_json: body.content_json }
      state.notes.unshift(created)
      return succeeded({ id: created.id, space_id: space, version: 1 })
    }
    if (path === '/knowledge/notes') return { items: url.searchParams.get('view') === 'tree' ? state.notes.map(({ id, title, status, updated_at, placements }) => ({ id, title, status, updated_at, placements })) : state.notes,
      total: state.notes.length, offset: 0, limit: 200, next_cursor: null }
    const opened = /^\/knowledge\/notes\/([^/]+)(\/.*)?$/.exec(path)
    if (opened && method === 'GET') return opened[2] ? opened[2] === '/relation-graph' ? { nodes: [], edges: [], view: { mode: 'local', rootId: opened[1], depth: 1, generatedAt: now } } : [] : state.notes.find(item => item.id === opened[1])
    if (path === '/projects/project-busy/work-docs') return { can_write: true, documents: [], missing_required: [], entries: [], jobs: [], backfills: [],
      settings: { project_id: project, enabled: false, revision: 1, folder_id: null, initialized: false, consolidation_provider_id: null, consolidation_model: null,
        executor: { kind: 'api' }, executor_agent: null, executor_problem: null,
        structure_version: '1', method_release: 'synthetic', current_method_release: 'synthetic', upstream: { name: 'synthetic', body_version: '1', catalog_tag: '1' }, history_boundary_at: now, provider_configured: false, provider_source: null, provider_problem: 'provider_required', groups: [], structure_upgrade_available: false } }

    // Private chats: the main one, one linked to this Project, one linked to another.
    if (path === '/me/assistant/threads') return { primary: { session_id: 'private-main', primary: true, created_at: now, project: null },
      items: [{ session_id: 'private-2', created_at: now, busy: false, project: { id: project, space_id: space, name: c('Team knowledge base', '团队知识库') } }, { session_id: 'private-1', created_at: now, project: { id: 'project-empty', space_id: space, name: 'Other' } }] }
    if (path === '/me/assistant/latest-reply') return { reply_id: null }

    if (path === '/rooms/pending-approvals') return { items: [], total: 0, limit: 50, offset: 0 }
    if (path === '/proposals') return { items: [], total: 0, limit: 50, offset: 0 }
    if (path === '/projects/project-busy/imported-sessions/extraction') return { records: 0, sessions: 0 }
    if (path === '/providers') return []

    // A conversation that is created, prepared and initialized.
    if (path === '/actions/room.conversation.create') {
      const id = `conversation-new-${state.sessions.length + 1}`
      state.sessions.push(session(id))
      return succeeded({ space_id: space, room_id: room, session_id: id })
    }
    const messages = /^\/rooms\/room-project-busy\/conversations\/(conversation-new-\d+)\/messages$/.exec(path)
    if (messages) return { items: [], total: 0, limit: 50, offset: 0, task_group_ids: [], queued: [], conversation: state.sessions.find(item => item.id === messages[1]) }
    if (path === '/actions/conversation.execution.initialize') { state.initialized = body; return succeeded({ id: body.session_id, session_id: body.session_id, space_id: space }) }
    if (/^\/sessions\/conversation-new-\d+\/execution-context$/.test(path)) {
      const ready = Boolean(state.initialized)
      return { summary: { session_id: path.split('/')[2], state: ready ? 'initialized' : 'draft', host, runtime: ready ? runtime : null, runtimes: ready ? [runtime] : [], primary: ready ? { kind: 'managed', managed_workspace_id: 'w', display_path: null } : null,
        attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: ready, blocked_reason: ready ? null : 'Choose where to work' }, available_hosts: [host],
      available_runtime_profiles: [{ ...runtime, agent_name: 'Project Assistant', execution_host_id: host.host_id, workspace_mode: 'managed', workspace_location_id: null, preferred: true, usable: true, reason: null }],
      available_primary_locations: folders.map(item => ({ workspace_location_id: `loc-${item.id}`, project_folder_id: item.id, folder_name: item.name, execution_host_id: host.host_id, display_path: place[item.id][2], execution_ready: true })) }
    }

    if (/^\/agents\/[^/]+\/conversation-backends$/.test(path)) return { options: [{ ...runtime, agent_name: 'Project Assistant', execution_host_id: host.host_id, workspace_mode: 'managed', workspace_location_id: null, preferred: true, usable: true, reason: null, name: 'CLI', session_config_options: [] }], binding: null, session_config: [] }
    if (/\/workspace-changes$/.test(path)) return { items: [], next_cursor: null }

    if (path === '/tasks' && method === 'POST') { state.tasks.push(body); return succeeded({ task_id: `task-new-${state.tasks.length}`, space_id: space }) }

    if (path.includes('/reading') && method === 'GET' && url.searchParams.has('limit')) {
      const all = [material('m1', c('What new colleagues ask in week one', '新同事第一周都在问什么')), material('m2', c('Writing an onboarding guide', '怎样写入职指南'))]
      // Held at its summary for this reader: the row says so and leads nowhere.
      const gist = material('m3', c('Survey of onboarding in twelve small teams', '十二个小团队的入职调查'), { access_level: 'summary', summary: c('Most teams lose the first two days to missing accounts; a named contact halves the questions.', '多数团队头两天都耗在账号没开通上；指定一位联系人，提问能减少一半。') })
      // An update to the second material: listed beside it, under the same title.
      const update = { ...all[1], key: 'topic-change:v2', available_at: '2026-12-21T10:00:00Z', topics: [{ goal_id: 'g1', project_id: project, title: c('Onboarding practice', '入职实践') }],
        topic_change: { id: 'v2', goal_id: 'g1', kind: 'evidenced_change', evidence_url: 'https://example.test/m2/revisions/second-edition-with-the-new-checklist' } }
      return url.searchParams.get('sort') === 'opened' ? { items: [all[1], gist].map(item => ({ ...item, opened_at: '2026-12-20T10:00:00Z' })), total: 2, next_cursor: null } : { items: [...all, update, gist], total: 4, next_cursor: null }
    }
    if (path === '/sources/goals') return { goals: [] }
    if (path.endsWith('/reading-compositions')) return { date: '2026-12-22', today: '2026-12-22', composition_status: 'not_generated', latest: null, history: [], rounds: [], cross_theme_status: 'not_generated' }
    if (path.endsWith('/information-supply')) return { items: [], truncated: false, supplies: [] }
    if (path === '/queries/monitoring.status.mine') return succeeded({ ok: true, checked_at: '2026-12-22T10:00:00Z', audience: 'private', items: automaticWork, next_cursor: null, counts: {}, withheld: [], truncated: [], unavailable: [], next_step: '' })
    if (path === '/evolution/assets') return []
    // The route is asked for one Project; another Project's row comes back anyway, and must not be shown.
    if (path === '/spaces/space-home/automations') return [automation('auto-1', c('Weekly link check', '每周检查失效链接'), project), automation('auto-2', c('Balcony watering plan', '阳台浇水计划'), 'project-empty')]
    if (path === '/agents') return [{ id: 'agent-1', name: c('Link checker', '链接检查员'), space_id: space, status: 'active', agent_kind: 'standard', visibility: 'space_shared' }]
    return undefined
  }
  return { state, extra }
}
