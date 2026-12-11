import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { BrowserPageExchangeSchema } from '@rainver/protocol'

// The 741a96907 relay advertised supports_focused_field but its strict exchange had no focused_field and
// numbered occurrences only up to 60.
const IntermediateExchangeSchema = BrowserPageExchangeSchema.omit({ focused_field: true }).refine(payload =>
  !payload.result?.outcome.controls?.some(control => control.occurrence > 60))

test('the installed extension bounds inspections, discovers controls and creates linked local notes only with a fresh authorized target', { timeout: 300_000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'rainver-tab-test-'))
  let server, context
  t.after(async () => {
    await context?.close()
    server?.closeAllConnections()
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    await rm(temp, { recursive: true, force: true })
  })
  const extension = join(temp, 'extension')
  await cp(new URL('../../../browser-extension/', import.meta.url), extension, { recursive: true })
  const manifestPath = join(extension, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  // Chromium's native permission prompt and toolbar gesture are outside Playwright.
  // Grant only the two loopback fixture origins in this temporary extension copy.
  manifest.host_permissions = ['http://127.0.0.1/*', 'http://localhost/*']
  await writeFile(manifestPath, JSON.stringify(manifest))

  const copy = 'A'.repeat(11999) + '😀' + 'B'.repeat(12000) + 'End of article.'
  let pending, posted, selected = false, supportsContinuation = true, intermediate = false
  const rejected = []
  const notesFixture = await readFile(new URL('./fixtures/browser-notes.html', import.meta.url))
  const richTextFixture = await readFile(new URL('./fixtures/browser-richtext.html', import.meta.url))
  server = createServer(async (request, response) => {
    if (!['/api/v1/browser-page/exchange', '/api/v1/browser-page/exchange?wait=1'].includes(request.url)) {
      if (request.method === 'POST') {
        const body = []
        for await (const chunk of request) body.push(chunk)
        posted = { url: request.url, body: Buffer.concat(body).toString() }
      }
      const text = request.url === '/longer' ? 'Long section. '.repeat(6000) : copy
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      if (request.url.startsWith('/notes')) return response.end(notesFixture)
      if (request.url.startsWith('/editor')) return response.end(richTextFixture)
      response.end('<title>Shared article</title><p hidden>Hidden text</p><article>' + text + '</article><a href="/longer">Next article</a>')
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks))
    // Like the relay, refuse exchanges outside this server's real wire contract.
    if (!(intermediate ? IntermediateExchangeSchema : BrowserPageExchangeSchema).safeParse(payload).success) {
      rejected.push(payload)
      // A refused exchange ends the extension's share; fail the waiting command instead of timing out.
      pending?.resolve({ status: 'relay_rejected', rejected })
      pending = undefined
      response.writeHead(422, { 'Content-Type': 'application/json' })
      return response.end('{}')
    }
    let data = { command: null }
    if (!payload.select && !payload.disconnect && !payload.result) {
      assert.equal(request.url.endsWith('?wait=1'), supportsContinuation)
      // Only after a server advertises the poll field does each poll declare focused fields.
      assert.equal(payload.focused_field, (supportsContinuation && !intermediate) || undefined)
    }
    if (payload.select) {
      selected = true
      data.supports_interaction = supportsContinuation
      data.supports_interaction_feedback = supportsContinuation
      data.supports_focused_field = supportsContinuation
      data.supports_focused_field_poll = supportsContinuation && !intermediate
      data.supports_wide_occurrence = supportsContinuation && !intermediate
      data.supports_continuation = supportsContinuation
      if (supportsContinuation) data.supports_wait = true
    }
    else if (payload.disconnect) {
      selected = false
      // Like the relay, settle an in-flight command when its attachment ends.
      if (pending?.delivered === payload.tab_id) {
        pending.resolve({ status: 'disconnected' })
        pending = undefined
      }
    }
    else if (pending && payload.result?.id === pending.command.id) {
      pending.resolve(payload.result.outcome)
      pending = undefined
    } else if (pending && !pending.delivered && !payload.result) {
      data = { command: pending.command }
      pending.delivered = payload.tab_id
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(data))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const origin = 'http://127.0.0.1:' + port
  const targetOrigin = 'http://localhost:' + port
  context = await chromium.launchPersistentContext(join(temp, 'profile'), { channel: 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension] })
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')
  const relay = await context.newPage()
  await relay.goto(origin)
  const target = await context.newPage()
  await target.goto(targetOrigin)
  const tabId = await worker.evaluate(async ({ server, url }) => {
    await chrome.storage.local.set({ browserBinding: { server, token: 'a'.repeat(64) } })
    return (await chrome.tabs.query({ url }))[0].id
  }, { server: origin, url: target.url() })
  const newPanel = context.waitForEvent('page')
  await worker.evaluate(tabId => chrome.windows.create({
    url: chrome.runtime.getURL('panel.html#' + tabId), type: 'popup',
  }), tabId)
  const panel = await newPanel
  await panel.getByText('Sharing this tab. Keep this window open.').waitFor()
  assert.ok(selected)
  function command(input, contextId = 'connector') {
    assert.equal(pending, undefined)
    if (rejected.length) return Promise.resolve({ status: 'relay_rejected', rejected })
    return new Promise(resolve => { pending = { command: { id: crypto.randomUUID(), context_id: contextId, input }, resolve } })
  }
  const first = await command({ action: 'inspect' })
  assert.equal(first.page.text, 'A'.repeat(11999))
  const next = { action: 'inspect', cursor: first.page.next_cursor }
  const second = await command(next)
  assert.deepEqual(await command(next), second)
  const last = await command({ action: 'inspect', cursor: second.page.next_cursor })
  assert.equal(first.page.text + second.page.text + last.page.text, copy + '\nNext article')
  assert.equal(last.page.next_cursor, undefined)
  assert.equal(last.page.truncated, undefined)
  assert.deepEqual(last.page.links, [{ number: 1, label: 'Next article' }])
  assert.deepEqual(await command(next, 'other-caller'), { status: 'page_changed' })

  const fresh = await command({ action: 'inspect' })
  await target.reload()
  assert.deepEqual(await command({ action: 'inspect', cursor: fresh.page.next_cursor }), { status: 'page_changed' })
  await command({ action: 'inspect' })
  assert.deepEqual(await command({ action: 'follow_link', link: 1 }), { status: 'navigated' })
  await target.waitForURL('**/longer')
  let part = await command({ action: 'inspect' })
  let length = part.page.text.length
  while (part.page.next_cursor) {
    part = await command({ action: 'inspect', cursor: part.page.next_cursor })
    length += part.page.text.length
  }
  assert.equal(length, 60_000)
  assert.equal(part.page.truncated, true)
  await target.goto(targetOrigin + '/notes')
  let caller = 'first-launch'
  const interact = input => command(input, caller)
  const prepare = (kind, label, occurrence) => interact({action: 'prepare', kind, label, ...(occurrence && {occurrence})})
  const enableInteraction = async () => {
    await panel.getByRole('button', {name: 'Allow click and text input on this tab'}).click()
    await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  }
  assert.equal((await interact({action: 'list_controls'})).status, 'interaction_disabled')
  assert.equal((await prepare('click', 'New note')).status, 'interaction_disabled')
  await enableInteraction()
  // An ordinary inspection first, then discovery without knowing any control name.
  assert.equal((await interact({action: 'inspect'})).status, 'page')
  async function controls() {
    const listed = await interact({action: 'list_controls'})
    assert.equal(listed.status, 'controls')
    assert.doesNotMatch(JSON.stringify(listed), /private-|Private field|API key|Elsewhere|Export|Pop out|password|Publish|Clear|Words typed|Open menu|Expand section/)
    return listed.controls
  }
  const discovered = await controls()
  for (const control of [{kind: 'click', label: 'New note'}, {kind: 'click', label: 'Notes'},
    {kind: 'insert_text', label: 'Search notes'}, {kind: 'click', label: 'Search', occurrence: 1},
    {kind: 'click', label: 'Search', occurrence: 2}, {kind: 'click', label: 'Archive'}, {kind: 'click', label: 'Flip'},
    {kind: 'click', label: 'Shown name'}, {kind: 'click', label: 'Away'}, {kind: 'click', label: 'Send'},
    {kind: 'click', label: 'Morph'}, {kind: 'click', label: 'Confirm first'}, {kind: 'click', label: 'Hold'},
    {kind: 'click', label: 'Swap'}, {kind: 'click', label: 'Adopt'},
    {kind: 'click', label: 'Keep'}, {kind: 'click', label: 'Use draft'}, {kind: 'insert_text', label: 'Draft'}]) assert.deepEqual(discovered.find(item =>
    item.label === control.label && item.occurrence === control.occurrence), control)
  assert.equal(discovered.some(item => ['Title', 'Save', 'Rename'].includes(item.label)), false)
  // The page's default target applies to links and forms that set none.
  await target.evaluate(() => document.head.prepend(Object.assign(document.createElement('base'), {target: '_blank'})))
  const based = await controls()
  assert.equal(based.some(item => ['Notes', 'Archive', 'Flip', 'Away', 'Send', 'Keep'].includes(item.label)), false)
  assert.ok(based.some(item => item.label === 'New note'))
  await target.evaluate(() => document.querySelector('base').remove())
  // The effective target is checked again when the click is dispatched; a retargeted link does not open a tab.
  const pages = context.pages().length
  const flip = await prepare('click', 'Flip')
  assert.equal(flip.status, 'prepared')
  assert.deepEqual(await interact({action: 'click', target: flip.target}), {status: 'target_expired'})
  assert.equal(context.pages().length, pages)
  assert.equal(new URL(target.url()).pathname, '/notes')
  assert.deepEqual(await prepare('click', 'Flip'), {status: 'no_match'})
  // Handlers that run first and stop propagation cannot move the click to another site, link target or form,
  // nor turn a plain button into a submit button: the click has no native default, and the extension checks
  // the destination after dispatch itself. A button submits only the form that owned it before dispatch, even
  // when the new owner is another same-site form or the button had no form before.
  for (const label of ['Away', 'Send', 'Morph', 'Swap', 'Adopt']) {
    const moved = await prepare('click', label)
    assert.equal(moved.status, 'prepared', label)
    assert.deepEqual(await interact({action: 'click', target: moved.target}), {status: 'target_expired'}, label)
  }
  // A page that cancels the click keeps its link and form in place; the click itself still reached the page.
  for (const [label, id] of [['Confirm first', 'confirm'], ['Hold', 'hold']]) {
    const held = await prepare('click', label)
    assert.equal(held.status, 'prepared', label)
    assert.deepEqual(await interact({action: 'click', target: held.target}), {status: 'acted'}, label)
    assert.equal(await target.locator('#searched').textContent(), id + ' waiting')
  }
  assert.equal((await controls()).some(item => ['Away', 'Send', 'Morph'].includes(item.label)), false)
  assert.equal(context.pages().length, pages)
  assert.equal(target.url(), targetOrigin + '/notes')
  assert.equal(posted, undefined)
  await target.evaluate(() => {
    const many = Object.assign(document.createElement('div'), {id: 'many'})
    many.append(...Array.from({length: 1001}, () => document.createElement('button')))
    document.body.append(many)
  })
  assert.deepEqual(await interact({action: 'list_controls'}), {status: 'too_many_controls'})
  assert.deepEqual(await prepare('click', 'New note'), {status: 'too_many_controls'})
  await target.evaluate(() => document.querySelector('#many').remove())
  // A repeated-label number is usable only if the list actually returned it.
  await target.evaluate(() => {
    const twins = Object.assign(document.createElement('div'), {id: 'twins'})
    const button = textContent => Object.assign(document.createElement('button'), {textContent})
    twins.append(button('Twin'), ...Array.from({length: 59}, () => button('Filler')), button('Twin'))
    document.body.prepend(twins)
  })
  const truncated = await interact({action: 'list_controls'})
  assert.equal(truncated.truncated, true)
  assert.deepEqual(truncated.controls.filter(item => item.label === 'Twin'), [{kind: 'click', label: 'Twin', occurrence: 1}])
  assert.deepEqual(await prepare('click', 'Twin', 2), {status: 'no_match'})
  assert.equal((await prepare('click', 'Twin', 1)).status, 'prepared')
  await target.evaluate(() => document.querySelector('#twins').remove())
  await controls()
  // A unique label was returned without a number, so no number selects it.
  assert.deepEqual(await prepare('click', 'New note', 1), {status: 'no_match'})
  async function act(action, label, text, occurrence) {
    const prepared = await prepare(action, label, occurrence)
    assert.equal(prepared.status, 'prepared', label)
    assert.equal((await interact({action, target: prepared.target, ...(text && {text})})).status, 'acted', label)
  }
  assert.deepEqual(await prepare('click', 'Search'), {status: 'ambiguous'})
  await act('click', 'Search', undefined, 2)
  assert.equal(await target.locator('#searched').textContent(), 'search-side')
  // Occurrence numbers stay bound to the caller's last list and its candidates.
  assert.deepEqual(await command({action: 'prepare', kind: 'click', label: 'Search', occurrence: 2}, 'other-caller'),
    {status: 'controls_changed'})
  await controls()
  await target.evaluate(() => document.querySelector('#search-top').before(Object.assign(document.createElement('button'),
    {textContent: 'Search'})))
  assert.deepEqual(await prepare('click', 'Search', 2), {status: 'controls_changed'})
  assert.deepEqual((await controls()).filter(item => item.label === 'Search').map(item => item.occurrence), [1, 2, 3])
  await act('click', 'Search', undefined, 3)
  assert.equal(await target.locator('#searched').textContent(), 'search-side')
  await act('insert_text', 'Search notes', 'draft')
  assert.equal(await target.locator('input[type=search]').inputValue(), 'draft')
  const other = await prepare('click', 'New note')
  assert.equal(other.status, 'prepared')
  assert.equal((await command({action: 'click', target: other.target}, 'other-caller')).status, 'target_expired')
  const stale = await prepare('click', 'New note')
  assert.equal(stale.status, 'prepared')
  await target.locator('#create').evaluate(button => button.replaceWith(button.cloneNode(true)))
  assert.equal((await interact({action: 'click', target: stale.target})).status, 'target_expired')
  // Reloading the same site keeps the explicit interaction setting but expires earlier targets.
  const beforeReload = await prepare('click', 'New note')
  assert.equal(beforeReload.status, 'prepared')
  await target.reload()
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  assert.equal((await interact({action: 'click', target: beforeReload.target})).status, 'target_expired')
  assert.equal((await prepare('insert_text', 'Private field')).status, 'no_match')
  assert.deepEqual(await prepare('click', 'Search', 1), {status: 'controls_changed'})
  for (const [title, body] of [['One','First body'], ['Two','See [[One']]) {
    await act('click', 'New note')
    const editor = await controls()
    for (const label of ['Title', 'Body', 'Save']) assert.ok(editor.some(item => item.label === label), label)
    await act('insert_text', 'Title', title)
    await act('insert_text', 'Body', body)
    if (title === 'Two') await act('click', 'One')
    await act('click', 'Save')
    assert.match((await interact({action: 'inspect'})).page.text, new RegExp(title === 'One' ? 'First body' : 'See \\[\\[One\\]\\]'))
  }
  const revoked = await prepare('click', 'New note')
  assert.equal(revoked.status, 'prepared')
  await panel.getByRole('button', {name: 'Turn off click and text input'}).click()
  await panel.getByRole('button', {name: 'Allow click and text input on this tab'}).waitFor()
  assert.equal((await interact({action:'click', target:revoked.target})).status, 'interaction_disabled')
  await target.reload()
  const saved = await command({action: 'inspect'})
  assert.equal(saved.status, 'page')
  assert.deepEqual(saved.page.links.map(link => link.label), ['Notes', 'Pop out', 'Change password', 'Flip', 'Away', 'Confirm first'])
  assert.match(saved.page.text, /Rich editor paragraph/)
  assert.match(saved.page.text, /Read-only paragraph/)
  assert.match(saved.page.text, /First body/)
  assert.match(saved.page.text, /See \[\[One\]\]/)
  assert.doesNotMatch(JSON.stringify(saved.page), /private-[a-z]+-value/)
  assert.match(saved.page.text, /Open linked note/)
  const notes = await target.evaluate(() => JSON.parse(localStorage.getItem('notes')))
  assert.equal(notes[1].reference, notes[0].id)
  // A same-site route change keeps the interactive share; the dispatched target expires.
  await target.goto(targetOrigin + '/notes?spa')
  await enableInteraction()
  const create = await prepare('click', 'New note')
  assert.equal(create.status, 'prepared')
  assert.equal((await interact({action: 'click', target: create.target})).status, 'acted')
  await target.waitForURL('**/notes/draft')
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  assert.equal((await interact({action: 'click', target: create.target})).status, 'target_expired')
  await act('insert_text', 'Title', 'SPA draft')
  // Sharing again keeps the person's choice explicit; a later request continues on the new share.
  await panel.getByRole('button', {name: 'Stop sharing'}).click()
  await panel.getByRole('button', {name: 'Share this tab'}).click()
  await panel.getByRole('button', {name: 'Allow click and text input on this tab'}).waitFor()
  assert.equal((await prepare('insert_text', 'Body')).status, 'interaction_disabled')
  await enableInteraction()
  caller = 'next-message-launch'
  assert.ok((await controls()).some(item => item.label === 'Body'))
  await act('insert_text', 'Body', 'Continued after sharing')
  await act('click', 'Save')
  await act('click', 'Notes')
  await target.waitForURL(url => url.pathname === '/notes')
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  const reread = await interact({action: 'inspect'})
  assert.match(reread.page.text, /Continued after sharing/)
  assert.match(reread.page.text, /SPA draft/)
  // Ordinary same-site forms still submit in this tab, with their fields and the clicked button.
  await act('click', 'Keep')
  await target.waitForURL(url => url.search === '?kept')
  assert.deepEqual(posted, {url: '/notes?kept', body: 'kind=archived&op=keep'})
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  await act('click', 'Archive')
  await target.waitForURL(url => url.pathname === '/notes' && !url.search)
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  assert.equal(context.pages().length, pages)
  // A long toolbar pushes clicks past the 60-item cut. A pointerdown-opened Create menu still opens, the type chosen
  // on pointerup opens a focused title field without any name in place, and that field is bound by focus and
  // saved by Enter.
  await target.evaluate(() => document.body.prepend(...Array.from({length: 70}, (_, i) =>
    Object.assign(document.createElement('button'), {textContent: 'Tool ' + i}))))
  await act('click', 'Create')
  assert.equal(await target.locator('#create-items').isVisible(), true)
  await act('click', 'Concept')
  assert.equal(await target.locator('#create-items').isVisible(), false)
  // The option was chosen on pointerup and, being hidden by then, received no click.
  assert.equal(await target.locator('#create-menu').getAttribute('data-item-clicked'), null)
  assert.equal(await target.locator('.new-title').evaluate(node => node === document.activeElement), true)
  // A nameless field is not listed, so nothing is marked focused, but it is bound through focus.
  const crowded = await interact({action: 'list_controls'})
  assert.equal(crowded.truncated, true)
  assert.equal(crowded.controls.filter(item => item.focused).length, 0)
  // A target prepared for a click cannot receive text or Enter.
  const notField = await prepare('click', 'Create')
  assert.deepEqual(await interact({action: 'insert_text_and_enter', target: notField.target, text: 'Wrong'}), {status: 'target_expired'})
  await target.locator('.new-title').focus()
  const focusedTitle = await interact({action: 'prepare_focused'})
  assert.equal(focusedTitle.status, 'prepared')
  assert.deepEqual(await interact({action: 'insert_text_and_enter', target: focusedTitle.target, text: 'Entropy'}), {status: 'acted'})
  // Page key handlers see Enter with its legacy key codes; the browser marks the event untrusted.
  assert.equal(await target.locator('#create-menu').getAttribute('data-last-key'), 'Enter 13 13 false')
  assert.equal(await target.locator('.new-title').count(), 0)
  assert.match((await interact({action: 'inspect'})).page.text, /Concept: Entropy/)
  // A nameless focused field still passes the sensitivity checks of its id, name and attributes.
  await target.evaluate(() => {
    const field = Object.assign(document.createElement('input'), {name: 'secret-title'})
    document.querySelector('#concepts').after(field)
    field.focus()
  })
  assert.deepEqual(await interact({action: 'prepare_focused'}), {status: 'no_match'})
  // aria-placeholder and data-placeholder each mark a field sensitive even when another source names it.
  await target.evaluate(() => {
    document.querySelector('[name=secret-title]').remove()
    const shadow = (label, name, value) => {
      const field = Object.assign(document.createElement(name === 'contenteditable' ? 'div' : 'input'), {placeholder: label})
      if (name === 'contenteditable') field.setAttribute('aria-label', label)
      field.setAttribute(name === 'contenteditable' ? 'contenteditable' : name, 'true')
      if (value) field.setAttribute(name === 'contenteditable' ? 'data-placeholder' : name, value)
      return field
    }
    document.querySelector('#concepts').after(shadow('Shadow plain', 'data-note', 'Topic'),
      shadow('Shadow aria', 'aria-placeholder', 'Your password'), shadow('Shadow data', 'data-placeholder', 'API key'),
      shadow('Shadow editor', 'contenteditable', 'Secret phrase'))
  })
  assert.deepEqual((await controls()).filter(item => item.label.startsWith('Shadow')),
    [{kind: 'insert_text', label: 'Shadow plain'}])
  for (const label of ['Shadow aria', 'Shadow data']) {
    await target.locator(`[placeholder="${label}"]`).focus()
    assert.deepEqual(await interact({action: 'prepare_focused'}), {status: 'no_match'})
  }
  await target.evaluate(() => document.querySelectorAll('[placeholder^=Shadow],[aria-label^=Shadow]').forEach(node => node.remove()))
  // A focused field is listed first even behind more fields than the cut, and its occurrence is still its
  // position in the page among fields of that label.
  await target.evaluate(() => {
    document.body.prepend(...Array.from({length: 62}, () => Object.assign(document.createElement('input'), {placeholder: 'Field'})))
    document.querySelectorAll('[placeholder=Field]')[61].focus()
  })
  const fields = await interact({action: 'list_controls'})
  assert.deepEqual(fields.controls[0], {kind: 'insert_text', label: 'Field', occurrence: 62, focused: true})
  assert.deepEqual(fields.controls.slice(1, 3).map(item => item.occurrence), [1, 2])
  assert.equal(fields.controls.some(item => item.occurrence === 61), false)
  assert.deepEqual(await prepare('insert_text', 'Field', 61), {status: 'no_match'})
  await interact({action: 'list_controls'})
  await act('insert_text', 'Field', 'Last', 62)
  assert.equal(await target.locator('[placeholder=Field]').nth(61).inputValue(), 'Last')
  assert.equal(await target.locator('[placeholder=Field]').nth(0).inputValue(), '')
  // Each later event goes only to a target still eligible: a key handler that moves focus away ends the Enter,
  // and a press that disables a button ends the click before it is dispatched.
  await target.evaluate(() => {
    document.querySelectorAll('[placeholder=Field]').forEach(node => node.remove())
    const seen = []
    const field = Object.assign(document.createElement('input'), {placeholder: 'Blurs on Enter'})
    const button = Object.assign(document.createElement('button'), {textContent: 'Disables on press'})
    for (const type of ['keydown', 'keypress', 'keyup']) field.addEventListener(type, () => seen.push(type))
    field.addEventListener('keydown', () => field.blur())
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) button.addEventListener(type, () => seen.push(type))
    button.addEventListener('pointerdown', () => { button.disabled = true })
    document.querySelector('#concepts').after(field, button)
    globalThis.seenEvents = seen
  })
  const blurring = await prepare('insert_text', 'Blurs on Enter')
  assert.deepEqual(await interact({action: 'insert_text_and_enter', target: blurring.target, text: 'Once'}), {status: 'acted'})
  await act('click', 'Disables on press')
  assert.deepEqual(await target.evaluate(() => globalThis.seenEvents), ['keydown', 'pointerdown'])
  // Nothing eligible has focus, or the focused field is excluded: no target.
  assert.deepEqual(await interact({action: 'prepare_focused'}), {status: 'no_match'})
  await target.getByLabel('Private field').focus()
  assert.deepEqual(await interact({action: 'prepare_focused'}), {status: 'no_match'})
  // A synthetic Enter has no native default: it does not submit the surrounding form.
  const savedNotes = await target.evaluate(() => JSON.parse(localStorage.getItem('notes')).length)
  await act('click', 'New note')
  await target.getByLabel('Title').focus()
  const formTitle = await interact({action: 'prepare_focused'})
  assert.equal(formTitle.status, 'prepared')
  assert.equal((await interact({action: 'insert_text_and_enter', target: formTitle.target, text: 'Implicit'})).status, 'acted')
  assert.equal(await target.getByLabel('Title').inputValue(), 'Implicit')
  assert.equal(await target.evaluate(() => JSON.parse(localStorage.getItem('notes')).length), savedNotes)
  assert.equal(target.url(), targetOrigin + '/notes')
  await target.reload()
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  assert.match((await interact({action: 'inspect'})).page.text, /Concept: Entropy/)
  // A nameless rich text body, taller than the viewport and holding nested text, a link and protected non-editable
  // widgets, is listed under a fixed name and written at the caret only where it is itself editable; a plain title
  // field keeps working, and editors holding a field, in a guarded form or rendered read-only stay excluded.
  await target.goto(targetOrigin + '/editor')
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  const editorFields = (await controls()).filter(item => item.kind === 'insert_text')
  assert.deepEqual(editorFields, [{kind: 'insert_text', label: 'Untitled'}, {kind: 'insert_text', label: '(unnamed editor)'}])
  await act('insert_text', 'Untitled', 'Quarterly plan')
  // Places the person's caret (or a selection) in the body, as a click would.
  const select = (anchor, anchorOffset, focus = anchor, focusOffset = anchorOffset) => target.evaluate(points => {
    const node = ([selector, child]) => child === undefined ? document.querySelector(selector)
      : document.querySelector(selector).childNodes[child]
    document.querySelector('#body').focus({preventScroll: true})
    getSelection().setBaseAndExtent(node(points[0]), points[1], node(points[2]), points[3])
  }, [anchor, anchorOffset, focus, focusOffset])
  const bodyState = () => target.evaluate(() => ({
    chip: document.querySelector('.chip').outerHTML, caption: document.querySelector('figure').outerHTML,
    kept: document.querySelector('#body p').innerHTML, last: document.querySelector('#last').textContent,
    chipLine: document.querySelector('.chip').parentElement.textContent,
    restricted: document.querySelector('.restricted').innerHTML,
  }))
  const untouched = await bodyState()
  const writeBody = async text => {
    const prepared = await prepare('insert_text', '(unnamed editor)')
    assert.equal(prepared.status, 'prepared')
    return (await interact({action: 'insert_text', target: prepared.target, text})).status
  }
  // A caret inside a protected widget, or inside an editable caption nested in one, receives nothing.
  await select(['.chip', 0], 3)
  assert.equal(await writeBody('Into the chip'), 'target_expired')
  await select(['.caption', 0], 3)
  assert.equal(await writeBody('Into the caption'), 'target_expired')
  assert.deepEqual(await bodyState(), untouched)
  // Nor does a caret inside a part of the body marked sensitive, read-only or masked, a caret just after the sensitive
  // part (where the browser would write into it), or a selection ending in one of them; nothing selected is replaced.
  // "Just after" covers the start of the following text and the position between the two nodes.
  for (const [anchor, offset] of [[['.key', 0], 3], [['.locked', 0], 3], [['.masked', 0], 3], [['.restricted', 2], 0],
    [['.restricted'], 2], [['.restricted', 4], 0]]) {
    await select(anchor, offset)
    assert.equal(await writeBody('Into a restricted part'), 'target_expired', JSON.stringify([anchor, offset]))
  }
  await select(['.restricted', 0], 2, ['.locked', 0], 4)
  assert.equal(await writeBody('Over a restricted part'), 'target_expired')
  // The caret is checked again once focus has settled it: here the page moves it just after the sensitive part while
  // the body gains focus, from a selection outside the body that the first check does not cover.
  await target.evaluate(() => {
    document.activeElement.blur()
    const outside = document.querySelector('#rendered').firstChild
    getSelection().setBaseAndExtent(outside, 0, outside, 0)
    document.querySelector('#body').addEventListener('focus', () => {
      const after = document.querySelector('.restricted').childNodes[2]
      getSelection().setBaseAndExtent(after, 0, after, 0)
    }, {once: true})
  })
  assert.equal(await writeBody('Moved by focus'), 'target_expired')
  assert.equal(await target.evaluate(() => getSelection().focusNode === document.querySelector('.restricted').childNodes[2]), true)
  assert.deepEqual(await bodyState(), untouched)
  // Right before the sensitive part, the text goes in beside it.
  await select(['.restricted', 0], 7)
  assert.equal(await writeBody('typed'), 'acted')
  const typed = await bodyState()
  assert.deepEqual({...typed, restricted: untouched.restricted}, untouched)
  assert.equal(typed.restricted.replace('Before&nbsp;', 'Before '), untouched.restricted.replace('Before ', 'Before typed'))
  // A selection across text and a widget is collapsed to its end first: nothing selected is replaced.
  await target.evaluate(() => {
    document.querySelector('#body').focus({preventScroll: true})
    const after = document.querySelector('.chip').nextSibling
    getSelection().setBaseAndExtent(document.querySelector('#body p').firstChild, 0, after, after.length)
  })
  assert.equal(await writeBody(' and more'), 'acted')
  assert.deepEqual(await bodyState(), {...typed, chipLine: '@Protected chip after the chip and more'})
  // The focused body is listed first and marked; its empty last paragraph receives the text.
  await select(['#last'], 0)
  const focusedBody = await interact({action: 'list_controls'})
  assert.deepEqual(focusedBody.controls[0], {kind: 'insert_text', label: '(unnamed editor)', focused: true})
  assert.equal(await writeBody('Written by the agent'), 'acted')
  await act('click', 'Save document')
  await target.reload()
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  assert.equal(await target.locator('#title').inputValue(), 'Quarterly plan')
  assert.deepEqual(await bodyState(), {...typed, chipLine: '@Protected chip after the chip and more',
    last: 'Written by the agent'})
  const readBack = await interact({action: 'inspect'})
  for (const text of ['Plan', 'First item', '@Protected chip', 'after the chip and more', 'Protected caption', 'Written by the agent']) {
    assert.ok(readBack.page.text.split('\n').some(line => line.includes(text)), text)
  }
  assert.doesNotMatch(readBack.page.text, /private-/)
  await target.goto(targetOrigin + '/notes')
  await panel.getByRole('button', {name: 'Turn off click and text input'}).waitFor()
  // A 741a96907 relay advertises focused marks only: plain polls and sharing continue, prepare_focused still
  // reaches the extension, and an occurrence beyond 60 is left out of the list rather than sent.
  await panel.getByRole('button', { name: 'Stop sharing' }).click()
  intermediate = true
  await panel.getByRole('button', { name: 'Share this tab' }).click()
  await enableInteraction()
  await target.evaluate(() => {
    document.body.prepend(...Array.from({length: 62}, () => Object.assign(document.createElement('input'), {placeholder: 'Field'})))
    document.querySelectorAll('[placeholder=Field]')[61].focus()
  })
  const narrow = await interact({action: 'list_controls'})
  assert.equal(narrow.status, 'controls', JSON.stringify(narrow))
  assert.equal(narrow.truncated, true)
  assert.equal(narrow.controls.some(item => item.focused || item.occurrence > 60), false)
  assert.deepEqual(narrow.controls.slice(0, 2), [{kind: 'insert_text', label: 'Field', occurrence: 1},
    {kind: 'insert_text', label: 'Field', occurrence: 2}])
  assert.equal((await interact({action: 'prepare_focused'})).status, 'prepared')
  await target.evaluate(() => document.querySelectorAll('[placeholder=Field]').forEach(node => node.remove()))
  await panel.getByText('Sharing this tab. Keep this window open.').waitFor()
  intermediate = false
  assert.deepEqual(rejected, [])
  await target.goto(targetOrigin + '/longer')
  await panel.getByRole('button', { name: 'Stop sharing' }).click()
  supportsContinuation = false
  await panel.getByRole('button', { name: 'Share this tab' }).click()
  await panel.getByText('Sharing this tab. Keep this window open.').waitFor()
  const legacy = await command({ action: 'inspect' })
  assert.equal(legacy.page.text.length, 12_000)
  assert.equal(legacy.page.next_cursor, undefined)
  assert.equal(legacy.page.truncated, undefined)
  assert.deepEqual(rejected, [])
})
