// A synthetic, deliberately crowded PhD application Project for the workbench checks: 57 things to
// do, 94 things waiting on other people, long names in both languages. No institution, person or
// programme here is real, and nothing is seeded into the product. Writes answered here change only
// this object, so a check can follow an item from "send" to "waiting".
import { phdDescriptor, phdPluginId } from './phd-plugin-fixture.mjs'
import { dayFrom, space, user } from './project-workbench.fixture.mjs'

const stamp = (offset, time = '10:00') => new Date(`${dayFrom(offset)}T${time}:00`).toISOString()
export const TODO = 57, WAITING = 94, UNREAD = 3

const schools = {
  'zh-CN': ['示例大学计算机科学与人工智能联合学院', '北岸理工学院', '湖区大学', '中央示例大学', '河湾研究型大学'],
  en: ['Example University Joint School of Computing and Artificial Intelligence', 'Northshore Institute of Technology', 'Lakeland University', 'Central Example University', 'Riverbend Research University'],
}
const programs = {
  'zh-CN': ['可信机器学习与大规模分布式系统方向全日制博士研究生项目', '人机交互博士', '计算语言学博士', '数据系统博士'],
  en: ['Full-time PhD in Trustworthy Machine Learning and Large-Scale Distributed Systems', 'PhD in Human-Computer Interaction', 'PhD in Computational Linguistics', 'PhD in Data Systems'],
}

export function phdWorkbench(locale, { canWrite = true } = {}) {
  const zh = locale === 'zh-CN', c = (a, b) => zh ? a : b, id = 'project-phd'
  const project = { id, space_id: space.id, owner_user_id: user.id, name: c('2027 博士申请', 'PhD applications 2027'), status: 'active', description: null,
    current_focus: c('先完成本周截止的三份网申和补件', 'Finish the three portal applications and the supplement due this week'), focus_area_id: null, settings_json: null,
    overview_template: phdPluginId, active_brief_version_id: null, created_at: stamp(-90), updated_at: stamp(-1), archived_at: null,
    current_user_can_read: true, current_user_can_write: canWrite, current_user_grantable_member_role: canWrite ? 'owner' : null }
  const pick = (list, n) => list[n % list.length]
  const item = (n, kind, due, fields = {}) => ({ id: `item-${n}`, kind, label: null, due_on: due === null ? null : dayFrom(due), task_id: null,
    state: 'action', revision: 1, material_id: null, source_kind: 'user', evidence: null, review_reason: null, attended: false, duplicate_of: null, ...fields })
  const record = (n, status, items, fields = {}) => ({ id: `app-${n}`, revision: 1, track: 'phd', institution: pick(schools[locale], n), program: pick(programs[locale], n),
    status, submission: null, archived: false, opportunity_closed: false, pending_materials: 0, items, ...fields })
  const records = [
    record(0, 'ready', [item('portal', 'application', 0)], { pending_materials: 1 }),
    record(1, 'submitted', [item('transcript', 'supplement', 1, { label: c('由学校盖章的成绩单及其英文翻译件', 'Certified transcript with its stamped English translation') })]),
    record(2, 'interview', [item('interview', 'interview', 1, { state: 'event', label: c('导师组线上面试', 'Online interview with the supervisory panel') })]),
    record(3, 'preparing', [item('late', 'application', -2)]),
    record(4, 'preparing', [item('funding', 'funding', 3, { label: c('学院奖学金意向书', 'Faculty studentship statement') })], { track: 'funding', submission: 'separate' }),
    record(5, 'interview', [item('past', 'meeting', -3, { state: 'event', label: c('与潜在导师的线上会谈', 'Video call with a prospective supervisor') })]),
    record(6, 'interview', [item('past-2', 'interview', -6, { state: 'event', label: c('招生委员会面试', 'Admissions committee interview') })]),
    record(7, 'preparing', [item('review', 'application', 9, { state: 'review' })]),
    record(8, 'offer', [item('offer', 'offer_reply', 6)]),
  ]
  const cards = [{ id: 'task-referee', title: c('给两位推荐人发送最新版研究计划并确认各校推荐信系统的截止时间', 'Send both referees the latest research proposal and confirm each school’s reference deadline'), due_at: `${dayFrom(2)}T00:00:00.000Z`, due_date_only: true, status: 'ready', priority: 'high' }]
  // The long tail: dated and undated work that must stay reachable without filling the first screen.
  // The interview ahead is a date, not a thing to do; the matching position that closes soon is one.
  for (let n = 0; records.length - 1 + cards.length + 1 < TODO; n++) {
    if (n % 3 === 0) cards.push({ id: `task-${n}`, title: c(`整理第 ${n + 1} 份写作样本的参考文献格式`, `Tidy the references of writing sample ${n + 1}`), due_at: n % 2 ? null : `${dayFrom(10 + n)}T00:00:00.000Z`, due_date_only: true, status: 'ready', priority: 'normal' })
    else records.push(record(20 + n, 'preparing', [item(`tail-${n}`, n % 2 ? 'application' : 'other', 8 + n, n % 2 ? {} : { label: c('核对语言成绩送分', 'Check the language score was sent') })], { pending_materials: n % 4 }))
  }
  // One more waits already: the submitted application above.
  const waitingRecords = 60
  for (let n = 0; n < waitingRecords; n++) records.push(record(200 + n, 'preparing', [item(`wait-${n}`, n % 2 ? 'references' : 'decision', n % 3 ? 12 + n : null, { state: 'waiting' })]))
  const contacts = Array.from({ length: WAITING - waitingRecords - 1 }, (_, n) => ({ id: `contact-${n}`, application_ids: [], name: c(`示例导师 ${n + 1}`, `Example supervisor ${n + 1}`), role: 'supervisor',
    email: `supervisor-${n + 1}@example.test`, affiliation: pick(schools[locale], n), note: null, events: 1,
    last_event: { occurred_on: dayFrom(-4 - n), channel: 'email', direction: 'outbound', response: 'awaiting', next_step: n % 5 ? null : c('两周后跟进', 'Follow up in two weeks') } }))
  contacts.push({ id: 'contact-reply', application_ids: ['app-2'], name: c('示例教授 林', 'Professor Example Lin'), role: 'supervisor', email: 'lin@example.test', affiliation: pick(schools[locale], 2), note: null, events: 2,
    last_event: { occurred_on: dayFrom(-1), channel: 'email', direction: 'inbound', response: 'positive', next_step: null } })
  let reminders = [
    { id: 'alert-change', title: 'Official PhD deadline changed', target_path: `/projects/${id}/plugins/${phdPluginId}/board?record=app-0`, metadata_json: { alert_kind: 'phd_opportunity_update' } },
    { id: 'alert-due', title: 'PhD application deadline coming up', target_path: `/projects/${id}/plugins/${phdPluginId}/board?record=app-0`, metadata_json: { alert_kind: 'phd_application_reminder' } },
    { id: 'alert-request', title: 'Application action requested', target_path: `/projects/${id}/plugins/${phdPluginId}/board?record=app-1`, metadata_json: { alert_kind: 'phd_application_reminder' } },
  ].map((row, n) => ({ project_id: id, source_type: 'operational_alert', status: 'raw', content: 'Never shown', created_at: stamp(0, `0${8 - n}:00`), updated_at: stamp(0, `0${8 - n}:00`), ...row }))
  const preference = { enabled: true, zone: 'Europe/London', snooze_until: null, item_snoozes: {} }
  const evidence = n => ({ url: 'https://example.test/call', excerpt: c('申请开放，提供全额资助。', 'Applications are open and fully funded.'), evidence_ref: `00000000-0000-4000-8000-00000000000${n}` })
  const opportunities = [2, 24, 40].map((days, n) => ({ id: `opportunity-${n}`, title: c(['隐私保护机器学习博士岗位', '可解释推荐系统博士岗位', '语音交互博士岗位'][n], ['PhD position in privacy-preserving machine learning', 'PhD position in explainable recommendation', 'PhD position in spoken interaction'][n]),
    institution: pick(schools[locale], n + 1), reference: `REF-${n}`, round: 'Fall 2027', source: 'https://example.test/call', fit: n ? 'possible' : 'strong', fit_reason: c('研究方向一致。', 'The research direction matches.'),
    created_at: stamp(-2), updated_at: stamp(-1), verification: { checked_at: stamp(0, '06:00'), conflicts: [], status: { state: 'open', evidence: evidence(1) }, eligibility: evidence(2), funding: evidence(3), deadline: { kind: 'fixed', at: stamp(days, '23:00'), evidence: evidence(4) } } }))
  const changes = [{ id: 'change-1', application_id: 'app-1', track: 'phd', institution: pick(schools[locale], 1), program: pick(programs[locale], 1), occurred_at: stamp(-1), actor_kind: 'user', actor_id: user.id, source: 'user',
    operation: 'application.update_status', changes: [{ area: 'application', field: 'status', before: 'ready', after: 'submitted' }] }]
  const row = r => ({ id: r.id, track: r.track, institution: r.institution, program: r.program, department: null, intake: 'Fall 2027', submission: r.submission, status: r.status, result_note: null, source: null,
    archived: false, revision: r.revision, updated_at: stamp(-1), next_deadline: r.items[0]?.due_on ? { kind: r.items[0].kind, label: r.items[0].label, due_on: r.items[0].due_on } : null, deadline_count: r.items.length,
    materials: { done: 2, total: 2 + r.pending_materials }, funding_ids: [], owned_by_caller: true, applies_to: [] })
  const ok = data => ({ status: 'succeeded', data })
  const writes = []
  const find = body => records.find(r => r.id === body.application_id)?.items.find(d => d.id === body.item_id)
  const operations = {
    'reminder.get': () => preference,
    'reminder.update': body => {
      if (body.item_id) { if (body.snooze_hours) preference.item_snoozes[body.item_id] = new Date(Date.now() + 86_400_000).toISOString(); else delete preference.item_snoozes[body.item_id] }
      else Object.assign(preference, { enabled: body.enabled ?? preference.enabled, zone: body.zone ?? preference.zone, snooze_until: body.snooze_hours ? new Date(Date.now() + 86_400_000).toISOString() : null })
      return preference
    },
    'application.summary': () => ({ total: records.length, open: records.length, by_status: {}, materials: { done: 0, total: 0 }, funding: { total: 1, open: 1 }, upcoming: [], recent_changes: changes, overview: { records } }),
    'application.list': body => ({ items: records.filter(r => !body.track || r.track === body.track).map(row) }),
    'application.get': body => { const r = records.find(item => item.id === body.application_id); return { application: { ...row(r), notes: null, created_at: stamp(-30) }, items: r.items, materials: [], history: [], funding: [], applies_to: [] } },
    'application.record_submission': body => { const r = records.find(item => item.id === body.application_id); r.status = 'submitted'; r.revision++; r.items[0].state = 'done'; return { application_id: r.id, status: r.status, revision: r.revision } },
    'item.update': body => { const d = find(body); d.revision++; d.state = body.transition === 'sent' ? 'waiting' : body.transition === 'confirmed' || body.transition === 'complete' ? 'done' : d.state; return { item_id: d.id, revision: d.revision } },
    'item.confirm_attendance': body => { const d = find(body); d.attended = true; d.revision++; return { item_id: d.id, revision: d.revision } },
    'contact.list': () => ({ items: contacts }),
    'opportunity.list': () => ({ items: opportunities }),
    'opportunity_search.list': () => ({ items: [] }),
    'opportunity_schedule.get': () => null,
    'opportunity_schedule.list': () => ({ items: [] }),
    'opportunity_schedule.readiness': () => 'ready',
    'library.list': () => ({ items: [] }),
  }
  const extra = (path, request, url) => {
    const body = request.method() === 'POST' ? request.postDataJSON() : JSON.parse(url.searchParams.get('input') ?? '{}')
    const operation = /^\/(queries|actions)\/plugin\.phd_application\.(.+)$/.exec(path)
    if (operation) {
      const handler = operations[operation[2]]
      if (!handler) return { fulfill: { status: 503, json: { detail: `Not in this fixture: ${operation[2]}` } } }
      if (operation[1] === 'actions') writes.push({ operation: operation[2], body })
      return ok(handler(body))
    }
    switch (path) {
      case '/plugins': return { items: [{ descriptor: phdDescriptor, effective: { enabled: true } }] }
      case '/queries/official_plugin.project_binding.list': return ok({ project_id: body.project_id, can_manage: canWrite,
        items: [{ plugin_id: phdPluginId, status: body.project_id === id && fixture.bound ? 'bound' : 'unbound', effective: body.project_id === id && fixture.bound, plugin_enabled: true }] })
      case '/activity': return url.searchParams.get('project_id') === id ? reminders : []
      case '/actions/activity.archive': { writes.push({ operation: 'activity.archive', body }); reminders = reminders.filter(r => r.id !== body.activity_id); return ok({}) }
      case '/actions/task.set_status': { writes.push({ operation: 'task.set_status', body }); const card = data.cards.find(item => item.id === body.task_id); card.status = card.column_key = body.status; return ok({}) }
      case '/queries/source.gmail.application_updates.project_list': return ok({ automations: [] })
      case '/sources/gmail/digests': return { digests: [] }
      case '/agent-roles': return []
    }
    return undefined
  }
  const data = { overview: { brief: { id: 'brief-phd', version: 'v1', goal: c('拿到一份有全额资助、研究方向一致的博士录取', 'One funded PhD offer in a matching research direction'), scope_included: null, success_definition: null },
    definition_status: { status: 'initialized', basis: 'published_brief_goal', goal_or_problem: null }, has_project_folder: true, attention: [], in_progress: [] },
  cards: cards.map(card => ({ risk_level: 'low', start_after: null, updated_at: stamp(-1), completed_at: null, column_key: 'ready', responsible: { kind: 'user', id: user.id, display_name: user.name }, active_run_count: 0,
    latest_run_status: null, evaluation_recommendation: null, blocked_reason: null, completion: { ok: false, missing: [] }, ...card })),
  updates: [], conversations: [], events: [] }
  const fixture = { project, records, writes, bound: true, options: { plugins: { plugins: { [phdPluginId]: { enabled: true, visible: true } } }, projects: { phd: project }, data: { [id]: data }, extra } }
  return fixture
}
