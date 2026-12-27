import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { shellUiEn } from '../i18n/shellUi.en.ts'
import { shellUiZhCN } from '../i18n/shellUi.zh-CN.ts'
import { projectUiEn } from '../i18n/projectUi.en.ts'
import { projectUiZhCN } from '../i18n/projectUi.zh-CN.ts'

const space = { id: 'notice-space', name: 'Home', type: 'personal', role: 'owner' }
const project = {
  id: 'notice-project', space_id: space.id, name: 'Reading group', status: 'active',
  owner_user_id: 'someone-else', current_user_can_read: true, current_user_can_write: false,
  created_at: '2026-11-17T10:00:00Z', updated_at: '2026-11-17T10:00:00Z',
}
const otherSpace = { id: 'other-space', name: 'Lab', type: 'team', role: 'owner' }
const projectPath = `/projects/${project.id}`
const connectorPath = '/me/connectors/wechat'
const browserPath = '/me/connectors/browser'
const room = { id: 'fixture-room', title: project.name, space_id: space.id, project_id: project.id, is_mainline: true, status: 'active' }
let server, browser, baseUrl
before(async () => {
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

for (const [locale, copy] of [['en', shellUiEn], ['zh-CN', shellUiZhCN]])
for (const width of [1280, 900, 390])
for (const theme of ['dark', 'light']) {
  test(`personal connector and Project viewer preferences (${locale}, ${width}px, ${theme})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: width >= 768 ? 550 : 844 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(8_000)
    if (process.env.NOTIFICATION_DEBUG) {
      page.on('pageerror', error => console.error(error))
      page.on('console', message => { if (message.type() === 'error') console.error(message.text()) })
    }
    const N = copy.notifications
    let state = 'disconnected'
    const origin = 'https://example.test'
    const browserState = { hosts:[{id:'host',name:'Laptop',online:true}],agents:[{id:'other-agent',name:'Editor',space_id:otherSpace.id},{id:'agent',name:'Editor',space_id:space.id}],projects:[{id:project.id,name:project.name,space_id:space.id},{id:'elsewhere',name:'Elsewhere',space_id:otherSpace.id}],runs:[],tasks:[{id:'task',title:'Synthetic private task',private_tab:true}],grants:[] }
    let refuseResume = true
    let wechat = false
    let resultRevoked = false
    const resultId = '483fa83e-d46c-4fb2-8cda-4462ab221080'
    const replyText = 'Saved reply\n' + 'LongReply'.repeat(70)
    let polls = 0
    let sessionExpired = false
    let failPreferencesOnce = true
    let preferenceWrites = 0
    const externalRequests = []
    const shot = async name => {
      if (!process.env.NOTIFICATION_SHOTS) return
      await mkdir(process.env.NOTIFICATION_SHOTS, { recursive: true })
      await page.screenshot({ path: `${process.env.NOTIFICATION_SHOTS}/${locale}-${width}-${theme}-${name}.png`, animations: 'disabled' })
    }
    try {
      await page.addInitScript(([language, color]) => {
        localStorage.setItem('rainver:locale', language)
        localStorage.setItem('rainver:theme', color)
        localStorage.setItem('rainver:rail-expanded', 'true')
      }, [locale, theme])
      await page.route('**/*', async route => {
        const url = new URL(route.request().url())
        if (url.origin !== baseUrl) { externalRequests.push(url.host); return route.abort() }
        if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
        const json = data => route.fulfill({ json: data })
        const path = url.pathname.slice('/api/v1'.length)
        if (path === '/me') return json({ id: 'current-user', display_name: 'Casey', default_space_id: space.id, is_instance_admin: width >= 768 })
        if (path === '/me/spaces') return json([space, otherSpace])
        if (path === '/auth/browser-accounts') return json({ accounts: [] })
        if (path === '/me/connectors/gmail') return json({ owner_user_id: 'current-user', configured: false, projects: [], mailboxes: [] })
        if (path === '/me/plugins/effective') return json({ spaces: [] })
        if (path === '/focus-areas') return json([])
        if (path.endsWith('/conversation-backends')) return json({ options: [], binding: null })
        if (path.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: '' })
        if (path === projectPath) return json(project)
        if (path === projectPath + '/board') return json({ cards: [] })
        if (path === projectPath + '/mainline-room') return json({ room, viewer_can_write: false })
        if (path === `/rooms/${room.id}`) return json({ room, agent_members: [], user_members: [], viewer_can_write: false })
        if (path === projectPath + '/overview') return json({ project, brief: null, attention: [] })
        if (path === projectPath + '/notification-preferences') {
          if (route.request().method() === 'PUT') {
            preferenceWrites += 1
            wechat = route.request().postDataJSON().wechat
            failPreferencesOnce = true
            return route.abort('connectionreset')
          }
          if (failPreferencesOnce) {
            failPreferencesOnce = false
            return route.fulfill({ status: 503, json: {} })
          }
          return json({ in_app: true, wechat })
        }
        if (path.startsWith(browserPath)) {
          assert.equal(route.request().headers()['x-rainver-space-id'], undefined)
          if (route.request().method()==='POST') {
            const data=route.request().postDataJSON()
            if (['monitor','connect'].includes(data.action)) return json({status:'connected',active:2,paused:1})
            if (data.action==='detect') return json({status:'detected',browsers:['chrome','msedge']})
            if (data.action==='grant') {
              const inProject = Boolean(data.project_id)
              assert.equal(data.settings.edit,!inProject)
              assert.equal(data.settings.unknown_effects,inProject)
              if (inProject) {
                assert.equal(data.project_id,project.id)
                assert.equal(data.settings.existing_tab,true)
                assert.equal(data.settings.start_path,undefined)
                assert.equal(data.settings.capture,true)
                assert.equal(data.settings.navigate,true)
                assert.equal(data.settings.share_counts,false)
              } else if (data.task_id) {
                assert.equal(data.settings.existing_tab,true)
                assert.equal(data.settings.share_counts,false)
              } else assert.equal(data.settings.start_path,'/workspace/editor')
              browserState.grants=[{...data,settings:{...data.settings,project_scope:inProject||undefined},id:'grant',task_key:data.project_id ?? data.task_id ?? '*',paused:false}]
            } else if (data.action==='resume' && refuseResume) {
              refuseResume=false
              return json({status:'resume_refused'})
            } else if(data.action==='revoke') browserState.grants=[]
            else browserState.grants[0].paused=data.action==='pause'
            if (data.action === 'resume') return json({ status: 'authorization_resumed' })
            return json({status:'ok'})
          }
          return json(browserState)
        }
        if (path === connectorPath) {
          assert.equal(route.request().headers()['x-rainver-space-id'], undefined)
          if (route.request().method() === 'DELETE') state = 'disconnected'
          return json({ status: state })
        }
        if (path === connectorPath + '/results/' + resultId) {
          assert.equal(route.request().headers()['x-rainver-space-id'], undefined)
          if (resultRevoked) return route.fulfill({ status: 404, json: {} })
          return json({ items: [{ title: null, space: null, text: replyText }] })
        }
        if (path === connectorPath + '/binding') return json({ id: 'fixture', qr_content: 'https://weixin.qq.com/example', expires_at: '2099-01-01T00:00:00Z' })
        if (path === connectorPath + '/binding/poll') {
          if (++polls === 1) return route.fulfill({ status: 502, json: {} })
          if (polls === 2) return json({ status: 'pin_required' })
          assert.deepEqual(route.request().postDataJSON(), { id: 'fixture', pin: '123456' })
          state = 'awaiting_message'
          return json({ status: state })
        }
        if (path === connectorPath + '/context') {
          state = sessionExpired ? 'disconnected' : 'connected'
          return json({ status: state })
        }
        return json({ items: [], total: 0 })
      })

      await page.goto(`${baseUrl}/spaces/${space.id}${projectPath}`)
      await page.getByTestId('project-menu').click()
      const preferenceEntry = page.getByRole('menuitem', { name: N.projectTitle, exact: true })
      await preferenceEntry.waitFor()
      await shot('project-entry')
      await preferenceEntry.click()
      const dialog = page.getByRole('dialog', { name: N.projectTitle })
      await dialog.getByRole('button', { name: N.retry }).click()
      await dialog.getByText(N.projectNotReady).waitFor()
      const checkbox = dialog.getByRole('checkbox', { name: N.projectWechat })
      await checkbox.waitFor()
      assert.equal(await checkbox.isChecked(), false)
      await dialog.getByText(N.inApp).waitFor()
      await checkbox.click()
      await dialog.getByText(N.confirmingPreference).waitFor()
      await dialog.getByRole('button', { name: N.retry }).waitFor()
      assert.equal(await checkbox.count(), 0)
      await shot('project-preferences-pending')
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await dialog.locator('input[type=checkbox]:checked').waitFor()
      assert.equal(wechat, true)
      assert.equal(preferenceWrites, 1)
      assert.equal(await dialog.getByRole('link', { name: copy.nav.connectors }).getAttribute('href'), '/connectors')
      await shot('project-preferences')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      // Connectors is an entry of the account menu, on a phone's header as in the desktop rail.
      // A phone's Project header has only the Project's own controls; the account menu is one step back.
      if (width === 390) await page.getByRole('link', { name: (locale === 'en' ? projectUiEn : projectUiZhCN).project_ui.tabs.back, exact: true }).click()
      await page.getByRole('button', { name: copy.shell.account_menu.replace('{{name}}', 'Casey'), exact: true }).click()
      const connectorEntry = page.getByRole('menu').getByRole('menuitem', { name: copy.nav.connectors, exact: true })
      await connectorEntry.waitFor()
      // On a short screen the menu scrolls; the entry can be brought fully on screen.
      await connectorEntry.scrollIntoViewIfNeeded()
      assert.ok(await connectorEntry.evaluate(entry => {
        const box = entry.getBoundingClientRect()
        return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth
          && entry.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
      }))
      await shot('connector-entry')
      await connectorEntry.click()
      await page.getByRole('heading', { name: N.wechat }).waitFor()
      await page.getByRole('heading', { name: N.browser.title }).waitFor()
      const choose = async (key, name) => {
        await page.getByLabel(N.browser[key], {exact:true}).click()
        await page.getByRole('option', {name,exact:true}).click()
      }
      await choose('host','Laptop')
      await page.getByRole('button',{name:N.browser.detect}).click()
      await page.getByRole('button',{name:N.browser.connect,exact:true}).click()
      await page.getByText(N.browser.connected+' · '+N.browser.running+' 2 · '+N.browser.paused+' 1').waitFor()
      await choose('agent','Editor · Home')
      await choose('scope',N.browser.standing)
      await page.getByPlaceholder('https://example.com').fill(origin)
      await page.getByLabel(N.browser.startPath).fill('/workspace/editor')
      await choose('mode',N.browser.custom)
      await page.getByLabel(N.browser.forms).check()
      const formsHelp = page.getByText(N.browser.formsHelp, { exact: true })
      await formsHelp.waitFor()
      assert.equal(await page.getByRole('button', { name: N.browser.grant }).isEnabled(), false)
      await formsHelp.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await shot('forms-dependencies')
      await page.getByLabel(N.browser.navigate).check()
      assert.equal(await formsHelp.isVisible(), true)
      await page.getByLabel(N.browser.unknown_effects).check()
      await formsHelp.waitFor({ state: 'hidden' })
      assert.equal(await page.getByRole('button', { name: N.browser.grant }).isEnabled(), true)
      await page.getByLabel(N.browser.forms).uncheck()
      await page.getByLabel(N.browser.unknown_effects).uncheck()
      await page.getByLabel(N.browser.edit).check()
      await page.getByRole('button',{name:N.browser.grant}).click()
      await page.getByRole('button',{name:N.browser.pause}).waitFor()
      await page.getByRole('heading',{name:N.browser.title}).evaluate(el=>el.scrollIntoView())
      await shot('browser')
      await page.getByRole('button',{name:N.browser.pause}).evaluate(el=>el.scrollIntoView({block:'center'}))
      await shot('grant')
      await page.getByRole('button',{name:N.browser.pause}).click()
      await page.getByRole('button',{name:N.browser.resume}).click()
      await page.getByText(N.browser.resume_refused, { exact:true }).waitFor()
      await shot('resume-refused')
      await page.getByRole('button',{name:N.browser.resume}).click()
      await page.getByText(N.browser.authorization_resumed, { exact: true }).waitFor()
      await page.getByRole('button',{name:N.browser.pause}).waitFor()
      await page.getByRole('button',{name:N.browser.revoke}).click()
      await page.getByRole('button',{name:N.browser.resume}).waitFor({state:'hidden'})
      await choose('scope',N.browser.privateTask+' · Synthetic private task')
      await choose('tabMode',N.browser.existing)
      await page.getByText(N.browser.existingHelp).waitFor()
      await choose('mode',N.browser.edit)
      await page.getByText(N.browser.existingHelp).evaluate(el => el.scrollIntoView({ block: 'center' }))
      await shot('existing-tab')
      await page.getByRole('button',{name:N.browser.grant}).click()
      await page.getByRole('button',{name:N.browser.revoke}).click()
      await page.getByRole('button',{name:N.browser.revoke}).waitFor({state:'hidden'})
      await page.getByLabel(N.browser.scope,{exact:true}).click()
      assert.equal(await page.getByRole('option',{name:/Elsewhere/}).count(),0)
      await page.getByRole('option',{name:N.browser.project+' · '+project.name,exact:true}).click()
      const projectHelp = page.getByText(N.browser.projectHelp,{exact:true})
      await projectHelp.waitFor()
      await page.getByText(N.browser.projectTabHelp,{exact:true}).waitFor()
      await choose('mode',N.browser.projectClick)
      await projectHelp.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await shot('project-scope')
      await page.getByRole('button',{name:N.browser.grant}).click()
      await page.getByRole('button',{name:N.browser.revoke}).evaluate(el=>el.scrollIntoView({block:'center'}))
      await page.getByText(project.name,{exact:true}).waitFor()
      await page.getByText('Editor · Home · '+origin,{exact:true}).waitFor()
      await shot('project-grant')
      await page.getByRole('button',{name:N.browser.revoke}).click()
      await page.getByRole('button', { name: N.start }).click()
      await page.getByText(N.pollFailed).waitFor()
      assert.equal(await page.locator('canvas').count(), 1)
      await page.getByRole('button', { name: N.retry }).click()
      await page.getByLabel(N.pin).waitFor()
      assert.equal(await page.locator('canvas').count(), 1)
      await shot('connector-qr')
      await page.getByLabel(N.pin).fill('123456')
      await page.getByRole('button', { name: N.verify, exact: true }).click()
      await page.getByText(N.awaiting_message, { exact: true }).waitFor()
      await page.getByRole('button', { name: N.refresh }).click()
      await page.getByText(N.connected, { exact: true }).waitFor()
      const modelSettings = page.getByRole('link').and(page.locator('a[href="/settings#personal-assistant-model"]'))
      await modelSettings.waitFor()
      sessionExpired = true
      await page.getByRole('button', { name: N.refresh }).click()
      await page.getByText(N.disconnected, { exact: true }).waitFor()
      await page.getByRole('button', { name: N.start }).waitFor()
      assert.equal(await page.getByRole('button', { name: N.refresh }).count(), 0)
      await shot('connector-recovery')
      const resultUrl = `${baseUrl}/connectors?wechatResult=${resultId}`
      await page.goto(resultUrl)
      await page.getByRole('heading', { name: N.resultTitle }).waitFor()
      const reply = page.getByText('Saved reply', { exact: false })
      await reply.waitFor()
      assert.equal(await reply.textContent(), replyText)
      await shot('connector-result')
      await page.getByRole('link', { name: N.resultBack }).click()
      await page.getByRole('heading', { name: N.wechat, exact: true }).waitFor()
      resultRevoked = true
      await page.goto(resultUrl)
      await page.getByRole('alert').filter({ hasText: N.resultUnavailable }).waitFor()
      assert.equal(await reply.count(), 0)
      assert.equal(wechat, true)
      assert.deepEqual(externalRequests, [])
    } catch (error) {
      if (process.env.NOTIFICATION_DEBUG) console.error(page.url(), await page.locator('body').innerText())
      await shot('failure')
      throw error
    } finally {
      await page.close()
    }
  })
}
