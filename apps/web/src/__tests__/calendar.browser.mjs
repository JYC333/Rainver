import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { calendarRangeSchema } from '@rainver/protocol'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const house = { id: 'house', name: 'Family', type: 'household', role: 'member' }
const personal = { id: 'personal', name: 'Personal', type: 'personal', role: 'owner' }
const otherPersonal = { id: 'other-personal', name: 'Other personal', type: 'personal', role: 'member' }
const team = { id: 'team', name: 'Team', type: 'team', role: 'owner' }
const now = '2026-11-25T09:00:00Z'
const timed = (start, end) => ({ kind: 'timed', starts_at: start, ends_at: end, time_zone: 'Europe/London' })
const allDay = { kind: 'all_day', start_date: '2026-11-25', end_date: '2026-11-26' }
const event = (id, title, creator, schedule) => ({
  id, title, description: null, space_id: house.id, created_by_user_id: creator,
  created_at: now, updated_at: now, schedule,
})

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

async function mockCalendar(page, role, faults = {}) {
  const events = new Map([
    event('breakfast', 'Breakfast together', 'alex', timed(now, '2026-11-25T10:00:00Z')),
    event('call', 'Call the school', 'alex', timed('2026-11-25T09:15:00Z', '2026-11-25T10:15:00Z')),
    event('holiday', 'School holiday', 'dana', allDay),
    event('unknown', 'Picnic', null, allDay),
  ].map(item => [item.id, item]))
  const writes = []
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/v1', '')
    const method = request.method()
    if (path === '/me') return route.fulfill({ json: { id: 'alex', name: 'Alex', default_space_id: house.id } })
    if (path === '/me/spaces') return route.fulfill({ json: [{ ...house, role: faults.role ?? role }, personal, otherPersonal, team] })
    if (path === '/me/summary') return route.fulfill({ json: {
      pending_proposals_count: 0, assigned_tasks_count: 0, recent_runs: [],
      recent_participation: [], accessible_spaces_count: 3, spaces: [],
    } })
    if (path === '/me/timeline' || path === '/me/pending') return route.fulfill({ json: [] })
    if (path === '/me/tasks') return route.fulfill({ json: { items: [], total: 0, limit: 20, offset: 0 } })
    if (path === '/me/plugins/effective') return route.fulfill({ json: { spaces: [] } })
    const fail = status => route.fulfill({ status, json: { detail: 'Fixture request failed' } })
    if (path === '/spaces/house/members') {
      if (faults.members) return fail(faults.members)
      return route.fulfill({ json: [{ user_id: 'alex', display_name: 'Alex' }, { user_id: 'dana', display_name: 'Dana' }] })
    }
    if (!path.startsWith('/calendar/events')) return route.fulfill({ status: 404, json: { detail: 'Unused fixture endpoint' } })
    const spaceId = (await request.allHeaders())['x-rainver-space-id']
    assert.ok([house.id, personal.id].includes(spaceId))
    if (method === 'GET') {
      if (faults.list) return fail(faults.list)
      if (path !== '/calendar/events') {
        const item = events.get(path.split('/').at(-1))
        return item ? route.fulfill({ json: item }) : fail(404)
      }
      assert.equal(url.searchParams.get('time_zone'), faults.timeZone ?? 'Europe/London')
      const start = url.searchParams.get('start_date')
      const end = url.searchParams.get('end_date')
      const offset = Number(url.searchParams.get('offset'))
      const matches = [...events.values()].filter(item => {
        const date = item.schedule.start_date ?? item.schedule.starts_at.slice(0, 10)
        return item.space_id === spaceId && start <= date && date < end
      })
      return route.fulfill({ json: { items: matches.slice(offset, offset + 2), next_offset: offset + 2 < matches.length ? offset + 2 : null } })
    }
    if (faults.write) return fail(faults.write)
    assert.equal(role, 'member')
    assert.ok((await request.allHeaders())['idempotency-key'])
    const id = method === 'POST' ? 'new-event' : path.split('/').at(-1)
    const fields = request.postDataJSON()
    writes.push({ method, id, fields })
    if (method === 'POST') events.set(id, { ...event(id, fields.title, 'alex', fields.schedule), ...fields, space_id: spaceId })
    if (method === 'PATCH') events.set(id, { ...events.get(id), ...fields })
    if (method === 'DELETE') events.delete(id)
    return route.fulfill({ status: method === 'POST' ? 201 : 200, json: { status: 'succeeded', data: { event_id: id, space_id: spaceId } } })
  })
  return { writes, events }
}

test('Day navigation preserves civil dates across a skipped day', async () => {
  const zone = 'Pacific/Apia'
  const days = ['2011-12-29', '2011-12-30', '2011-12-31', '2012-01-01']
  const page = await browser.newPage({ timezoneId: zone, serviceWorkers: 'block' })
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    await mockCalendar(page, 'member')
    await page.route('**/api/v1/calendar/events?**', route => {
      const params = new URL(route.request().url()).searchParams
      const range = calendarRangeSchema.safeParse({ ...Object.fromEntries(params),
        limit: Number(params.get('limit')), offset: Number(params.get('offset')) })
      if (!range.success) return route.fulfill({ status: 422, json: { detail: 'Invalid range' } })
      const schedule = { kind: 'all_day', start_date: days[1], end_date: days[2] }
      const items = range.data.start_date < schedule.end_date && range.data.end_date > schedule.start_date
        ? [event('skipped', 'Skipped day anniversary', 'alex', schedule)] : []
      return route.fulfill({ json: { items, next_cursor: null, next_offset: null } })
    })
    async function navigate(action) {
      const [response] = await Promise.all([page.waitForResponse(res => res.url().includes('/calendar/events?')), action()])
      const params = new URL(response.url()).searchParams
      return [params.get('start_date'), params.get('end_date'), response.status()]
    }
    const next = () => page.getByRole('button', { name: 'Next period' }).click()
    const previous = () => page.getByRole('button', { name: 'Previous period' }).click()
    const initial = await navigate(() => page.goto(`${baseUrl}/spaces/house/calendar?date=${days[0]}&view=timeGridDay`))
    const skipped = await navigate(next)
    const following = await navigate(next)
    assert.deepEqual([initial, skipped, following], days.slice(0, 3).map((day, i) => [day, days[i + 1], 200]))
    assert.deepEqual(await navigate(previous), [days[1], days[2], 200])
    await page.getByText('Skipped day anniversary', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('date'), days[1])
    assert.deepEqual(await navigate(() => page.reload()), skipped)
    await page.getByText('Skipped day anniversary', { exact: true }).waitFor()
  } finally {
    await page.close()
  }
})

test('Week navigation, date picker and all-day clicks preserve a skipped civil date', async t => {
  const day = '2011-12-30'
  const timeZone = 'Pacific/Apia'
  const page = await browser.newPage({ timezoneId: timeZone, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    const { writes } = await mockCalendar(page, 'member', { timeZone })
    const button = name => page.getByRole('button', { name, exact: true })
    async function openWeek(date) {
      await page.goto(`${baseUrl}/spaces/house/calendar?view=timeGridWeek&date=${date}`)
      await button('New event').waitFor()
    }
    async function checkView(view, date) {
      await page.locator(`[data-calendar-view="${view}"][aria-busy="false"] .fc-col-header-cell[data-date="${date}"]`).waitFor()
      assert.equal(new URL(page.url()).searchParams.get('view'), view)
      assert.equal(new URL(page.url()).searchParams.get('date'), date)
    }
    await t.test('direct link, day and week switch, refresh and period buttons', async () => {
      await openWeek(day)
      await checkView('timeGridWeek', day)
      await button('Day').click()
      await checkView('timeGridDay', day)
      await button('Week').click()
      await checkView('timeGridWeek', day)
      await page.reload()
      await checkView('timeGridWeek', day)
      await button('Next period').click()
      await checkView('timeGridWeek', '2012-01-02')
      await button('Previous period').click()
      await checkView('timeGridWeek', '2011-12-26')
    })
    await t.test('week header opens the selected civil day', async () => {
      await openWeek('2011-12-29')
      await page.locator(`.fc-col-header-cell[data-date="${day}"] [data-navlink]`).click()
      await checkView('timeGridDay', day)
    })
    await t.test('picker keyboard selects the missing local date within the same week', async () => {
      await openWeek('2011-12-29')
      await button('Go to date').click()
      const picker = page.getByRole('dialog', { name: 'Go to date' })
      await picker.locator('[data-date="2011-12-29"]').press('ArrowRight')
      assert.equal(await page.locator(':focus').getAttribute('data-date'), day)
      await page.keyboard.press('Enter')
      await checkView('timeGridWeek', day)
      await button('Go to date').click()
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-date'), day)
      await picker.locator('[aria-pressed="true"]').press('Escape')
    })
    await t.test('clicking the all-day cell saves its exclusive civil interval', async () => {
      await openWeek('2011-12-29')
      await page.locator(`.fc-daygrid-day[data-date="${day}"]`).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('Title').fill('Anniversary')
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await page.getByText('Anniversary', { exact: true }).waitFor()
      assert.deepEqual(writes.at(-1).fields.schedule, { kind: 'all_day', start_date: day, end_date: '2011-12-31' })
    })
  } finally {
    await page.close()
  }
})

for (const [width, theme, role] of [[1280, 'dark', 'member'], [390, 'light', 'member'], [390, 'light', 'guest']]) {
  test(`Calendar navigation, date and Household views at ${width}px (${role})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, timezoneId: 'Europe/London', serviceWorkers: 'block',
      isMobile: width < 640, hasTouch: width < 640 })
    page.setDefaultTimeout(8000)
    const shots = process.env.CALENDAR_SHOTS
    if (shots) mkdirSync(shots, { recursive: true })
    const capture = async name => {
      if (shots && role !== 'guest') await page.screenshot({ path: `${shots}/${width}-${name}.png`, animations: 'disabled' })
    }
    try {
      await page.clock.setFixedTime(new Date(now))
      await page.addInitScript(theme => {
        localStorage.setItem('rainver:locale', 'en')
        localStorage.setItem('rainver:theme', theme)
      }, theme)
      const { writes } = await mockCalendar(page, role)
      await page.goto(`${baseUrl}/home`)
      if (width < 640) await page.getByRole('button', { name: 'More', exact: true }).click()
      const entry = page.getByRole('link', { name: 'Calendar', exact: true })
      await entry.waitFor()
      await capture('navigation')
      // The calendar over every Space that has one; the Family's own is a switch away.
      assert.equal(await entry.getAttribute('href'), '/calendar')
      await entry.click()
      await page.getByText('School holiday · Family', { exact: true }).waitFor()
      assert.equal(await page.getByRole('button', { name: 'By creator' }).count(), 0)
      await capture('all-spaces')
      await page.getByRole('button', { name: 'Switch space' }).click()
      await page.getByRole('menuitem', { name: /Family/ }).click()
      await page.waitForURL(url => url.pathname === '/spaces/house/calendar')
      await page.getByRole('main').getByRole('heading', { name: 'Calendar', exact: true }).waitFor()
      await page.getByText('School holiday', { exact: true }).waitFor()
      await page.getByText('Call the school', { exact: true }).waitFor()
      assert.equal(await page.getByRole('button', { name: width < 640 ? 'Day' : 'Week', exact: true }).getAttribute('aria-pressed'), 'true')
      await capture('timegrid')
      if (width < 640) assert.ok((await page.getByRole('button', { name: 'Go to date' }).boundingBox()).height >= 44)
      const overlaps = await Promise.all(['Breakfast together', 'Call the school'].map(title =>
        page.getByText(title, { exact: true }).locator('xpath=ancestor::a').boundingBox()))
      assert.ok(overlaps[0].x + overlaps[0].width <= overlaps[1].x + 1)
      await page.getByRole('button', { name: 'By creator', exact: true }).click()
      const lane = name => page.getByRole('heading', { name, exact: true }).locator('..')
      await lane('Alex').getByRole('button', { name: /Call the school/ }).waitFor()
      await lane('Dana').getByRole('button', { name: /School holiday/ }).waitFor()
      await lane('Unknown creator').getByRole('button', { name: /Picnic/ }).waitFor()
      await capture('creators')
      assert.ok(await page.evaluate(() => document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth))
      await page.getByRole('button', { name: 'Next period' }).click()
      await lane('Alex').getByText('No events', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Previous period' }).click()
      await lane('Alex').getByRole('button', { name: /Call the school/ }).waitFor()
      await lane('Dana').getByRole('button', { name: /School holiday/ }).click()
      const dialog = page.getByRole('dialog')
      assert.equal(await dialog.getByRole('checkbox', { name: 'All day' }).isChecked(), true)
      await capture('editor')

      if (role === 'guest') {
        assert.equal(await page.getByRole('button', { name: 'New event' }).count(), 0)
        assert.equal(await dialog.getByRole('button', { name: 'Save' }).count(), 0)
        assert.equal(await dialog.getByLabel('Title').isEnabled(), false)
        assert.equal(writes.length, 0)
      } else {
        await dialog.getByRole('button', { name: 'Close', exact: true }).last().click()
        await page.getByRole('button', { name: 'New event', exact: true }).click()
        await dialog.getByLabel('Title').fill('Dinner')
        await dialog.getByRole('checkbox', { name: 'All day' }).check()
        await dialog.getByRole('button', { name: 'Save', exact: true }).click()
        await lane('Alex').getByRole('button', { name: /Dinner/ }).click()
        await dialog.getByLabel('Title').fill('Family dinner')
        await dialog.getByRole('button', { name: 'Save', exact: true }).click()
        await lane('Alex').getByRole('button', { name: /Family dinner/ }).waitFor()
        await page.reload()
        assert.equal(await page.getByRole('button', { name: 'By creator' }).getAttribute('aria-pressed'), 'true')
        await lane('Alex').getByRole('button', { name: /Family dinner/ }).click()
        await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
        await dialog.getByRole('button', { name: 'Delete event', exact: true }).click()
        await page.getByText('Family dinner', { exact: true }).waitFor({ state: 'hidden' })
        await page.reload()
        await page.getByText('School holiday', { exact: true }).waitFor()
        assert.equal(await page.getByText('Family dinner', { exact: true }).count(), 0)
        assert.deepEqual(writes.map(({ method }) => method), ['POST', 'PATCH', 'DELETE'])
        assert.deepEqual(writes[0].fields.schedule, allDay)
        assert.deepEqual(writes[1].fields, { title: 'Family dinner' })
        await lane('Alex').getByRole('button', { name: /Breakfast together/ }).click()
        await dialog.getByLabel('End', { exact: true }).fill('2026-11-25T10:30')
        await dialog.getByRole('button', { name: 'Save', exact: true }).click()
        await lane('Alex').getByRole('button', { name: /Breakfast together.*10:30/ }).waitFor()
        assert.deepEqual(writes[3].fields.schedule, timed(now, '2026-11-25T10:30:00.000Z'))
        await page.goto(`${baseUrl}/spaces/personal/calendar`)
        await page.getByRole('button', { name: 'New event' }).waitFor()
        assert.equal(await page.getByRole('button', { name: 'By creator' }).count(), 0)
        await page.goto(`${baseUrl}/spaces/team/calendar`)
        await page.getByText('Calendar is unavailable in this Space.').waitFor()
        assert.equal(await page.getByRole('link', { name: 'Calendar', exact: true }).count(), 0)
      }
    } finally {
      await page.close()
    }
  })
}

for (const [endpoint, status, alert] of [
  ['list', 404, 'Calendar is unavailable in this Space.'],
  ['members', 403, 'Calendar is unavailable in this Space.'],
  ['list', 500, 'Could not load events.'],
  ['members', 500, 'Could not load the Household member list.'],
  ['write', 403, 'The event is unavailable or your access changed.'],
  ['write', 404, 'Calendar is unavailable in this Space.'],
]) {
  test(`Calendar clears data after ${endpoint} ${status} and restores it on reload`, async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 },
      timezoneId: 'Europe/London', serviceWorkers: 'block' })
    page.setDefaultTimeout(8000)
    const faults = {}
    try {
      await page.addInitScript(() => {
        localStorage.setItem('rainver:locale', 'en')
        localStorage.setItem('rainver:theme', 'dark')
      })
      await mockCalendar(page, 'member', faults)
      await page.goto(`${baseUrl}/spaces/house/calendar?view=householdDay&date=2026-11-25`)
      const holiday = page.getByRole('button', { name: /School holiday/ })
      const lane = page.getByRole('heading', { name: 'Dana', exact: true })
      await holiday.waitFor()
      faults[endpoint] = status
      if (endpoint === 'write') {
        if (status === 404) faults.list = 404
        else faults.role = 'guest'
        await holiday.click()
        await page.getByRole('dialog').getByLabel('Title').fill('Rejected change')
        await page.getByRole('button', { name: 'Save', exact: true }).click()
      } else {
        await page.getByRole('button', { name: 'Next period' }).click()
      }
      await page.getByRole('alert').filter({ hasText: alert }).waitFor()
      assert.equal(await lane.count(), 0)
      assert.equal(await holiday.count(), 0)
      assert.equal(await page.getByRole('dialog').count(), 0)
      assert.equal(await page.getByText(/Loading (events|Household members)/).count(), 0)
      assert.equal(await page.locator('[data-calendar-view]').getAttribute('aria-busy'), 'false')
      assert.equal(await page.getByRole('button', { name: 'New event' }).count(), 0)
      const shots = process.env.CALENDAR_SHOTS
      if (shots) await page.screenshot({ path: `${shots}/${endpoint}-${status}.png`, animations: 'disabled' })
      delete faults[endpoint]
      delete faults.list
      await page.getByRole('button', { name: 'Reload', exact: true }).click()
      await lane.waitFor()
      if (endpoint !== 'write') await page.getByRole('button', { name: 'Previous period' }).click()
      await holiday.waitFor()
      assert.equal(await page.getByRole('alert').filter({ hasText: alert }).count(), 0)
      if (faults.role === 'guest') {
        await page.getByText('Read only', { exact: false }).waitFor()
        assert.equal(await page.getByRole('button', { name: 'New event' }).count(), 0)
      }
    } finally {
      await page.close()
    }
  })
}

test('London rollback keeps both occurrences, elapsed duration and original editor endpoints in Week and Day', async () => {
  const page = await browser.newPage({ timezoneId: 'Europe/London', serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    const { events, writes } = await mockCalendar(page, 'member')
    const schedule = timed('2026-10-25T00:45:00Z', '2026-10-25T01:15:00Z')
    events.set('fold', event('fold', 'Fold crossing', 'alex', schedule))
    events.set('ordinary', event('ordinary', 'Quarter hour', 'alex', timed('2026-10-25T04:00:00Z', '2026-10-25T04:15:00Z')))
    await page.goto(`${baseUrl}/spaces/house/calendar?view=timeGridWeek&date=2026-10-25`)
    for (const view of ['Week', 'Day']) {
      await page.getByRole('button', { name: view, exact: true }).click()
      const first = page.locator('.fc-timegrid-event').filter({ hasText: 'Start 01:45 GMT+1 · Fold crossing' })
      const second = page.locator('.fc-timegrid-event').filter({ hasText: 'End 01:15 GMT · Fold crossing' })
      await first.scrollIntoViewIfNeeded()
      const slot = await page.locator('.fc-timegrid-slot-lane').first().boundingBox()
      const a = await first.boundingBox()
      const b = await second.boundingBox()
      const quarter = await page.locator('.fc-timegrid-event').filter({ hasText: 'Quarter hour' }).boundingBox()
      const geometry = JSON.stringify({ a, b, slot, quarter })
      // Each occurrence covers 15 minutes of the shared half-hour grid.
      assert.ok(Math.abs(a.height - quarter.height) <= 1, geometry)
      assert.ok(Math.abs(b.height - quarter.height) <= 1, geometry)
      assert.ok(Math.abs(a.y - b.y - slot.height * 1.5) <= 2, geometry)
      if (process.env.CALENDAR_SHOTS) {
        mkdirSync(process.env.CALENDAR_SHOTS, { recursive: true })
        await page.screenshot({ path: `${process.env.CALENDAR_SHOTS}/fold-${view}.png` })
      }
      await (view === 'Week' ? first : second).click()
      const dialog = page.getByRole('dialog')
      assert.equal(await dialog.getByLabel('Start', { exact: true }).inputValue(), '2026-10-25T01:45')
      assert.equal(await dialog.getByLabel('End', { exact: true }).inputValue(), '2026-10-25T01:15')
      if (view === 'Day') {
        await dialog.getByLabel('Title').fill('Edited fold crossing')
        await dialog.getByRole('button', { name: 'Save', exact: true }).click()
        await dialog.waitFor({ state: 'hidden' })
        assert.deepEqual(writes, [{ method: 'PATCH', id: 'fold', fields: { title: 'Edited fold crossing' } }])
      } else {
        await dialog.getByRole('button', { name: 'Close', exact: true }).last().click()
      }
    }
  } finally {
    await page.close()
  }
})

test('Calendar recovers a failed write, converts midnight, and verifies a deleted event', async () => {
  const page = await browser.newPage({ timezoneId: 'Europe/London', serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  const faults = {}
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    const { writes, events } = await mockCalendar(page, 'member', faults)
    events.set('overnight', event('overnight', 'Overnight', 'alex', timed(now, '2026-11-26T00:00:00Z')))
    await page.goto(`${baseUrl}/spaces/house/calendar?view=householdDay&date=2026-11-25`)
    const dialog = page.getByRole('dialog')
    const save = dialog.getByRole('button', { name: 'Save', exact: true })
    const overnight = page.getByRole('button', { name: /Overnight/ })
    await overnight.click()
    await dialog.getByRole('checkbox', { name: 'All day' }).check()
    faults.write = 500
    await save.click()
    await dialog.getByRole('alert').filter({ hasText: 'Could not save the change.' }).waitFor()
    delete faults.write
    await save.click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: /Overnight.*All day/ }).click()
    assert.deepEqual(writes[0].fields.schedule, allDay)
    await dialog.getByLabel('Title').fill('Edited elsewhere')
    events.delete('overnight')
    faults.write = 404
    await save.click()
    await page.getByText('This event was deleted. The calendar has been refreshed.').waitFor()
    assert.equal(await overnight.count(), 0)
    await page.getByRole('button', { name: /School holiday/ }).waitFor()
    await page.getByRole('button', { name: 'New event' }).waitFor()
  } finally {
    await page.close()
  }
})

for (const width of [1280, 390]) {
  test(`Another person's Personal Space has no Calendar entry at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
      await mockCalendar(page, 'member')
      await page.goto(`${baseUrl}/spaces/other-personal/calendar`)
      await page.getByRole('alert').filter({ hasText: 'Calendar is unavailable in this Space.' }).waitFor()
      if (width < 640) {
        await page.getByRole('button', { name: 'More', exact: true }).click()
        await page.getByRole('dialog').waitFor()
      }
      assert.equal(await page.getByRole('link', { name: 'Calendar', exact: true }).count(), 0)
    } finally {
      await page.close()
    }
  })
}

for (const [width, theme] of [[1280, 'dark'], [390, 'light']]) {
  test(`Chinese calendar navigation and recovery at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 },
      timezoneId: 'Europe/London', serviceWorkers: 'block', isMobile: width < 640, hasTouch: width < 640 })
    page.setDefaultTimeout(8000)
    const faults = {}
    const capture = async name => {
      const shots = process.env.CALENDAR_SHOTS
      if (shots) await page.screenshot({ path: `${shots}/${width}-zh-${name}.png`, animations: 'disabled' })
    }
    try {
      await page.clock.setFixedTime(new Date(now))
      await page.addInitScript(theme => {
        localStorage.setItem('rainver:locale', 'zh-CN')
        localStorage.setItem('rainver:theme', theme)
      }, theme)
      await mockCalendar(page, 'member', faults)
      await page.goto(`${baseUrl}/home`)
      if (width < 640) await page.getByRole('button', { name: '更多', exact: true }).click()
      const entry = page.getByRole('link', { name: '日历', exact: true })
      await entry.waitFor()
      await capture('navigation')
      await entry.click()
      await page.getByText('School holiday · Family', { exact: true }).waitFor()
      await capture('all-spaces')
      await page.getByRole('button', { name: '切换空间' }).click()
      await page.getByRole('menuitem', { name: /Family/ }).click()
      await page.getByRole('button', { name: '按创建人分列' }).click()
      await page.getByRole('heading', { name: 'Dana', exact: true }).waitFor()
      faults.members = 500
      await page.getByRole('button', { name: '下一时段' }).click()
      await page.getByText('无法加载家庭成员列表。').waitFor()
      await capture('error')
      delete faults.members
      await page.getByRole('button', { name: '重新加载' }).click()
      await page.getByRole('heading', { name: 'Dana', exact: true }).waitFor()
    } finally {
      await page.close()
    }
  })
}

for (const view of ['timeGridDay', 'timeGridWeek']) {
  test(`Personal Calendar drag creates a draft with the selected time range (${view})`, async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: 'Europe/London', serviceWorkers: 'block' })
    page.setDefaultTimeout(8000)
    try {
      await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
      const faults = {}
      const { writes } = await mockCalendar(page, 'member', faults)
      await page.clock.setFixedTime(new Date(now))
      await page.goto(`${baseUrl}/spaces/personal/calendar?view=timeGridDay&date=2026-11-25`)
      if (view === 'timeGridWeek') await page.getByRole('button', { name: 'Week', exact: true }).click()
      await page.getByRole('button', { name: 'New event' }).waitFor()
      const column = page.locator('.fc-timegrid-col[data-date="2026-11-25"]')
      const startSlot = page.locator('.fc-timegrid-slot-lane[data-time="09:00:00"]')
      const endSlot = page.locator('.fc-timegrid-slot-lane[data-time="10:00:00"]')
      await endSlot.scrollIntoViewIfNeeded()
      const [lane, start, end] = await Promise.all([column.boundingBox(), startSlot.boundingBox(), endSlot.boundingBox()])
      assert.ok(lane && start && end)
      const x = lane.x + lane.width / 2
      const selectRange = async () => {
        await page.mouse.move(x, start.y + start.height / 2)
        await page.mouse.down()
        await page.mouse.move(x, end.y + end.height / 2, { steps: 10 })
        await page.mouse.up()
      }
      const dialog = page.getByRole('dialog')
      const draft = column.locator('.fc-event-mirror')
      await selectRange()
      await dialog.waitFor()
      await draft.waitFor()
      if (process.env.CALENDAR_SHOTS) {
        mkdirSync(process.env.CALENDAR_SHOTS, { recursive: true })
        await page.screenshot({ path: `${process.env.CALENDAR_SHOTS}/personal-draft-${view}.png` })
      }
      await dialog.getByRole('button', { name: 'Close', exact: true }).last().click()
      await draft.waitFor({ state: 'hidden' })
      assert.equal(writes.length, 0)
      await selectRange()
      await draft.waitFor()
      assert.equal(await dialog.getByLabel('Start', { exact: true }).inputValue(), '2026-11-25T09:00')
      assert.equal(await dialog.getByLabel('End', { exact: true }).inputValue(), '2026-11-25T10:30')
      assert.equal(writes.length, 0)
      await dialog.getByLabel('Title').fill('Selected time')
      faults.write = 500
      const save = dialog.getByRole('button', { name: 'Save', exact: true })
      await save.click()
      await dialog.getByRole('alert').waitFor()
      await draft.waitFor()
      delete faults.write
      await save.click()
      await page.getByText('Selected time', { exact: true }).waitFor()
      await draft.waitFor({ state: 'hidden' })
      assert.deepEqual(writes.map(write => write.fields.schedule), [
        timed('2026-11-25T09:00:00.000Z', '2026-11-25T10:30:00.000Z'),
      ])
    } finally {
      await page.close()
    }
  })
}
