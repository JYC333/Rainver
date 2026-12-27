// Synthetic Projects for the Project frame and overview checks. Nothing here is
// product data: every request is answered in the page, none reaches a server.
// Days are relative to the day the check runs, so "overdue" and "today" stay true.
const pad = value => String(value).padStart(2, '0')
export const dayFrom = offset => {
  const date = new Date(); date.setDate(date.getDate() + offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
const at = (offset, time = '10:00') => new Date(`${dayFrom(offset)}T${time}:00`).toISOString()
const pageOf = items => ({ items, total: items.length, limit: 50, offset: 0 })

export const space = { id: 'space-home', name: 'Personal', type: 'personal', role: 'owner' }
export const user = { id: 'user-avery', name: 'Avery', email: 'avery@example.test', default_space_id: space.id, instance_role: 'member' }

const base = {
  space_id: space.id, owner_user_id: user.id, status: 'active', description: null, current_focus: null, focus_area_id: null,
  settings_json: null, active_brief_version_id: null, created_at: at(-60), updated_at: at(-1), archived_at: null,
  current_user_can_read: true, current_user_can_write: true, current_user_grantable_member_role: 'owner',
}
const copy = (locale, zh, en) => (locale === 'zh-CN' ? zh : en)

export function projects(locale) {
  const c = (zh, en) => copy(locale, zh, en)
  return {
    busy: { ...base, id: 'project-busy', name: c('团队知识库', 'Team knowledge base'),
      description: c('把分散的笔记、决定和交接材料整理成新同事也能直接使用的知识库。', 'Turn scattered notes, decisions and handover material into something a new colleague can use.'),
      current_focus: c('先完成支付与账单章节的审阅，再决定权限章节由谁负责', 'Finish reviewing payments and billing, then decide who owns the permissions chapter') },
    empty: { ...base, id: 'project-empty', name: c('阳台改造', 'Balcony makeover') },
    reader: { ...base, id: 'project-reader', name: c('读书会', 'Reading group'), owner_user_id: 'user-dana',
      current_user_can_write: false, current_user_grantable_member_role: null, current_focus: c('十二月书单', 'The December list') },
    closed: { ...base, id: 'project-closed', name: c('财务规划', 'Finance plan'), owner_user_id: 'user-dana',
      current_user_can_read: false, current_user_can_write: false, current_user_grantable_member_role: null },
  }
}

const attention = (id, fields) => ({ id, area_kind: 'delivery', attention_class: 'gate', severity: 'normal', summary: null, due_at: null, action_descriptors: [], ...fields })
const card = (id, title, fields = {}) => ({
  id, title, status: 'in_progress', priority: 'normal', risk_level: 'low', due_at: null, start_after: null, updated_at: at(-1), completed_at: null,
  column_key: 'in_progress', responsible: { kind: 'user', id: user.id, display_name: user.name }, active_run_count: 0, latest_run_status: null,
  evaluation_recommendation: null, blocked_reason: null, completion: { ok: false, missing: [] }, ...fields,
})

function busyData(locale) {
  const c = (zh, en) => copy(locale, zh, en), p = 'project-busy'
  const overdue = card('task-billing', c('补齐“退款与对账”一节的流程图，并让财务确认每一步的负责人和时限', 'Complete the refund and reconciliation flow chart and have finance confirm who owns each step and by when'),
    { due_at: `${dayFrom(-2)}T00:00:00.000Z`, due_date_only: true })
  const items = [
    attention('task:task-billing', { source_type: 'task', source_id: overdue.id, title: overdue.title, reason: 'overdue', due_at: overdue.due_at, href: `/tasks/${overdue.id}` }),
    attention('task:task-review', { source_type: 'task', source_id: 'task-review', severity: 'high', title: c('审阅支付章节草稿', 'Review the payments chapter draft'), reason: 'waiting_for_review', href: '/tasks/task-review' }),
    attention('decision_case:scope', { area_kind: 'decision', source_type: 'decision_case', source_id: 'scope', title: c('权限章节是单独成篇，还是并入账号管理', 'Should permissions be its own chapter or part of accounts?'), reason: 'ready to decide between scored Options', href: `/projects/${p}/decisions?open=scope` }),
    attention('proposal:glossary', { area_kind: 'proposals', source_type: 'proposal', source_id: 'glossary', title: c('更新术语表：统一“工作区”和“空间”', 'Glossary: use one word for workspace and space'), reason: 'knowledge update awaiting your decision', href: `/proposals?project_id=${p}` }),
    attention('project_operation:survey', { area_kind: 'project_operations', source_type: 'project_operation', source_id: 'survey', title: c('同类知识库结构调研', 'How comparable knowledge bases are organised'), reason: 'research operation is waiting for review', href: `/projects/${p}/inquiry/records?tab=runs&open=survey` }),
    attention('proposal:more-sources', { area_kind: 'proposals', attention_class: 'remainder', source_type: 'proposal', source_id: 'more-sources', title: c('继续读取剩余的 120 篇旧文档', 'Read the remaining 120 older documents'), reason: 'research history extend awaiting your decision', href: `/proposals?project_id=${p}` }),
    attention('memory_session_paused:s', { area_kind: 'memory', attention_class: 'uncertain', source_type: 'memory_session', source_id: 's', title: c('一次会话写入了 42 条记忆，已暂停', 'A session wrote 42 memories and was paused'), summary: c('继续前请先看一遍它记录的内容。', 'Read what it recorded before letting it continue.'), reason: 'looping', href: '/memory?session=s' }),
  ]
  const cards = [overdue,
    card('task-review', items[1].title, { status: 'waiting_for_review', column_key: 'waiting_for_review' }),
    card('task-today', c('和设计同事核对首页导航', 'Check the home navigation with design'), { due_at: at(0, '17:30') }),
    card('task-soon', c('整理新人第一周的阅读顺序', 'Put the first-week reading list in order'), { due_at: `${dayFrom(3)}T00:00:00.000Z`, due_date_only: true }),
    card('task-week', c('导出旧知识库附件清单', 'Export the old attachment list'), { due_at: `${dayFrom(5)}T00:00:00.000Z`, due_date_only: true, status: 'ready', column_key: 'ready' }),
    card('task-agent', c('检查全部章节的失效链接', 'Check every chapter for dead links'), { responsible: { kind: 'agent', id: 'agent-1', display_name: 'Link checker' }, active_run_count: 1 }),
    card('task-dana', c('录制知识库导览', 'Record a tour'), { responsible: { kind: 'user', id: 'user-dana', display_name: 'Dana Li' }, due_at: at(1) }),
    card('task-done', c('搬迁旧的入职材料', 'Move the old onboarding material'), { status: 'done', column_key: 'done', completed_at: at(-1) }),
  ]
  const update = (id, summary, offset, subject = null, kind = 'task_updated') => ({ id, event_kind: kind, occurred_at: at(offset, '09:20'), actor: { kind: 'user', id: 'user-dana', display_name: 'Dana Li' },
    summary, outcome: null, subject, undo: null, previous_summary: null, undone_by_event_id: null, members: null })
  return {
    overview: { brief: { id: 'brief-1', version: 'v1', goal: c('让新同事第一周就能独立找到答案，不需要逐个询问原作者', 'A new colleague finds answers alone in their first week, without asking each author'), scope_included: null, success_definition: null },
      definition_status: { status: 'initialized', basis: 'published_brief_goal', goal_or_problem: null }, has_project_folder: true, attention: items,
      in_progress: [{ id: 'op-links', project_id: p, kind: 'research', title: c('读取旧知识库', 'Reading the old knowledge base'), status: 'running', progress_json: { stage: 'classify', processed: 64, total: 120 }, created_at: at(-1), updated_at: at(0, '08:00') }] },
    cards,
    updates: [
      update('u1', c('支付章节草稿已完成，等待审阅', 'The payments chapter draft is ready for review'), 0, { type: 'task', id: 'task-review', title: items[1].title }),
      update('u2', c('旧的入职材料已经搬迁完毕', 'The old onboarding material has been moved'), -1, { type: 'task', id: 'task-done', title: c('搬迁旧的入职材料', 'Move the old onboarding material') }),
      update('u3', c('确认了术语表的维护方式', 'Agreed how the glossary is maintained'), -2),
    ],
    conversations: [
      { id: 'conversation-nav', title: c('首页导航怎么分组', 'How to group the home navigation'), last_message_at: at(0, '09:05') },
      { id: 'conversation-old', title: c('整理旧附件', 'Sorting old attachments'), last_message_at: at(-3) },
    ],
    events: [
      { id: '00000000-0000-4000-8000-000000000001', title: c('牙医复诊', 'Dentist'), schedule: { kind: 'timed', starts_at: at(1, '09:30'), ends_at: at(1, '10:15'), time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone } },
      { id: '00000000-0000-4000-8000-000000000002', title: c('家人来访', 'Family visiting'), schedule: { kind: 'all_day', start_date: dayFrom(4), end_date: dayFrom(6) } },
    ].map(event => ({ space_id: space.id, created_by_user_id: user.id, created_at: at(-9), updated_at: at(-9), description: null, ...event })),
  }
}

const emptyData = definition => ({ overview: { brief: null, definition_status: definition ? { status: 'needs_definition', basis: 'missing_published_brief_goal', goal_or_problem: null } : undefined,
  has_project_folder: definition ? false : true, attention: [], in_progress: [] }, cards: [], updates: [], conversations: [], events: [] })

const columns = [['ready', 'Ready'], ['in_progress', 'In progress'], ['waiting_for_review', 'Review'], ['done', 'Done']]

/**
 * Answer every API call of the page. `options.extra(path, request, url)` may answer first
 * (return undefined to fall through); `reads` and `writes` record what was asked, so a test can show what was not.
 */
export async function mockWorkbench(page, locale, options = {}) {
  const all = { ...projects(locale), ...options.projects }
  const data = { 'project-busy': busyData(locale), 'project-empty': emptyData(true), 'project-reader': emptyData(false), ...options.data }
  const state = { reads: [], writes: [], unknown: new Set(), failing: new Set(), projects: all, data }
  await page.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v1', '')
    if (request.method() !== 'GET') state.writes.push(`${request.method()} ${path}`)
    else state.reads.push(path)
    if (state.failing.has(path)) return route.fulfill({ status: 503, json: { detail: 'Temporarily unavailable' } })
    const extra = await options.extra?.(path, request, url)
    if (extra !== undefined) return route.fulfill(extra.fulfill ?? { json: extra })
    const found = /^\/projects\/([^/]+)(\/.*)?$/.exec(path)
    const project = found && Object.values(all).find(item => item.id === found[1])
    const content = project && project.current_user_can_read !== false ? data[project.id] : undefined
    const answer = () => {
      if (path === '/me') return user
      if (path === '/me/spaces') return [space]
      if (path === '/me/plugins/effective') return { spaces: options.plugins ? [{ space_id: space.id, plugins: options.plugins }] : [] }
      if (path === '/projects') return pageOf(Object.values(all))
      if (path === '/calendar/events') return { items: Object.values(data).flatMap(item => item.events ?? []), next_cursor: null, next_offset: null }
      if (path === '/calendar/application-tasks') return { items: [] }
      if (path.endsWith('/members')) return [{ user_id: user.id, display_name: user.name, email: user.email }]
      if (path.endsWith('/quota')) return { warn_pct: 80, reserve_pct: 90, logins: [], holds: [] }
      if (path === '/agents' || path === '/focus-areas') return []
      if (project && !found[2]) return project
      if (!content) return undefined
      const room = { id: `room-${project.id}`, space_id: space.id, project_id: project.id, project_folder_id: null, created_by_user_id: user.id, title: 'Project conversation',
        status: 'active', created_at: at(-30), updated_at: at(0), archived_at: null, is_mainline: true, roster_revision: 1 }
      const sessions = content.conversations.map(item => ({ space_id: space.id, project_id: project.id, project_folder_id: null, room_id: room.id, status: 'active', created_at: at(-5), updated_at: item.last_message_at, ...item }))
      switch (found[2]) {
        // As the server does, an item about a Task carries that Task's date and Runs.
        case '/overview': return { project, ...content.overview, attention: content.overview.attention.map(item => {
          const task = item.source_type === 'task' && content.cards.find(card => card.id === item.source_id)
          return task ? { ...item, due_at: task.due_at, due_date_only: task.due_date_only, active_run_count: task.active_run_count } : item
        }) }
        case '/board': return { project: { id: project.id, name: project.name }, columns: columns.map(([key, label]) => ({ key, board_id: 'board', status_key: key, label, wip_limit: null, count: content.cards.filter(item => item.column_key === key).length })),
          columns_revision: 'r1', cards: { pulse: content.cards.filter(item => item.status === 'in_progress'), ahead: content.cards.filter(item => item.status !== 'done') }[url.searchParams.get('view')] ?? content.cards,
          viewer_user_id: user.id, viewer_can_write: project.current_user_can_write, filters: { all: content.cards.length, mine: 0, agent_held: 0, needs_me: 0 } }
        case '/updates': return { items: content.updates, next_cursor: null, viewer_can_write: project.current_user_can_write }
        case '/mainline-room': return { room, joined: false, viewer_can_write: project.current_user_can_write }
        case '/readers': return { readers: [] }
        case '/agents': case '/rooms': return { ...pageOf([]), viewer_can_write: project.current_user_can_write }
        case '/conversations': return { items: sessions.map(item => ({ id: item.id, room_id: room.id, room_title: room.title, room_is_mainline: true, room_other_member_names: [], room_agent_count: 1,
          title: item.title, created_at: item.created_at, last_message_at: item.last_message_at, last_message_role: 'assistant', last_message_preview: null, message_count: 2 })), empty_rooms: [], total: sessions.length, limit: 3, offset: 0, viewer_can_write: project.current_user_can_write }
        case '/public-summary/editor': return { project_id: project.id, draft: null, published: null, can_publish: true }
      }
      return undefined
    }
    const roomCall = /^\/rooms\/room-([^/]+)(\/.*)?$/.exec(path)
    const roomProject = roomCall && Object.values(all).find(item => item.id === roomCall[1])
    if (roomProject) {
      const room = { id: `room-${roomProject.id}`, space_id: space.id, project_id: roomProject.id, project_folder_id: null, created_by_user_id: user.id, title: 'Project conversation', status: 'active', created_at: at(-30), updated_at: at(0), archived_at: null, is_mainline: true, roster_revision: 1 }
      if (!roomCall[2]) return route.fulfill({ json: { room, viewer_can_write: true, other_member_names: [], agent_count: 1, user_members: [{ id: 'm1', space_id: space.id, room_id: room.id, user_id: user.id, role: 'owner', status: 'active', created_at: at(-30), updated_at: at(-30) }],
        agent_members: [{ id: 'am1', space_id: space.id, room_id: room.id, agent_id: 'assistant', agent_name: 'Project Assistant', agent_kind: 'system_assistant', role: 'manager', status: 'active', trigger_policy: 'owner_only', created_at: at(-30), updated_at: at(-30) }] } })
      if (roomCall[2] === '/conversations') return route.fulfill({ json: pageOf(url.searchParams.get('status') ? [] : (data[roomProject.id]?.conversations ?? []).map(item => ({ space_id: space.id, project_id: roomProject.id, project_folder_id: null, room_id: room.id, status: 'active', created_at: at(-5), updated_at: item.last_message_at, ...item }))) })
      if (roomCall[2].endsWith('/messages')) return route.fulfill({ json: { ...pageOf([]), task_group_ids: [], queued: [] } })
    }
    if (/^\/runtime-context\/room-conversations\/[^/]+\/retrieval$/.test(path)) return route.fulfill({ json: { enabled: false, preferred_domains: [] } })
    const result = answer()
    if (result === undefined) { state.unknown.add(`${request.method()} ${path}`); return route.fulfill({ status: 404, json: { detail: 'Not in this fixture' } }) }
    return route.fulfill({ json: result })
  })
  return state
}
