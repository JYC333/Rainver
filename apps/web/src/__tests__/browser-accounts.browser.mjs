import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseUrl, browser, browserState, capture, fixtures, people, space } from '../test/browserAccountsFixture.mjs'

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`avatar menu: switch and add an account ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => {
      localStorage.setItem('rainver:locale', locale)
      localStorage.setItem('rainver:theme', theme)
    }, { locale, theme })
    const state = browserState(), errors = []
    const en = locale === 'en'
    const page = await context.newPage(), other = await context.newPage()
    for (const [name, tab] of [['page', page], ['other', other]]) { tab.on('pageerror', error => errors.push(error.message)); tab.setDefaultTimeout(10000); await fixtures(tab, state, name) }
    try {
      await page.goto(`${baseUrl}/spaces/${space}/command-center`)
      await other.goto(`${baseUrl}/spaces/${space}/command-center`)
      const avatar = page.getByTitle('Ada Lovelace', { exact: true })
      await avatar.click()
      const switchTo = page.getByRole('menuitem', { name: new RegExp(people['session-b'].display_name) })
      await switchTo.waitFor()
      await page.getByRole('menuitem', { name: en ? 'Sign out of all accounts' : '退出所有账号' }).waitFor()
      await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'))
      await capture(page, `menu-${locale}-${theme}-${width}`)

      // Adding: a refused password leaves the dialog open and the account unchanged.
      await page.getByRole('menuitem', { name: en ? 'Add another account' : '添加其他账号' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('button', { name: en ? 'Continue with Google' : '使用 Google 继续' }).waitFor()
      await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'))
      await capture(page, `add-${locale}-${theme}-${width}`)
      await dialog.getByLabel(en ? 'Email' : '邮箱').fill('ben@example.invalid')
      await dialog.getByLabel(en ? 'Password' : '密码').fill('not the password')
      await dialog.getByRole('button', { name: en ? 'Sign in and switch' : '登录并切换' }).click()
      await dialog.getByRole('alert').waitFor()
      await capture(page, `add-refused-${locale}-${theme}-${width}`)
      assert.equal(state.signIns[0].add_account, true)
      assert.equal(state.active, 'session-a')
      await page.keyboard.press('Escape')

      // Switching reloads this tab as Ben, and the other tab follows instead of writing as Ada.
      await other.evaluate(() => sessionStorage.setItem('rainver:conversation-draft:v1:room-1', 'an unsent draft of Ada'))
      const switchedAt = state.requests.length
      const writesFromLeavingTab = []
      const recordWrite = request => {
        const path = new URL(request.url()).pathname
        if (path.startsWith('/api/v1/') && path !== '/api/v1/auth/logout' && request.method() !== 'GET') {
          writesFromLeavingTab.push(request.headers()['x-rainver-account'])
        }
      }
      other.on('request', recordWrite)
      const otherNavigated = other.waitForEvent('framenavigated', { predicate: frame => frame === other.mainFrame() })
        .then(() => other.off('request', recordWrite))
      await avatar.click()
      await Promise.all([
        otherNavigated,
        page.getByRole('menuitem', { name: new RegExp(people['session-b'].display_name) }).click(),
      ])
      await page.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
      await other.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
      assert.deepEqual(state.switches, ['session-a'])
      assert.deepEqual(writesFromLeavingTab.filter(handle => handle !== 'session-a'), [])
      // The other tab dropped its draft and uses the new account on scoped reads.
      assert.equal(await other.evaluate(() => sessionStorage.getItem('rainver:conversation-draft:v1:room-1')), null)
      assert.ok(state.requests.slice(switchedAt).some(entry =>
        entry.tab === 'other' && entry.path === '/me/spaces' && entry.handle === 'session-b'))
      await capture(page, `switched-${locale}-${theme}-${width}`)
      assert.deepEqual(errors, [])
    } finally { await context.close() }
  })
}

test('a tab that missed the announcement is refused, then reloads as the current account', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  const state = browserState()
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  await fixtures(page, state)
  try {
    await page.goto(`${baseUrl}/spaces/${space}/command-center`)
    const avatar = page.getByTitle('Ada Lovelace', { exact: true })
    await avatar.waitFor()
    const refused = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v1/auth/browser-accounts')
    // Switch without broadcasting, before the account menu's request is handled.
    state.accountBeforeRequest = { path: '/auth/browser-accounts', handle: 'session-b' }
    await avatar.click()
    const rejection = await refused
    assert.equal(rejection.status(), 409)
    assert.equal(rejection.request().headers()['x-rainver-account'], 'session-a')
    await page.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
  } finally { await context.close() }
})

test('a tab whose reload was cancelled keeps naming its account, so it is refused, and asks only once', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  const state = browserState()
  const page = await context.newPage(), other = await context.newPage()
  for (const [name, tab] of [['page', page], ['other', other]]) { tab.setDefaultTimeout(10000); await fixtures(tab, state, name) }
  try {
    await page.goto(`${baseUrl}/spaces/${space}/command-center`)
    await other.goto(`${baseUrl}/spaces/${space}/command-center`)
    await other.getByTitle('Ada Lovelace', { exact: true }).waitFor()
    // Unsaved work: the person is asked before the tab leaves, and chooses to stay.
    await other.evaluate(() => window.addEventListener('beforeunload', event => { event.preventDefault(); event.returnValue = '' }))
    await other.locator('body').click()
    const prompts = []
    const firstDismissal = new Promise((resolve, reject) => {
      other.on('dialog', dialog => {
        prompts.push(dialog.type())
        void dialog.dismiss().then(resolve, reject)
      })
    })

    await page.getByTitle('Ada Lovelace', { exact: true }).click()
    await page.getByRole('menuitem', { name: new RegExp(people['session-b'].display_name) }).click()
    await page.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
    await Promise.race([firstDismissal, other.waitForEvent('close').then(() => {
      throw new Error('The stale tab closed before its reload was dismissed')
    })])
    assert.deepEqual(prompts, ['beforeunload'])

    // Still on Ada's page: its next request names Ada and is refused, never served as Ben, and it does not ask again.
    const before = state.requests.length
    const refused = other.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v1/auth/browser-accounts' && response.status() === 409)
    await Promise.all([other.getByTitle('Ada Lovelace', { exact: true }).click(), refused])
    await other.getByRole('menu').getByRole('alert').waitFor()
    const after = state.requests.slice(before).filter(entry => entry.tab === 'other')
    assert.ok(after.every(entry => entry.handle === 'session-a' || entry.path === '/auth/logout'), JSON.stringify(after))
    assert.deepEqual(prompts, ['beforeunload'])
  } finally { await context.close() }
})

test('the avatar menu opens from the keyboard and Escape returns focus to it', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  const state = browserState()
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  await fixtures(page, state)
  try {
    await page.goto(`${baseUrl}/spaces/${space}/command-center`)
    await page.getByRole('button', { name: 'Account menu for Ada Lovelace' }).waitFor()
    // While the menu is open the rest of the page is hidden from assistive technology, so hold the element itself.
    const trigger = page.getByTitle('Ada Lovelace', { exact: true })
    assert.equal(await trigger.getAttribute('aria-haspopup'), 'menu')
    await trigger.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('menu').waitFor()
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
    await page.keyboard.press('Escape')
    await page.getByRole('menu').waitFor({ state: 'detached' })
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
    assert.ok(await trigger.evaluate(element => element === document.activeElement))
    // The add-account dialog is not mounted with the shell: nothing reads the sign-in configuration yet.
    assert.equal(state.requests.filter(entry => entry.path === '/auth/config').length, 0)
  } finally { await context.close() }
})

test('a tab that missed a switch and then switches itself reloads as the current account instead of reporting a failure', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  const state = browserState()
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  await fixtures(page, state)
  try {
    await page.goto(`${baseUrl}/spaces/${space}/command-center`)
    await page.getByTitle('Ada Lovelace', { exact: true }).click()
    const switchTo = page.getByRole('menuitem', { name: new RegExp(people['session-b'].display_name) })
    await switchTo.waitFor()
    // Another tab this one never heard from switched the browser to Ben meanwhile.
    state.accountBeforeRequest = { path: '/auth/browser-accounts/switch', handle: 'session-b' }
    // Whether the page, before it left, told the person the account was gone.
    let reported = false
    await page.exposeFunction('reportFailureShown', () => { reported = true })
    await page.evaluate(() => {
      new MutationObserver(() => {
        if (document.body.textContent?.includes('no longer signed in here')) void window.reportFailureShown()
      }).observe(document.body, { childList: true, subtree: true, characterData: true })
    })
    const reloaded = page.waitForEvent('load')
    const refused = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v1/auth/browser-accounts/switch')
    await Promise.all([switchTo.click(), reloaded])
    const response = await refused
    assert.equal(response.status(), 409)
    assert.equal(response.request().method(), 'POST')
    assert.equal(response.request().headers()['x-rainver-account'], 'session-a')
    await page.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
    // Its own switch was refused as stale, never run: the server saw no switch from it.
    assert.deepEqual(state.switches, [])
    assert.ok(state.stale.includes('/auth/browser-accounts/switch'))
    assert.equal(reported, false)
  } finally { await context.close() }
})

for (const [locale, theme, width, failure] of [['zh-CN', 'dark', 390, 502], ['en', 'light', 1280, 401]]) {
  test(`session recovery keeps the original URL and retries without login ${locale}/${theme}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 800 }, serviceWorkers: 'block' })
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(10_000)
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      const state = browserState()
      await fixtures(page, state)
      const url = `${baseUrl}/spaces/${space}/command-center?view=test#original`
      const visited = []
      page.on('framenavigated', frame => { if (frame === page.mainFrame()) visited.push(frame.url()) })
      let failing = true
      await page.route('**/api/v1/me', route => failing
        ? route.fulfill({ status: failure, contentType: 'text/html', body: '<h1>Gateway unavailable</h1>' })
        : route.fallback())
      await page.goto(url)
      await page.locator('[data-session-recovery]').waitFor()
      assert.equal(page.url(), url)
      assert.equal(await page.locator('input[type=password]').count(), 0)
      assert.equal(state.requests.filter(entry => entry.path === '/hosts').length, 0)
      await capture(page, `recovery-${locale}-${theme}`)
      failing = false
      if (width === 390) await page.getByRole('button', { name: '立即重试' }).click()
      await page.getByTitle('Ada Lovelace', { exact: true }).waitFor()
      assert.equal(page.url(), url)
      assert.ok(!visited.some(target => new URL(target).pathname === '/login'))
      assert.equal(state.logouts, 0)
    } finally { await context.close() }
  })
}

test('one background 401 checks identity before either tab signs out', async () => {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  try {
    const state = browserState()
    const page = await context.newPage(), other = await context.newPage()
    const url = `${baseUrl}/spaces/${space}/command-center`
    for (const tab of [page, other]) {
      tab.setDefaultTimeout(10_000)
      await fixtures(tab, state)
      await tab.goto(url)
      await tab.getByTitle('Ada Lovelace', { exact: true }).waitFor()
    }
    const reconnect = () => page.evaluate(() => window.dispatchEvent(new Event('online')))
    const stream = '**/api/v1/me/agent-attention/stream'
    await page.route(stream, route => route.fulfill({ status: 401, body: 'proxy' }), { times: 1 })
    const verified = page.waitForResponse(r => r.url().endsWith('/api/v1/me') && r.status() === 200)
    await reconnect()
    await verified
    await page.waitForResponse(r => r.url().endsWith('/agent-attention/stream') && r.status() === 200, { timeout: 20_000 })
    for (const tab of [page, other]) assert.equal(tab.url(), url)
    await page.route('**/api/v1/me', route => route.fulfill({ status: 401, json: { code: 'authentication_required' } }))
    await page.route(stream, route => route.fulfill({ status: 401, json: { detail: 'Authentication required' } }))
    await reconnect()
    await Promise.all([page, other].map(tab => tab.waitForURL('**/login')))
    assert.equal(state.logouts, 0)
  } finally { await context.close() }
})
