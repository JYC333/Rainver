import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {after,before,test} from 'node:test'
import {chromium} from 'playwright-core'
import {preview} from 'vite'
let server,browser,baseUrl
const config={objective:'Agent 的可靠性与长期记忆',include:['reliability'],exclude:['advertising'],source_channel_id:'source-monitor',from:'2026-09-24T00:00:00Z',to:'2026-10-24T00:00:00Z',total_candidates:30,batch:{candidates:30,pages:3,source_requests:6,model_runs:6},daily:{candidates:20,pages:2,source_requests:4,model_runs:4},recommendation_count:5,language:'English',timezone:'UTC',evidence_depth:'abstract',agent_id:'agent-monitor'}
const version={id:'version-monitor',version:1,config,config_hash:'a'.repeat(64),proposal_id:null,backfill_plan_id:'plan-monitor',rule_id:'rule-monitor'}
const candidate={id:'item-monitor',title:'让 Agent 的长期记忆变得可验证',source_uri:'https://example.test/paper',occurred_at:'2026-10-23T12:00:00Z',summary:'这项研究把记忆更新与可追溯证据结合，减少长期运行中的信息漂移，并给出了可复现的评估方法。',relevance:'relevant',reason:'直接回应你关注的 Agent 可靠性，尤其适合比较长期任务中的记忆方案。',recommended:true,evidence_depth:'abstract',feedback:'relevant',read_status:'read'}
const state={active:version,draft:null,available_sources:[],can_write:true,paused:false,dependencies:[],latest_run:{id:'operation-monitor',status:'completed',progress:{phase:'completed',reason:null,as_of:'2026-10-24T12:00:00Z'}},candidates:[candidate,{...candidate,id:'other-monitor',title:'An excluded candidate remains inspectable',relevance:'not_relevant',recommended:false}]}
const pageOf=items=>({items,total:items.length,limit:100,offset:0})
before(async()=>{
 server=await preview({configFile:false,preview:{host:'127.0.0.1',port:0}})
 baseUrl=`http://127.0.0.1:${server.httpServer.address().port}`
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE})
})
after(async()=>{await browser?.close();if(server)await new Promise(resolve=>server.httpServer.close(resolve))})
test('Project monitoring keeps linked-source settings, candidates and private feedback reachable', async () => {
 const page = await browser.newPage({ viewport: { width: 390, height: 900 }, serviceWorkers: 'block' })
 const writes = []
 const errors = []
 const space = 'space-monitor', project = 'project-monitor'
 const root = `/spaces/${space}/projects/${project}`
 page.on('pageerror', error => errors.push(error.message))
 try {
  await page.route('**/api/v1/**', async route => {
   const request = route.request()
   const path = new URL(request.url()).pathname.replace('/api/v1', '')
   const json = data => route.fulfill({ json: data })
   if (request.method() !== 'GET') {
    writes.push({ path, body: request.postDataJSON() })
    if (path === '/actions/project.monitoring.feedback') {
     assert.ok(request.headers()['idempotency-key'])
     return json({ status: 'succeeded', data: { space_id: space, user_id: 'user-monitor', feedback: 'not_relevant', item_id: candidate.id, project_id: project } })
    }
    return route.fulfill({ status: 404, json: { detail: 'Unexpected write in monitoring fixture' } })
   }
   if (path === '/me') return json({ id: 'user-monitor', name: 'Tester', default_space_id: space, instance_role: 'member' })
   if (path === '/me/spaces') return json([{ id: space, name: 'Monitor Space', type: 'personal', role: 'owner' }])
   if (path === '/me/plugins/effective') return json({ spaces: [] })
   if (path === `/projects/${project}/overview`) return json({ project: { id: project, name: 'Agent 信息观察', status: 'active' }, brief: null, attention: [] })
   if (path === `/projects/${project}`) return json({ id: project, space_id: space, name: 'Agent 信息观察', status: 'active' })
   if (path === '/projects') return json(pageOf([{ id: project, name: 'Agent 信息观察' }]))
   if (path.endsWith('/information-monitoring')) return json({ ...state, candidates: state.candidates.map((record, index) => index === 0 && writes.length ? { ...record, feedback: 'not_relevant' } : record) })
   if (path.endsWith('/inquiry/threads')) return json([])
   if (path === '/sources/goals') return json({ goals: [] })
   if (path === '/sources/gmail/connections') return json({ configured: false, connections: [] })
   if (['/sources/project-items', '/sources/evidence', '/sources/post-processing/decisions'].includes(path)) return json(pageOf([]))
   if (path === '/reader/annotations') return json({ items: [] })
   if (path === '/sources/channels' || ['/sources/bindings', '/sources/extraction-profiles', '/sources/health', '/members'].some(suffix => path.endsWith(suffix))) return json([])
   return route.fulfill({ status: 404, json: { detail: 'Not part of the monitoring fixture' } })
  })
  await page.goto(`${baseUrl}${root}/research`)
  await page.waitForURL(url => url.pathname.endsWith('/inquiry') && url.searchParams.get('section') === 'research')
  assert.deepEqual(writes, [], 'opening Research only redirects')
  await page.goto(`${baseUrl}${root}/sources?tab=candidates`)
  await page.getByRole('heading', { name: 'All monitoring candidates', exact: true }).waitFor()
  await page.getByRole('link', { name: candidate.title, exact: true }).waitFor()
  await page.getByRole('link', { name: 'An excluded candidate remains inspectable', exact: true }).waitFor()
  assert.equal(await page.getByLabel('Direction / objective', { exact: true }).count(), 0)

  await mkdir('/tmp/rainver-project-monitoring', { recursive: true })
  for (const width of [390, 800, 1280]) {
   await page.setViewportSize({ width, height: 900 })
   assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `candidate controls fit at ${width}px`)
   await page.screenshot({ path: `/tmp/rainver-project-monitoring/candidates-${width}.png`, fullPage: true })
  }
  const feedback = page.waitForResponse(response => response.url().endsWith('/actions/project.monitoring.feedback'))
  await page.getByRole('button', { name: 'Not relevant', exact: true }).first().click()
  assert.equal((await feedback).ok(), true)
  assert.deepEqual(writes, [{ path: '/actions/project.monitoring.feedback', body: { project_id: project, item_id: candidate.id, feedback: 'not_relevant' } }])

  await page.getByRole('button', { name: 'Following settings', exact: true }).click()
  await page.getByText('Manage linked sources', { exact: true }).waitFor()
  assert.equal(await page.getByRole('heading', { name: 'All monitoring candidates', exact: true }).count(), 0)
  await page.getByRole('button', { name: 'All monitoring candidates', exact: true }).click({ timeout: 8000 })
  await page.getByRole('link', { name: candidate.title, exact: true }).waitFor()
  assert.equal(writes.length, 1, 'settings navigation does not activate collection')
  assert.deepEqual(errors, [])
 } catch (error) {
  console.error(page.url(), (await page.locator('body').innerText()).slice(0, 1800))
  throw error
 } finally { await page.close() }
})

// A collection rule set through the Project conversation reads as that rule, in the reader's language, beside the
// digest time; a timing change awaiting the owner shows both, and the current rule keeps running until it is accepted.
for (const [locale, theme, width] of [['en', 'light', 390], ['zh-CN', 'light', 390], ['en', 'dark', 1280], ['zh-CN', 'dark', 1280]]) {
 test(`Project monitoring shows its collection rule and a pending change (${locale}, ${theme}, ${width})`, async () => {
  const en = locale === 'en'
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
  const space = 'space-monitor', project = 'project-monitor'
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const ruled = { ...version, config: { ...config, schedule: { digest_time: '07:00', recent_window_candidates: 100, collection: { kind: 'interval', every_minutes: 120, anchor_at: '2026-12-17T08:00:00.000Z' } } } }
  const draft = { ...ruled, id: 'version-proposed', version: 2, proposal_id: 'proposal-timing' }
  const ruleState = { ...state, active: ruled, draft, latest_run: null, schedule: { confirmed: true, next_run_at: '2026-12-17T10:00:00.000Z', blocked_reason: null,
   rule: ruled.config.schedule.collection, digest_time: '07:00',
   proposed: { proposal_id: 'proposal-timing', rule: { kind: 'calendar', times: ['08:00', '20:00'], weekdays: [1, 2, 3, 4, 5], timezone: 'Asia/Shanghai' }, digest_time: '07:00' } } }
  try {
   await page.addInitScript(([nextLocale, nextTheme, projectId]) => {
    localStorage.setItem('rainver:locale', nextLocale)
    localStorage.setItem('rainver:theme', nextTheme)
    localStorage.setItem(`project.sidecar.${projectId}.open`, 'false')
   }, [locale, theme, project])
   await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.replace('/api/v1', '')
    const json = data => route.fulfill({ json: data })
    if (request.method() !== 'GET') return route.fulfill({ status: 404, json: { detail: 'Read-only fixture' } })
    if (path === '/me') return json({ id: 'user-monitor', name: 'Tester', default_space_id: space, instance_role: 'member' })
    if (path === '/me/spaces') return json([{ id: space, name: 'Monitor Space', type: 'personal', role: 'owner' }])
    if (path === '/me/plugins/effective') return json({ spaces: [] })
    if (path === `/projects/${project}/overview`) return json({ project: { id: project, name: 'Agent 信息观察', status: 'active' }, brief: null, attention: [] })
    if (path === `/projects/${project}`) return json({ id: project, space_id: space, name: 'Agent 信息观察', status: 'active' })
    if (path === '/projects') return json(pageOf([{ id: project, name: 'Agent 信息观察' }]))
    if (path.endsWith('/information-monitoring')) return json(ruleState)
    if (path.endsWith('/inquiry/threads')) return json([])
    if (path === '/sources/goals') return json({ goals: [] })
    if (path === '/sources/gmail/connections') return json({ configured: false, connections: [] })
    if (['/sources/project-items', '/sources/evidence', '/sources/post-processing/decisions'].includes(path)) return json(pageOf([]))
    if (path === '/reader/annotations') return json({ items: [] })
    if (path === '/sources/channels' || ['/sources/bindings', '/sources/extraction-profiles', '/sources/health', '/members'].some(suffix => path.endsWith(suffix))) return json([])
    return route.fulfill({ status: 404, json: { detail: 'Not part of the monitoring fixture' } })
   })
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project}/sources?tab=candidates`)
   const rule = page.getByTestId('monitoring-rule')
   await rule.waitFor()
   await page.getByText(en ? 'Scheduled collection enabled' : '已开启定时采集', { exact: true }).waitFor()
   assert.match(await rule.innerText(), en ? /Collection: Every 2 hour\(s\), from .*\. Recommendations from each complete day arrive at 07:00 · Next collection/ : /采集时间：每 ?2 ?小时.*07:00 送达 · 下次采集/)
   const pending = page.getByTestId('monitoring-pending')
   assert.match(await pending.innerText(), en ? /Change awaiting the owner's approval\. Collection: Weekdays at 08:00, 20:00 \(Asia\/Shanghai\); recommendations at 07:00\. The current schedule keeps running/ : /待所有者批准.*08:00.*20:00.*Asia\/Shanghai.*批准前仍按当前安排运行/)
   assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `no overflow at ${width}px`)
   await mkdir('/tmp/rainver-project-monitoring', { recursive: true })
   await page.screenshot({ path: `/tmp/rainver-project-monitoring/monitoring-rule-${locale}-${theme}-${width}.png`, animations: 'disabled', fullPage: true })
   assert.deepEqual(errors, [])
  } catch (error) {
   console.error(page.url(), (await page.locator('body').innerText()).slice(0, 1800))
   throw error
  } finally { await page.close() }
 })
}

// Several independent monitorings in one Project (ADR 0039 §3): one is shown at a time, chosen by its id; pausing it
// sends that monitoring's own version, and choosing the other reads it by id. Both languages, both themes, phone and
// desktop widths.
for (const [locale, theme, width] of [['en', 'light', 390], ['zh-CN', 'light', 1280], ['en', 'dark', 1280], ['zh-CN', 'dark', 390]]) {
 test(`Project monitoring shows one of several monitorings and pauses only that one (${locale}, ${theme}, ${width})`, async () => {
  const en = locale === 'en'
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
  const space = 'space-monitor', project = 'project-monitor'
  const errors = [], writes = [], reads = []
  page.on('pageerror', error => errors.push(error.message))
  const second = { ...version, id: 'version-second', config: { ...config, objective: en ? 'Agent memory benchmarks' : 'Agent 记忆评测' } }
  const summary = (id, active, status) => ({ id, objective: active.config.objective, status, active_version_id: active.id, next_run_at: null, rule: null, latest_run_status: 'completed', created_at: '2026-12-19T00:00:00.000Z' })
  const paused = { 'monitoring-first': false, 'monitoring-second': true }
  const monitorings = () => [summary('monitoring-first', version, paused['monitoring-first'] ? 'paused' : 'active'), summary('monitoring-second', second, paused['monitoring-second'] ? 'paused' : 'active')]
  const stateOf = id => ({ ...state, monitoring_id: id, monitorings: monitorings(), active: id === 'monitoring-second' ? second : version, paused: paused[id],
   candidates: id === 'monitoring-second' ? [] : state.candidates, candidates_next_offset: null })
  try {
   await page.addInitScript(([nextLocale, nextTheme, projectId]) => {
    localStorage.setItem('rainver:locale', nextLocale)
    localStorage.setItem('rainver:theme', nextTheme)
    localStorage.setItem(`project.sidecar.${projectId}.open`, 'false')
   }, [locale, theme, project])
   await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/v1', '')
    const json = data => route.fulfill({ json: data })
    if (request.method() !== 'GET') {
     writes.push({ path, body: request.postDataJSON() })
     if (path === '/actions/project.monitoring.state.update') {
      const target = request.postDataJSON().expected_version_id === second.id ? 'monitoring-second' : 'monitoring-first'
      paused[target] = request.postDataJSON().paused
      return json({ status: 'succeeded', data: { id: request.postDataJSON().expected_version_id, space_id: space, project_id: project } })
     }
     return route.fulfill({ status: 404, json: { detail: 'Unexpected write in monitoring fixture' } })
    }
    if (path === '/me') return json({ id: 'user-monitor', name: 'Tester', default_space_id: space, instance_role: 'member' })
    if (path === '/me/spaces') return json([{ id: space, name: 'Monitor Space', type: 'personal', role: 'owner' }])
    if (path === '/me/plugins/effective') return json({ spaces: [] })
    if (path === `/projects/${project}/overview`) return json({ project: { id: project, name: 'Agent 信息观察', status: 'active' }, brief: null, attention: [] })
    if (path === `/projects/${project}`) return json({ id: project, space_id: space, name: 'Agent 信息观察', status: 'active' })
    if (path === '/projects') return json(pageOf([{ id: project, name: 'Agent 信息观察' }]))
    if (path.endsWith('/information-monitoring')) { reads.push(url.searchParams.get('monitoring_id')); return json(stateOf(url.searchParams.get('monitoring_id') ?? 'monitoring-first')) }
    if (path.endsWith('/inquiry/threads')) return json([])
    if (path === '/sources/goals') return json({ goals: [] })
    if (path === '/sources/gmail/connections') return json({ configured: false, connections: [] })
    if (['/sources/project-items', '/sources/evidence', '/sources/post-processing/decisions'].includes(path)) return json(pageOf([]))
    if (path === '/reader/annotations') return json({ items: [] })
    if (path === '/sources/channels' || ['/sources/bindings', '/sources/extraction-profiles', '/sources/health', '/members'].some(suffix => path.endsWith(suffix))) return json([])
    return route.fulfill({ status: 404, json: { detail: 'Not part of the monitoring fixture' } })
   })
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project}/sources?tab=candidates`)
   const choice = page.getByTestId('monitoring-choice')
   await choice.waitFor()
   assert.match(await choice.innerText(), en ? /2 independent monitorings in this Project/ : /此项目有 2 个独立的关注任务/)
   await page.getByRole('link', { name: candidate.title, exact: true }).waitFor()
   await mkdir('/tmp/rainver-project-monitoring', { recursive: true })
   assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `no overflow at ${width}px`)
   await page.screenshot({ path: `/tmp/rainver-project-monitoring/several-${locale}-${theme}-${width}.png`, animations: 'disabled', fullPage: true })

   // Pause the one shown: its own version, nothing else.
   await page.getByRole('button', { name: en ? 'Pause' : '暂停', exact: true }).click()
   await page.getByRole('button', { name: en ? 'Resume' : '恢复', exact: true }).waitFor()
   assert.deepEqual(writes.map(write => [write.path, write.body.expected_version_id, write.body.paused]), [['/actions/project.monitoring.state.update', version.id, true]])
   assert.equal(reads.at(-1), 'monitoring-first')

   // Choose the other: read by its id, its own objective, still paused (it was), the first one's pause unchanged.
   await page.getByRole('button', { name: en ? 'Monitoring' : '关注任务', exact: true }).click()
   const option = page.getByRole('option', { name: en ? `2. ${second.config.objective} (paused)` : `2. ${second.config.objective}（已暂停）`, exact: true })
   await option.waitFor()
   await page.screenshot({ path: `/tmp/rainver-project-monitoring/several-menu-${locale}-${theme}-${width}.png`, animations: 'disabled' })
   await option.click()
   await page.getByText(second.config.objective, { exact: true }).first().waitFor()
   assert.equal(reads.at(-1), 'monitoring-second')
   await page.getByRole('button', { name: en ? 'Resume' : '恢复', exact: true }).waitFor()
   assert.equal(writes.length, 1)
   assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `no overflow at ${width}px after switching`)
   await page.screenshot({ path: `/tmp/rainver-project-monitoring/several-second-${locale}-${theme}-${width}.png`, animations: 'disabled', fullPage: true })
   assert.deepEqual(errors, [])
  } catch (error) {
   console.error(page.url(), (await page.locator('body').innerText()).slice(0, 1800))
   throw error
  } finally { await page.close() }
 })
}

// A paused monitoring whose resume by this writer waits for its Source's owner (ADR 0039 §2): the view says it stays
// paused until they approve, never that it resumed, and offers no second retime while one waits. Both languages,
// both themes, phone and desktop widths.
for (const [locale, theme, width] of [['en', 'light', 390], ['zh-CN', 'light', 1280], ['en', 'dark', 1280], ['zh-CN', 'dark', 390]]) {
 test(`Project monitoring says a resume waits for the Source owner (${locale}, ${theme}, ${width})`, async () => {
  const en = locale === 'en'
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
  const space = 'space-monitor', project = 'project-monitor'
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const ruled = { ...version, config: { ...config, schedule: { digest_time: '07:00', recent_window_candidates: 100, collection: { kind: 'interval', every_minutes: 120 } } } }
  const waiting = { ...state, active: ruled, paused: true, latest_run: null, owner_request: { request_id: 'request-resume', action: 'resume' },
   schedule: { confirmed: true, next_run_at: null, blocked_reason: null, rule: ruled.config.schedule.collection, digest_time: '07:00', proposed: null } }
  try {
   await page.addInitScript(([nextLocale, nextTheme, projectId]) => {
    localStorage.setItem('rainver:locale', nextLocale)
    localStorage.setItem('rainver:theme', nextTheme)
    localStorage.setItem(`project.sidecar.${projectId}.open`, 'false')
   }, [locale, theme, project])
   await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.replace('/api/v1', '')
    const json = data => route.fulfill({ json: data })
    if (request.method() !== 'GET') return route.fulfill({ status: 404, json: { detail: 'Read-only fixture' } })
    if (path === '/me') return json({ id: 'user-monitor', name: 'Tester', default_space_id: space, instance_role: 'member' })
    if (path === '/me/spaces') return json([{ id: space, name: 'Monitor Space', type: 'personal', role: 'owner' }])
    if (path === '/me/plugins/effective') return json({ spaces: [] })
    if (path === `/projects/${project}/overview`) return json({ project: { id: project, name: 'Agent 信息观察', status: 'active' }, brief: null, attention: [] })
    if (path === `/projects/${project}`) return json({ id: project, space_id: space, name: 'Agent 信息观察', status: 'active' })
    if (path === '/projects') return json(pageOf([{ id: project, name: 'Agent 信息观察' }]))
    if (path.endsWith('/information-monitoring')) return json(waiting)
    if (path.endsWith('/inquiry/threads')) return json([])
    if (path === '/sources/goals') return json({ goals: [] })
    if (path === '/sources/gmail/connections') return json({ configured: false, connections: [] })
    if (['/sources/project-items', '/sources/evidence', '/sources/post-processing/decisions'].includes(path)) return json(pageOf([]))
    if (path === '/reader/annotations') return json({ items: [] })
    if (path === '/sources/channels' || ['/sources/bindings', '/sources/extraction-profiles', '/sources/health', '/members'].some(suffix => path.endsWith(suffix))) return json([])
    return route.fulfill({ status: 404, json: { detail: 'Not part of the monitoring fixture' } })
   })
   await page.goto(`${baseUrl}/spaces/${space}/projects/${project}/sources?tab=candidates`)
   const notice = page.getByTestId('monitoring-owner-request')
   await notice.waitFor()
   assert.match(await notice.innerText(), en ? /^Asked the Source's owner: .*It stays paused; once they approve, it resumes and runs as you\./ : /^已请求该来源的所有者：.*监测仍保持暂停；对方批准后才会恢复/)
   assert.equal(await notice.getAttribute('role'), 'status')
   await page.getByRole('button', { name: en ? 'Resume' : '恢复', exact: true }).waitFor()
   assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `no overflow at ${width}px`)
   await mkdir('/tmp/rainver-project-monitoring', { recursive: true })
   await page.screenshot({ path: `/tmp/rainver-project-monitoring/owner-request-${locale}-${theme}-${width}.png`, animations: 'disabled', fullPage: true })
   assert.deepEqual(errors, [])
  } catch (error) {
   console.error(page.url(), (await page.locator('body').innerText()).slice(0, 1800))
   throw error
  } finally { await page.close() }
 })
}
