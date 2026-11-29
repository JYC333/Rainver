import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {after,before,test} from 'node:test'
import {chromium} from 'playwright-core'
import {createServer,preview} from 'vite'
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
   if (path === '/plugins/effective') return json({ plugins: {} })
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

// ResearchSetupDialog is not mounted by any route of the built app (the
// production bundle tree-shakes it), so this test serves the real dialog
// module from a Vite dev server with the same config. Only the auth hook and
// the space-aware link it imports are stubbed, as in its unit test.
const setupHarness = {
 name: 'research-setup-harness',
 enforce: 'pre',
 resolveId(source, importer) {
  if (source === 'virtual:research-setup-harness') return '\0research-setup-harness'
  if (importer?.endsWith('/modules/projects/ResearchSetupDialog.tsx') && source === '../../contexts/AuthContext') return '\0research-setup-auth'
  if (importer?.endsWith('/modules/projects/ResearchSetupDialog.tsx') && source === '../../core/spaceNav') return '\0research-setup-link'
 },
 load(id) {
  if (id === '\0research-setup-auth') return "export const useAuth = () => ({ currentUser: { id: 'user-setup' } })"
  if (id === '\0research-setup-link') return "import { createElement } from 'react'\nexport const SpaceLink = ({ to, ...props }) => createElement('a', { href: to, ...props })"
  if (id !== '\0research-setup-harness') return
  return `import { createElement as h, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '/src/index.css'
import '/src/i18n'
import { ResearchSetupDialog } from '/src/modules/projects/ResearchSetupDialog.tsx'
const draft = { research_question: 'How should agent memory be evaluated?', research_context_version_id: 'context-setup', query_strategy_id: 'strategy-setup', history_mode: 'bounded_range', from: '', to: '', max_items: '50', monitoring_field: 'submittedDate', report_depth: 'quick', question_refine_skipped: false, execution: { model_provider_id: '', model_name: '' } }
window.__setupOpenChanges = []
function Harness() {
 const [open, setOpen] = useState(true)
 return h('main', null, h('p', null, open ? 'Setup harness: open' : 'Setup harness: closed'), h(ResearchSetupDialog, { projectId: 'project-setup', workflowId: 'workflow-setup', threadId: 'thread-setup', open, draft, busyAction: null, modelProviders: [], providerVendors: [], canAct: true, onOpenChange: next => { window.__setupOpenChanges.push(next); setOpen(next) }, onSave: async () => true, onStart: async () => true }))
}
createRoot(document.getElementById('root')).render(h(Harness))`
 },
 configureServer(devServer) {
  devServer.middlewares.use(async (request, response, next) => {
   if (!request.url?.startsWith('/__research-setup')) return next()
   const html = await devServer.transformIndexHtml(request.url, '<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__research-setup-harness"></script></body></html>')
   response.setHeader('Content-Type', 'text/html')
   response.end(html)
  })
 },
}

test('Shared DatePicker stays operable inside the modal ResearchSetupDialog', async () => {
 const devServer = await createServer({ mode: 'development', logLevel: 'warn', plugins: [setupHarness], server: { host: '127.0.0.1', hmr: false }, optimizeDeps: { entries: ['src/modules/projects/ResearchSetupDialog.tsx'] } })
 await devServer.listen()
 const devUrl = `http://127.0.0.1:${devServer.httpServer.address().port}`
 try {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 1280, height: 560 }, { width: 390, height: 700 }]) {
   const page = await browser.newPage({ viewport, serviceWorkers: 'block' })
   const errors = []
   const writes = []
   page.on('pageerror', error => errors.push(error.message))
   try {
    await page.route('**/api/v1/**', async route => {
     const request = route.request()
     const path = new URL(request.url()).pathname.replace('/api/v1', '')
     if (request.method() !== 'GET') {
      writes.push(path)
      return route.fulfill({ json: { id: 'workflow-setup', state_json: {} } })
     }
     if (path === '/sources/custom-source-credentials') return route.fulfill({ json: [] })
     return route.fulfill({ status: 404, json: { detail: 'Not part of the setup fixture' } })
    })
    await page.goto(`${devUrl}/__research-setup`)
    const setup = page.getByRole('dialog', { name: 'Set up initial material intake', exact: true })
    await setup.waitFor()
    await setup.getByRole('navigation', { name: 'Setup steps' }).getByRole('button', { name: /Initial import/ }).click()
    const trigger = setup.getByRole('button', { name: 'History from', exact: true })
    const calendar = setup.getByRole('dialog', { name: 'History from', exact: true })
    const isFocused = locator => locator.evaluate(element => element === document.activeElement)
    const calendarCloses = () => calendar.waitFor({ state: 'detached', timeout: 3000 }).then(() => true, () => false)
    const focusInsideSetup = () => setup.evaluate(element => element.contains(document.activeElement) && document.activeElement !== document.body)
    const placeholder = await trigger.innerText()
    assert.equal(placeholder.trim(), 'Choose a date')

    // Pointer: open, change month, pick a day. The calendar lives inside the
    // setup dialog, so the click neither dismisses it nor loses focus.
    await trigger.click()
    await calendar.waitFor()
    assert.equal(await page.getByRole('dialog', { name: 'History from', exact: true }).count(), 1)
    assert.ok(await calendar.evaluate((element, root) => element.parentElement.closest('[role="dialog"]') === root, await setup.elementHandle()), 'calendar is nested in the setup dialog content')
    assert.ok(await focusInsideSetup(), 'opening the calendar moves focus into it')
    await calendar.getByRole('button', { name: 'Next month', exact: true }).click()
    const day = calendar.locator('[data-date$="-15"]')
    const picked = await day.getAttribute('data-date')
    await day.click()
    assert.ok(await calendarCloses(), `${viewport.width}x${viewport.height}: selecting ${picked} closes the calendar`)
    const expected = await page.evaluate(value => { const [year, month, date] = value.split('-').map(Number); return new Intl.DateTimeFormat('en', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(year, month - 1, date)) }, picked)
    assert.equal((await trigger.innerText()).trim(), expected, `${viewport.width}x${viewport.height}: picked ${picked}`)
    assert.ok(await isFocused(trigger), 'selecting a day returns focus to the trigger')
    assert.ok(await setup.isVisible(), 'a pointer click inside the calendar keeps the setup dialog open')
    assert.deepEqual(await page.evaluate(() => window.__setupOpenChanges), [])

    // Keyboard: Tab stays inside the modal, Escape closes only the calendar.
    await trigger.click()
    await calendar.waitFor()
    await page.keyboard.press('Tab')
    assert.ok(await focusInsideSetup(), 'Tab from the open calendar stays in the setup dialog focus trap')
    await page.keyboard.press('Escape')
    assert.deepEqual(await page.evaluate(() => window.__setupOpenChanges), [], 'Escape is consumed by the calendar, not the setup dialog')
    assert.ok(await calendarCloses(), 'Escape closes the calendar')
    assert.ok(await isFocused(trigger), 'Escape returns focus to the trigger')
    assert.ok(await setup.isVisible(), 'the setup dialog stays open after Escape')

    // Tab leaving the whole control closes the calendar and keeps the new focus.
    await trigger.click()
    await calendar.waitFor()
    const control = await trigger.evaluateHandle(element => element.parentElement)
    let left = false
    for (let step = 0; step < 60 && !left; step++) {
     await page.keyboard.press('Tab')
     left = await control.evaluate(root => !root.contains(document.activeElement))
    }
    assert.ok(left, 'Tab reaches a field after the date control')
    assert.ok(await calendarCloses(), 'Tab out of the control closes the calendar')
    const after = await page.evaluate(() => ({ tag: document.activeElement?.tagName, label: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim().slice(0, 40) }))
    assert.ok(await focusInsideSetup(), `focus stays on the next setup field ${JSON.stringify(after)}`)
    assert.ok(!(await isFocused(trigger)), 'closing on Tab does not pull focus back to the trigger')
    await page.waitForTimeout(100)
    assert.ok(await control.evaluate(root => !root.contains(document.activeElement)) && await focusInsideSetup(), `focus is kept ${JSON.stringify(after)}`)
    assert.ok(await setup.isVisible(), 'Tab away keeps the setup dialog open')
    assert.deepEqual(writes, [], 'date picking does not save the setup')
    assert.deepEqual(errors, [])
   } catch (error) {
    console.error(`${viewport.width}x${viewport.height}`, await page.evaluate(() => ({ changes: window.__setupOpenChanges, active: document.activeElement?.outerHTML.slice(0, 200), calendarOpen: Boolean(document.querySelector('[role="dialog"][aria-label="History from"]')) })).catch(() => null))
    throw error
   } finally { await page.close() }
  }
 } finally { await devServer.close() }
})
