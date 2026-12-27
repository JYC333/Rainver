import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The built app with synthetic APIs (no backend): the Information follow card in its real entry, the Web personal
// Assistant panel. Only its owner sees it under the turn that drafted it; it names the action, topic, the person's own
// Agent, frequency, budget, who sees it and what accepting does, keeps a long request whole without overflow, says a
// requested frequency it does not apply, says how many of 21 similar topics it lists and that the unlisted one is checked
// too, and shows what accepting did. English and Chinese, both themes, phone and
// desktop. INFORMATION_FOLLOW_SHOTS saves screenshots.
const me = 'user-me', personal = 'personal-space'
const LONG = `Robotics research releases from peer-reviewed venues ${'excluding preprints, press releases and vendor marketing, '.repeat(14)}and only humanoid manipulation work`
const executor = { agent_id: 'agent-1', agent_name: 'Research helper', runtime_profile_id: 'profile-1', profile_name: 'Default', model_name: 'model-x', search_path: 'agent' }
// 21 similar topics with long titles: the card lists 20 and says one more is not listed but is checked too.
const SIMILAR = Array.from({ length: 20 }, (_, i) => ({ goal_id: `g-similar-${i + 1}`, title: `Robotics research releases from peer-reviewed venues, humanoid manipulation track ${i + 1}` }))
const cards = {
  'f-create': { mode: 'create', request: LONG, goal_id: null, goal_status: null, interval_seconds: 7200, requests_per_run: 8, items_per_source: 20,
    similar_here: SIMILAR, similar_here_count: 21, similar_elsewhere: 1, executor, topic_title: null, current_interval_seconds: null, requested_interval_seconds: null },
  'f-reuse': { mode: 'reuse', request: 'Robotics research releases', goal_id: 'g1', goal_status: 'paused', interval_seconds: 7200, requests_per_run: 8, items_per_source: 20,
    similar_elsewhere: 0, executor, topic_title: 'Robotics research', current_interval_seconds: 7200, requested_interval_seconds: 10800 },
}
const preview_ = id => ({ action_id: 'information.follow.propose', tool_call_id: `call-${id}`, proposal_id: id, proposal_type: 'information_follow', status: 'proposed',
  title: 'Follow a topic', summary: 'English fallback', risk_level: 'medium', scope: null, decidable_by_user_id: me })

async function mockApi(page, state) {
  await page.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v1', ''), method = request.method()
    const json = (data, status = 200) => route.fulfill({ json: data, status })
    if (path === '/me') return json({ id: me, display_name: 'Casey', default_space_id: personal, account_handle: 'account-handle' })
    if (path === '/me/spaces') return json([{ id: personal, name: 'Personal', type: 'personal', role: 'owner' }])
    if (path === '/me/summary') return json({ spaces: [], accessible_spaces_count: 1, recent_runs: [], recent_participation: [], pending_proposals_count: 0, assigned_tasks_count: 0 })
    if (path === '/me/tasks') return json({ items: [], total: 0 })
    if (path === '/me/plugins/effective') return json({ spaces: [] })
    if (path === '/me/assistant') return json({ has_older: false, busy: false, failed: false, model_sources: [], messages: [
      { id: 'q1', role: 'user', content: 'Keep following robotics research releases for me, with these conditions.' },
      { id: 'a1', role: 'assistant', content: 'I drafted a card only you can see; accept it to start following.', action_previews: [preview_('f-create')] },
      { id: 'q2', role: 'user', content: 'Check it every 3 hours.' },
      { id: 'a2', role: 'assistant', content: 'You already have that topic; the card says what changes.', action_previews: [preview_('f-reuse')] },
    ] })
    const proposal = path.match(/^\/proposals\/(f-[a-z]+)$/)
    if (proposal && method === 'GET') return json({ id: proposal[1], status: state.accepted.has(proposal[1]) ? 'accepted' : 'pending', expired: false, information_follow: cards[proposal[1]] })
    const accept = path.match(/^\/proposals\/(f-[a-z]+)\/accept$/)
    if (accept) {
      state.accepted.add(accept[1])
      return json({ status: 'succeeded', data: { result_type: 'information_follow', proposal: { id: accept[1], status: 'accepted' },
        result: accept[1] === 'f-reuse' ? { mode: 'already_following', goal_id: 'g1', frequency_unchanged: true } : { mode: 'created', goal_id: 'g2' } } })
    }
    if (path.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: '' })
    return json([])
  })
}

/** WCAG contrast of an element's text against the nearest painted background (colors resolved through a canvas). */
function contrast(node) {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const rgb = color => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data] }
  let back = node
  while (back && rgb(getComputedStyle(back).backgroundColor)[3] === 0) back = back.parentElement
  const lum = ([r, g, b]) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
  const [a, b] = [lum(rgb(getComputedStyle(node).color)), lum(rgb(getComputedStyle(back ?? document.body).backgroundColor))]
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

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

const TEXT = {
  en: { open: 'Personal assistant', title: 'Follow a new topic', runBy: /Your Agent Research helper · Default \(model-x\)/, notApplied: /You asked for checks every 3 hours; this card does not change the frequency/,
    similarMore: /You have 21 similar topics here: 20 are listed above and 1 more is not listed\. Accepting checks all 21/,
    accept: 'Accept', created: /Following started/, already: /You already follow this topic; nothing new was scheduled/ },
  'zh-CN': { open: '个人助理', title: '关注新主题', runBy: /你的 Agent Research helper · Default（model-x）/, notApplied: /你要求每 3小时检查一次；这张卡片不会更改频率/,
    similarMore: /你在此处共有 21 个相似主题：上面列出 20 个，另有 1 个未列出。接受时会核对全部 21 个/,
    accept: '接受', created: /已开始关注/, already: /你已在关注这个主题，没有新增排程/ },
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['en', 'light', 390], ['zh-CN', 'light', 1280], ['zh-CN', 'dark', 390]]) {
  test(`the Web personal Assistant shows and decides an Information follow card (${locale}, ${theme}, ${width})`, async () => {
    const shots = process.env.INFORMATION_FOLLOW_SHOTS
    if (shots) mkdirSync(shots, { recursive: true })
    const t = TEXT[locale]
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(10000)
    const state = { accepted: new Set() }
    try {
      await page.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
      await mockApi(page, state)
      await page.goto(`${baseUrl}/`)
      await page.locator(theme === 'light' ? 'html.theme-light' : 'html:not(.theme-light)').waitFor({ state: 'attached' })
      await page.getByRole('button', { name: t.open, exact: true }).click()
      const dialog = page.getByRole('dialog', { name: t.open })
      const created = dialog.getByTestId('personal-previews-a1')
      await created.getByText(t.title).waitFor()
      await created.getByText(t.runBy).waitFor()
      // The long request is whole and wraps inside the card: nothing overflows the panel or the page.
      await created.getByText(LONG).waitFor()
      assert.equal(await created.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true)
      // All 20 listed titles and the count of the unlisted one read in the card: wrapped, not clipped, in theme colors.
      const similar = created.getByTestId('information-follow-similar-here')
      await similar.getByText(SIMILAR[19].title, { exact: false }).waitFor()
      const more = similar.getByTestId('information-follow-similar-more')
      await more.getByText(t.similarMore).waitFor()
      for (const box of [similar, more]) {
        assert.equal(await box.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1), true)
      }
      assert.ok(await more.evaluate(contrast) >= 4.5)
      if (shots) await created.screenshot({ path: `${shots}/${locale}-${theme}-${width}-create.png`, animations: 'disabled' })
      const reuse = dialog.getByTestId('personal-previews-a2')
      await reuse.getByText(t.notApplied).waitFor()
      if (shots) await reuse.screenshot({ path: `${shots}/${locale}-${theme}-${width}-reuse.png`, animations: 'disabled' })
      await reuse.getByRole('button', { name: t.accept, exact: true }).click()
      await reuse.getByText(t.already).waitFor()
      await created.getByRole('button', { name: t.accept, exact: true }).click()
      await created.getByText(t.created).waitFor()
      if (shots) await dialog.screenshot({ path: `${shots}/${locale}-${theme}-${width}-decided.png`, animations: 'disabled' })
      assert.deepEqual([...state.accepted].sort(), ['f-create', 'f-reuse'])
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true)
    } finally {
      await page.close()
    }
  })
}
