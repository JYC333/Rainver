import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseUrl, browser, browserState, capture, fixtures, people, space, until } from '../test/browserAccountsFixture.mjs'

test('signs out, then signs in again on the same page without being refused as the account it left', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  const state = browserState(), errors = []
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
  await fixtures(page, state)
  try {
    await page.goto(`${baseUrl}/spaces/${space}/command-center`)
    await page.getByTitle('Ada Lovelace', { exact: true }).click()
    let loads = 0
    page.on('load', () => { loads += 1 })
    const configured = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/auth/config')
    await page.getByRole('menuitem', { name: 'Sign out of all accounts' }).click()
    assert.equal((await configured).status(), 200)
    await page.getByPlaceholder('Email').fill('ben@example.invalid')
    await page.getByPlaceholder('Password').fill('the right password')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
    // Signed in from the page it signed out on: nothing refused, no reload, and it names the new account.
    assert.deepEqual(state.stale, [])
    assert.equal(loads, 0)
    assert.equal(state.signIns.at(-1).handle, '-')
    assert.ok(state.requests.filter(entry => entry.path === '/me').at(-1).handle === 'session-b')
    await capture(page, 'signed-in-again')
    assert.deepEqual(errors, [])
  } finally { await context.close() }
})

test('stays signed out when a password change answers after the sign-out, then signs in on the same page', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  const state = browserState(), errors = []
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
  await fixtures(page, state)
  try {
    await page.goto(`${baseUrl}/settings/security`)
    await page.getByLabel('Current password').fill('the right password')
    await page.getByLabel(/^New password/).fill('a new password of enough length')
    let loads = 0
    page.on('load', () => { loads += 1 })
    await page.getByRole('button', { name: 'Save password' }).click()
    await until(() => state.answerChange)
    await page.getByTitle('Ada Lovelace', { exact: true }).click()
    await page.getByRole('menuitem', { name: 'Sign out of all accounts' }).click()
    await page.getByPlaceholder('Email').waitFor()
    const signOuts = () => state.requests.filter(entry => entry.path === '/auth/logout').length
    assert.equal(signOuts(), 1)
    // The change's answer lands now and selects the rotated session the sign-out already revoked.
    state.answerChange()
    await until(() => state.active === 'session-a2')
    await page.getByPlaceholder('Email').fill('ben@example.invalid')
    await page.getByPlaceholder('Password').fill('the right password')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
    // Still signed out until then, never refused as a tab of the rotated session, and no reload.
    assert.deepEqual(state.stale, [])
    assert.equal(loads, 0)
    assert.equal(state.signIns.at(-1).handle, '-')
    // The browser was not signed out again for that answer.
    assert.equal(signOuts(), 1)
    assert.deepEqual(errors, [])
  } finally { await context.close() }
})

test('an account another tab signed in after the sign-out stays signed in when the password change answers late', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  const state = browserState(), errors = []
  const page = await context.newPage()
  const other = await context.newPage()
  for (const tab of [page, other]) {
    tab.setDefaultTimeout(10000)
    tab.on('pageerror', error => errors.push(error.message))
  }
  await fixtures(page, state, 'page')
  await fixtures(other, state, 'other')
  try {
    await page.goto(`${baseUrl}/settings/security`)
    await other.goto(`${baseUrl}/spaces/${space}/command-center`)
    await other.getByTitle('Ada Lovelace', { exact: true }).waitFor()
    await page.getByLabel('Current password').fill('the right password')
    await page.getByLabel(/^New password/).fill('a new password of enough length')
    await page.getByRole('button', { name: 'Save password' }).click()
    await until(() => state.answerChange)
    await page.getByTitle('Ada Lovelace', { exact: true }).click()
    await page.getByRole('menuitem', { name: 'Sign out of all accounts' }).click()
    await page.getByPlaceholder('Email').waitFor()
    // The other tab signs in as Ben; the page that changed the password follows it.
    await other.getByPlaceholder('Email').fill('ben@example.invalid')
    await other.getByPlaceholder('Password').fill('the right password')
    await other.getByRole('button', { name: 'Sign in', exact: true }).click()
    await other.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
    await page.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
    // The change's answer lands now and selects the rotated session the sign-out revoked, over Ben's.
    const answeredAt = state.requests.length
    const staleBefore = state.staleTabs.length
    state.answerChange()
    // It stays selected only until the next request of either tab, which may follow at once.
    await until(() => state.lateRevoked === 'session-a2')
    // Ben's tab keeps working as Ben and is never refused; a reload of either tab is Ben.
    const avatar = other.getByTitle(people['session-b'].display_name, { exact: true })
    await avatar.click()
    await other.getByRole('menuitem', { name: 'Sign out of all accounts' }).waitFor()
    await other.keyboard.press('Escape')
    await other.reload()
    await other.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
    await page.reload()
    await page.getByTitle(people['session-b'].display_name, { exact: true }).waitFor()
    assert.ok(state.requests.slice(answeredAt).some(entry => entry.tab === 'other' && entry.handle === 'session-b'))
    assert.deepEqual(state.staleTabs.slice(staleBefore).filter(tab => tab === 'other'), [], `refused after the answer: ${state.stale.slice(staleBefore)}`)
    // Ben was never signed out for that answer.
    assert.equal(state.requests.filter(entry => entry.path === '/auth/logout').length, 1)
    assert.equal(state.active, 'session-b')
    assert.deepEqual(errors, [])
  } finally { await context.close() }
})
