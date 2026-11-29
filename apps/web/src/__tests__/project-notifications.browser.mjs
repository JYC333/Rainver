import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { shellUiEn } from '../i18n/shellUi.en.ts'
import { shellUiZhCN } from '../i18n/shellUi.zh-CN.ts'

const space = { id: 'notice-space', name: 'Home', type: 'personal', role: 'owner' }
const project = {
  id: 'notice-project', space_id: space.id, name: 'Reading group', status: 'active',
  owner_user_id: 'someone-else', current_user_can_read: true, current_user_can_write: false,
  created_at: '2026-11-17T10:00:00Z', updated_at: '2026-11-17T10:00:00Z',
}
const projectPath = `/projects/${project.id}`
const connectorPath = '/me/connectors/wechat'
const room = { id: 'fixture-room', title: project.name, space_id: space.id, project_id: project.id, is_mainline: true, status: 'active' }
const cliProfileId = '35664ff9-13ac-4ed9-97c4-889d94c84778'
const providerProfileId = 'c06a69cc-b663-48c8-adb5-9b22ece7f089'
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

for (const [locale, width, theme, copy] of [
  ['en', 1280, 'dark', shellUiEn],
  ['zh-CN', 390, 'light', shellUiZhCN],
]) {
  test(`personal connector and Project viewer preferences (${locale}, ${width}px)`, async () => {
    const page = await browser.newPage({ viewport: { width, height: width >= 768 ? 550 : 844 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(8_000)
    if (process.env.NOTIFICATION_DEBUG) {
      page.on('pageerror', error => console.error(error))
      page.on('console', message => { if (message.type() === 'error') console.error(message.text()) })
    }
    const N = copy.notifications
    let state = 'disconnected'
    let wechat = false
    let personalModel = { mode: 'automatic' }
    let modelState = 'uninitialized'
    let releaseModel
    const firstModelResponse = new Promise(resolve => { releaseModel = resolve })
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
      await page.screenshot({ path: `${process.env.NOTIFICATION_SHOTS}/${locale}-${name}.png`, animations: 'disabled' })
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
        if (path === '/me') return json({ id: 'current-user', name: 'Casey', default_space_id: space.id, is_instance_admin: width >= 768 })
        if (path === '/me/spaces') return json([space])
        if (path === '/plugins/effective') return json({ plugins: {} })
        if (path === '/focus-areas') return json([])
        if (path.endsWith('/conversation-backends')) return json({ options: [], binding: null })
        if (path.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: '' })
        if (path === projectPath) return json(project)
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
        if (path === connectorPath + '/model') {
          assert.equal(route.request().headers()['x-rainver-space-id'], undefined)
          if (route.request().method() === 'PUT') personalModel = route.request().postDataJSON()
          await firstModelResponse
          if (modelState === 'error') return route.fulfill({ status: 503, json: {} })
          const last_reply = modelState === 'ready' ? { model: 'opencode/observed' }
            : modelState === 'no-free' ? { model: null } : null
          const availability = modelState === 'uninitialized' ? 'uninitialized' : 'ready'
          return json({ selection: personalModel, availability, last_reply, options: modelState === 'ready' ? [{
            mode: 'cli', id: cliProfileId, name: 'Server OpenCode',
            models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }, { id: 'opencode/deepseek-v4-flash-free', name: 'DeepSeek Free' }],
            free_model_ids: ['opencode/big-pickle', 'opencode/deepseek-v4-flash-free'],
          }, { mode: 'cli', id: providerProfileId, name: 'Provider-backed OpenCode',
            models: [{ id: 'provider-model', name: 'Provider Model' }], free_model_ids: [],
          }] : [] })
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
      const preferenceEntry = page.getByRole('button', { name: N.projectTitle, exact: true })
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
      if (width < 768) await page.getByRole('button', { name: copy.nav.more, exact: true }).click()
      const connectorEntry = page.getByRole('link', { name: copy.nav.connectors, exact: true })
      await connectorEntry.waitFor()
      if (width >= 768) {
        const rail = page.getByRole('navigation', { name: copy.shell.global_navigation })
        assert.ok(await rail.evaluate(nav => nav.scrollHeight > nav.clientHeight))
        await connectorEntry.scrollIntoViewIfNeeded()
        assert.equal(await connectorEntry.evaluate(link => link.closest('nav').scrollTop > 0), true)
      }
      await shot('connector-entry')
      await connectorEntry.click()
      await page.getByRole('heading', { name: N.wechat }).waitFor()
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
      await page.getByText(N.replyLoading, { exact: true }).waitFor()
      await shot('model-loading')
      releaseModel()
      const settings = page.getByRole('form', { name: N.replyModel })
      await settings.getByText(N.replyUninitialized, { exact: true }).waitFor()
      await settings.getByText(N.replyNoSuccessfulReply, { exact: true }).waitFor()
      await shot('model-uninitialized')
      modelState = 'no-free'
      await page.getByRole('button', { name: N.refresh }).click()
      await settings.getByText(N.replyAutomaticUnavailable, { exact: true }).waitFor()
      await settings.getByText(N.replyLastModel.replace('{{model}}', N.replyUnknownModel), { exact: true }).waitFor()
      await shot('model-no-free')
      modelState = 'error'
      await page.getByRole('button', { name: N.refresh }).click()
      await page.getByText(N.replyLoadError, { exact: true }).waitFor()
      await shot('model-error')
      modelState = 'ready'
      await page.getByRole('button', { name: N.retry, exact: true }).click()
      await settings.getByText(N.replyHelp, { exact: true }).waitFor()
      await settings.getByText(N.replyLastModel.replace('{{model}}', 'opencode/observed'), { exact: true }).waitFor()
      const modelMode = settings.getByRole('button', { name: N.replyModel, exact: true })
      await modelMode.focus()
      await page.keyboard.press('Enter')
      await page.getByRole('option', { name: N.replyCli, exact: true }).waitFor()
      await page.keyboard.press('Escape')
      assert.equal(await modelMode.evaluate(button => document.activeElement === button), true)
      await modelMode.click()
      assert.equal(await page.getByRole('option', { name: 'API provider', exact: false }).count(), 0)
      await page.getByRole('option', { name: N.replyCli, exact: true }).click()
      const modelPicker = settings.getByRole('button', { name: N.replyModelChoice, exact: true })
      assert.equal(await modelPicker.isDisabled(), true)
      await settings.getByRole('button', { name: N.replyCli, exact: true }).click()
      await page.getByRole('option', { name: 'Server OpenCode', exact: true }).click()
      await modelPicker.click()
      await page.getByRole('option', { name: 'Big Pickle', exact: true }).click()
      await settings.getByRole('checkbox', { name: N.replyFallback }).check()
      await settings.getByRole('button', { name: N.replySave }).click()
      await settings.getByRole('status').waitFor()
      assert.deepEqual(personalModel, { mode: 'cli', runtime_profile_id: cliProfileId, model: 'opencode/big-pickle', fallback: true })
      await shot('connector-model-saved')
      await page.reload()
      await settings.getByText('Big Pickle', { exact: true }).waitFor()
      await settings.getByRole('button', { name: N.replyCli, exact: true }).click()
      await page.getByRole('option', { name: 'Provider-backed OpenCode', exact: true }).click()
      await modelPicker.click()
      await page.getByRole('option', { name: 'Provider Model', exact: true }).click()
      await settings.getByText(N.replyFallbackHelp, { exact: true }).waitFor()
      await settings.getByRole('checkbox', { name: N.replyFallback }).check()
      await settings.getByRole('button', { name: N.replySave }).click()
      await settings.getByText(N.replySaved, { exact: true }).waitFor()
      assert.deepEqual(personalModel, { mode: 'cli', runtime_profile_id: providerProfileId, model: 'provider-model', fallback: true })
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
      releaseModel()
      await page.close()
    }
  })
}
