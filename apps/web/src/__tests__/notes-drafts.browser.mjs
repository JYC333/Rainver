import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

let server, browser, baseUrl
before(async () => {
  server = await preview({ configFile: false, build: { outDir: process.env.NOTES_BUILD_DIR ?? "dist" }, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

const space = 'notes-space'
const project = { id: 'notes-project', title: 'Notes project', name: 'Notes project', space_id: space, status: 'active', mode: 'general' }
const now = '2026-11-28T12:00:00Z'
const room = {
  id: 'notes-room', space_id: space, project_id: project.id, title: 'Notes room',
  status: 'active', is_mainline: true, created_at: now, updated_at: now,
}
const doc = text => ({
  type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'first' }, content: [{ type: 'text', text }] }],
})
const collection = (id, name) => ({
  id, name, space_id: space, parent_id: null, sort_order: 0, is_hidden: false,
  is_system: id === 'inbox', system_role: id === 'inbox' ? 'inbox' : 'normal', created_at: now, updated_at: now,
})
const folders = [collection('inbox', 'Inbox'), collection('project-root', 'Project notebook')]
const note = (id, title, text, folder) => ({
  id, title, space_id: space, can_read_content: true, status: 'active', version: 1, primary_project_id: null,
  project_role: null, role_project_id: null, content_format: 'prosemirror_json',
  content_schema_version: 1, content_json: doc(text), plain_text: text, excerpt: text,
  placements: [{ collection_id: folder, sort_order: 0 }], created_at: now, updated_at: now,
})
const paged = items => ({ items, total: items.length, offset: 0, limit: 200 })

for (const surface of ['global', 'project']) {
  for (const width of [1440, 390]) {
    test(`Notes search, draft recovery and conflict resolution (${surface}, ${width}px)`, { timeout: 180_000 }, async () => {
      const context = await browser.newContext({
        viewport: { width, height: 960 }, hasTouch: width < 768, serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'],
      })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      // The formatting bar carries the tools this checks. Without it they are in menus.
      await page.addInitScript(() => localStorage.setItem('rainver:note-toolbar', 'shown'))
      const errors = []
      page.on('pageerror', error => errors.push(error.stack ?? error.message))
      const folder = surface === 'project' ? 'project-root' : 'inbox'
      let current = note('note-1', 'Original note', 'Original body', folder)
      let offline = false
      let failRead = false
      let loseReceipt = false
      let readBarrier
      let holdRestore
      let restoreStarted = false
      const receipts = new Map()
      const updateRequests = []
      const conflict = { error: { code: 'operation_conflict', message: 'Version conflict' } }
      let account = 'owner'
      const expectedVersions = []
      const searches = []
      const destination = note('note-2', 'Research destination', 'Second body', folder)
      destination.can_read_content = true
      destination.content_json.content.push({ type: 'paragraph', attrs: { blockId: 'methods' },
        content: [{ type: 'text', text: '研究 方法与结果' }] })
      destination.plain_text += '\n研究 方法与结果'
      const outside = note('note-3', 'Research outside project', 'Outside body', 'inbox')
      const prefix = `/spaces/${space}/${surface === 'global' ? 'knowledge' : `projects/${project.id}`}/notes`
      const personal = surface === 'global'
      const sourcePath = item => `/spaces/${item.space_id}/knowledge/notes/${item.id}`
      const citation = (item, block) => ({
        id: item.id, title: item.title, space: 'Notes space',
        path: sourcePath(item) + (block ? '#note-block-' + block : ''),
      })
      // Both inline pointers can occur in one paragraph. The destination lists
      // one backlink per citing block, while the author sees both destinations.
      const savedPointers = () => current.content_json.content.flatMap(block =>
        (block.content ?? []).filter(node => node.type === 'notePointer')
          .map(node => ({ block: block.attrs?.blockId, pointer: node.attrs })))
      function citationsFor(root) {
        const incoming = new Map()
        const outgoing = []
        function connect(from, block, to, targetBlock) {
          if (!from.can_read_content || !to.can_read_content) return
          const source = citation(from, block)
          if (root === to.id) incoming.set(source.path, source)
          if (root === from.id) outgoing.push(citation(to, targetBlock))
        }
        for (const item of [destination, outside]) connect(item, 'first', current)
        for (const { block, pointer } of savedPointers()) {
          if (pointer.spaceId === space && pointer.noteId === destination.id) {
            connect(current, block, destination, pointer.sourceBlockId)
          }
        }
        return { incoming: [...incoming.values()], outgoing }
      }
      function remoteEdit(version, body) {
        current = { ...current, version, title: `Remote title ${version}`, content_json: doc(body), plain_text: body }
      }

      await page.route('**/api/v1/**', async route => {
        const url = new URL(route.request().url())
        const path = url.pathname.replace('/api/v1', '')
        let data
        if (path === '/me') data = { id: account, name: account, default_space_id: space, instance_role: 'admin', is_instance_admin: true }
        else if (path === '/me/spaces') data = [
          { id: space, name: 'Notes space', type: 'personal', role: 'owner' },
          { id: 'other-space', name: 'Other space', type: 'team', role: 'owner' },
        ]
        else if (path === '/me/plugins/effective') data = { spaces: [] }
        else if (path === '/projects') data = paged([project])
        else if (path === `/projects/${project.id}`) data = project
        else if (path === `/projects/${project.id}/overview`) data = { project, brief: null, attention: [] }
        else if (path === `/projects/${project.id}/mainline-room`) {
          data = { room, viewer_can_write: false, other_member_names: [], agent_count: 0, agent_members: [] }
        } else if (path === `/rooms/${room.id}/conversations`) data = paged([])
        else if (path === '/me/notes/organizer') data = {
          personal_space_id: space, spaces: [{ id: space, name: 'Notes space' }], folders: [], projects: [],
        }
        else if (personal && path === '/me/notes/graph') {
          assert.equal(route.request().headers()['x-rainver-space-id'], undefined)
          const root = url.searchParams.get('root')
          data = citationsFor(root)
          if (url.searchParams.get('citations') === 'only') {
            assert.deepEqual(Object.fromEntries(url.searchParams), { root, citations: 'only' })
          } else {
            assert.equal(root, current.id)
            assert.equal(url.searchParams.get('depth'), '1')
            const related = [destination, outside, ...Array.from({ length: 11 }, (_, n) =>
              ({ id: 'citing-' + (n + 2), title: 'Citing note ' + (n + 2), space_id: space }))]
            data.graph = {
              nodes: [current, ...related].map(item => ({
                id: item.id, kind: 'note', label: item.title, subtitle: 'Notes space',
                metadata: { path: sourcePath(item), forceLabel: item.id === root },
              })),
              edges: related.map(item => ({ id: JSON.stringify([item.id, root]), source: item.id, target: root, kind: 'references' })),
              view: { mode: 'local', rootId: root, depth: 1, limit: 500, truncated: false, generatedAt: now },
              layout: { mode: 'concentric' },
            }
          }
        } else if (personal && path === '/me/notes/preview') {
          assert.equal(route.request().headers()['x-rainver-space-id'], undefined)
          const { host, hostSpace, noteId, spaceId, sourceBlockId, version } = Object.fromEntries(url.searchParams)
          assert.deepEqual({ host, hostSpace, noteId, spaceId, version },
            { host: current.id, hostSpace: space, noteId: destination.id, spaceId: space, version: undefined })
          const block = destination.content_json.content.find(node => node.attrs.blockId === sourceBlockId)
          if (!current.can_read_content || !destination.can_read_content || (sourceBlockId && !block)) {
            return route.fulfill({ status: 404, json: { detail: 'Reference unavailable' } })
          }
          data = { title: destination.title, space: 'Notes space', text: block ? block.content[0].text : destination.plain_text }
        }
        else if (path === '/me/notes') {
          const q = url.searchParams.get('q')
          const ids = url.searchParams.get('starred')?.split(',')
          data = { has_more: false, items: [current, destination, outside]
            .filter(item => !ids || ids.includes(item.id))
            .filter(item => !url.searchParams.has('source') || url.searchParams.get('source') === item.space_id)
            .filter(item => !q || item.title.includes(q) || item.plain_text.includes(q))
            .map(({ id, title, space_id, version, updated_at, status, can_read_content }) => ({
              id, title, space_id, version, updated_at, status, can_read_content, can_edit: can_read_content,
              space_name: 'Notes space', project_id: null, restore_status: 'active', favorite: false, position: null,
            })) }
        }
        else if (path === '/notes/collections') data = folders
        else if (path === '/actions/knowledge.collection.ensure_project') {
          data = { status: 'succeeded', data: { id: 'project-root', space_id: space } }
        } else if (path === '/knowledge/notes') {
          const query = url.searchParams.get('q')
          const scoped = url.searchParams.get('collection_ids')?.split(',')
            ?? [url.searchParams.get('collection_id')].filter(Boolean)
          if (query) searches.push(scoped)
          data = paged([current, destination, outside].filter(item =>
            (!query || item.title.includes(query) || item.plain_text.includes(query)) &&
            (!scoped.length || scoped.includes(item.placements[0].collection_id))))
        } else if (path === '/knowledge/notes/note-1') {
          if (readBarrier) await readBarrier
          if (failRead) return route.fulfill({ status: 503, json: { detail: 'Read unavailable' } })
          data = route.request().headers()['x-rainver-space-id'] === space
            ? current : { ...current, space_id: 'other-space', title: 'Other space note' }
          if (url.searchParams.get('body') === 'omit') data = { ...data, content_json: undefined, plain_text: undefined }
        } else if (!personal && path === '/knowledge/notes/note-1/relation-graph') {
          const nodes = Array.from({ length: 13 }, (_, i) => ({
            id: `relation-${i}`, kind: 'note', label: i === 0 ? destination.title : i === 1 ? outside.title : `Citing note ${i}`,
            metadata: { path: `/knowledge/notes/${i === 1 ? outside.id : destination.id}#note-block-first` },
          }))
          data = {
            nodes: [{ id: current.id, label: current.title, kind: 'note', size: 40, metadata: { forceLabel: true } }, ...nodes],
            edges: nodes.map(node => ({ id: `edge-${node.id}`, source: node.id, target: current.id, kind: 'references' })),
            view: { mode: 'local', rootId: current.id, depth: 1, generatedAt: now },
          }
        } else if (!personal && path === '/knowledge/notes/note-1/block-backlinks') {
          data = [destination, outside].map(item => ({
            note_id: item.id, title: item.title, block_id: 'first', excerpt: item.plain_text,
          }))
        } else if (path === '/knowledge/notes/note-1/revisions') {
          data = [{ id: 'original', version: 1, source: 'user_edit', created_at: now, content_json: doc('Original body') }]
        } else if (path === '/actions/knowledge.note.rollback') {
          restoreStarted = true
          await holdRestore
          const { expect_version } = route.request().postDataJSON()
          if (expect_version !== current.version) return route.fulfill({ status: 409, json: conflict })
          current = { ...current, title: 'Original note', content_json: doc('Original body'), plain_text: 'Original body', version: current.version + 1 }
          data = { status: 'succeeded', data: { id: current.id, space_id: space, version: current.version } }
        }
        else if (path === '/knowledge/notes/note-2/block-reference') {
          assert.equal(route.request().headers()['x-rainver-space-id'], space)
          assert.equal(url.searchParams.get('block_id'), 'methods')
          data = { version: 1, content_json: { type: 'doc', content: [destination.content_json.content[1]] } }
        } else if (path === '/knowledge/notes/note-2') {
          assert.equal(route.request().headers()['x-rainver-space-id'], space)
          data = destination.can_read_content ? destination : { ...destination, content_json: null, plain_text: null, excerpt: null }
        }
        else if (path === '/actions/knowledge.note.update') {
          if (offline) return route.fulfill({ status: 503, json: { detail: 'Offline in fixture' } })
          const { changes, note_id } = route.request().postDataJSON()
          const headers = route.request().headers()
          const key = headers['idempotency-key']
          updateRequests.push({ key, changes, space: headers['x-rainver-space-id'] })
          if (receipts.has(key)) return route.fulfill({ json: receipts.get(key) })
          const changed = note_id === destination.id ? destination : current
          expectedVersions.push(changes.expect_version)
          if (changes.expect_version !== changed.version) {
            return route.fulfill({ status: 409, json: conflict })
          }
          Object.assign(changed, changes, { version: changed.version + 1 })
          data = { status: 'succeeded', data: { id: changed.id, space_id: changed.space_id, version: changed.version, ...(changes.content_json && { stored_as_submitted: true }) } }
          receipts.set(key, data)
          if (loseReceipt) return route.abort()

        } else if (/^\/knowledge\/notes\/note-[12]\/(links|backlinks|shares)$/.test(path)
          || ['/focus-areas', '/providers/usable'].includes(path)) data = []
        else if (path === '/rooms/pending-approvals') data = paged([])
        else if (path === '/me/agent-attention/snapshot') {
          data = { type: 'attention.snapshot', seq: 1, version: 'note', unread_count: 0, page: paged([]), notices: [] }
        } else if (path === '/me/agent-attention/stream') return route.fulfill({ status: 503, body: '' })
        else return route.fulfill({ status: 404, json: { detail: 'Unavailable in fixture' } })
        return route.fulfill({ json: data })
      })

      const title = page.getByRole('textbox', { name: 'Note title', exact: true })
      const editor = page.locator('.rich-text-editor-surface:visible')
      const search = page.getByRole(surface === 'global' ? 'searchbox' : 'textbox', { name: surface === 'global' ? 'Search all notes' : 'Search notes', exact: true })
      // Knowledge Notes has a bar above the note; a Project's notes have one below it.
      const bar = page.locator('[data-note-bar]')
      const fromNoteMenu = async name => {
        await bar.getByRole('button', { name: 'Note actions', exact: true }).click()
        await page.getByRole('menuitem', { name }).click()
      }
      const openLinks = async count => {
        if (surface === 'global') {
          await bar.getByRole('button', { name: 'Side panel', exact: true }).click()
          await page.getByRole('complementary', { name: 'Side panel' }).getByRole('button', { name: count ? 'Links ' + count : 'Links', exact: true }).click()
        } else await page.getByRole('button', { name: 'Links ' + count, exact: true }).click()
      }
      const showsLinks = async count => {
        if (surface !== 'global') return page.getByRole('button', { name: 'Links ' + count, exact: true }).waitFor()
        await openLinks(count)
        await bar.getByRole('button', { name: 'Side panel', exact: true }).click()
      }
      const results = page.getByRole('region', { name: 'Note search results' })
      const review = page.getByRole('button', { name: 'View latest version' })
      const merge = page.getByRole('button', { name: 'Save merged draft' })
      const retrySave = page.getByRole('button', { name: 'Retry', exact: true })
      const noteUrl = id => `${baseUrl}${prefix}/${id}`
      const destinationPath = `${prefix}/note-2#note-block-first`
      const outsidePath = `/spaces/${space}/knowledge/notes/note-3#note-block-first`
      try {
        await page.goto(`${baseUrl}${prefix.slice(0, -'/notes'.length)}`)
        if (surface === 'project') {
          const nav = page.locator('[data-project-navigation]')
          const entry = nav.getByRole('link', { name: 'Notes', exact: true })
          await entry.waitFor()
          if (process.env.NOTES_SCREENSHOTS) {
            await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-parent-${width}.png` })
          }
          await entry.click()
        }
        await page.waitForURL(`${baseUrl}${prefix}`)
        if (personal && width < 768) await page.getByRole('button', { name: 'All notes', exact: true }).click()
        await page.getByRole('button', { name: /^Original note\b/ }).first().click()
        await page.waitForURL(noteUrl('note-1'))
        await title.waitFor()
        if (personal) await fromNoteMenu(/^Backlinks 2$/)
        else await page.getByRole('button', { name: /^Backlinks/ }).click()
        const backlinks = page.getByRole('region', { name: 'Backlinks', exact: true })
        const backlink = backlinks.getByRole('link', { name: destination.title, exact: true })
        await backlink.waitFor()
        assert.equal(await backlink.getAttribute('href'), destinationPath)
        assert.equal(await backlinks.getByRole('link', { name: outside.title, exact: true }).getAttribute('href'), outsidePath)
        if (width >= 768) {
          await backlink.hover()
          await page.locator('[data-note-link-preview]').getByText('Second body', { exact: true }).waitFor()
        }
        await backlink.click()
        await page.waitForURL(`**${destinationPath}`)
        const jump = editor.locator('p.note-block-highlight').filter({ hasText: 'Second body' })
        await jump.waitFor()
        const paragraph = editor.getByText('Second body', { exact: true })
        const bounds = await paragraph.boundingBox()
        await jump.evaluate(block => {
          const marker = getComputedStyle(block, '::before')
          const wash = getComputedStyle(block, '::after')
          if (getComputedStyle(block).outlineStyle !== 'none' || marker.backgroundColor === 'rgba(0, 0, 0, 0)'
            || wash.backgroundImage === 'none' || [marker, wash].some(style => style.pointerEvents !== 'none')) {
            throw new Error('Expected a non-interactive jump marker and gradient without an outline')
          }
        })
        await jump.waitFor({ state: 'detached', timeout: 5000 })
        assert.equal(new URL(page.url()).hash, '#note-block-first')
        assert.deepEqual(await paragraph.boundingBox(), bounds)
        await page.goBack()
        await page.waitForURL(noteUrl('note-1'))
        if (personal) await fromNoteMenu('Relations')
        else await page.getByRole('button', { name: 'Relations', exact: true }).click()
        const relationCanvas = page.getByTestId('graph-canvas').locator('canvas').first()
        await relationCanvas.waitFor()
        assert.ok((await relationCanvas.boundingBox()).width > 180)
        const relations = personal ? page.getByRole('dialog', { name: 'Notes graph' })
          : page.getByRole('region', { name: 'Relations', exact: true })
        const graphLink = title => relations.getByRole('link', { name: title + (personal ? ' · Notes space' : ''), exact: true })
        const relation = graphLink(destination.title)
        await relation.waitFor()
        const moreCitation = graphLink('Citing note 12')
        if (personal) {
          await moreCitation.waitFor()
          assert.equal(await relations.getByRole('link').count(), 14)
        } else {
          assert.equal(await moreCitation.count(), 0)
          await page.getByRole('button', { name: 'Show more relations' }).click()
          await moreCitation.waitFor()
          await page.getByRole('button', { name: 'Show fewer relations' }).click()
          assert.equal(await moreCitation.count(), 0)
        }
        if (process.env.NOTES_GRAPH_SHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_GRAPH_SHOTS}/notes-graph-${surface}-${width}.png` })
        }
        // Personal graph nodes identify notes. Only body citations carry the citing block.
        assert.equal(await relation.getAttribute('href'), personal ? sourcePath(destination) : destinationPath)
        assert.equal(await graphLink(outside.title).getAttribute('href'), personal ? sourcePath(outside) : outsidePath)
        await page.keyboard.press('Escape')
        await relation.waitFor({ state: 'hidden' })
        if (personal) await fromNoteMenu('Relations')
        else await page.getByRole('button', { name: 'Relations', exact: true }).click()
        await relation.press('Enter')
        if (personal) {
          await page.waitForURL(noteUrl(destination.id))
          await paragraph.waitFor()
          await page.goBack()
          await page.waitForURL(noteUrl(current.id))
          await backlink.press('Enter')
        }
        await page.waitForURL(`**${destinationPath}`)
        const highlighted = editor.locator('p.note-block-highlight').filter({ hasText: 'Second body' })
        await highlighted.waitFor()
        await page.getByRole('button', { name: 'Read', exact: true }).click()
        await highlighted.waitFor()
        await page.reload()
        await highlighted.waitFor()
        await page.goto(noteUrl('note-1'))
        await title.waitFor()
        if (width < 768) await page.getByRole('button', { name: surface === 'global' ? 'Browse' : 'Search notes', exact: true }).click()
        if (personal && width < 768) await page.getByRole('button', { name: 'Back to folders', exact: true }).click()
        await search.fill('Research')
        if (personal && width < 768) await page.getByRole('button', { name: 'Show results', exact: true }).click()
        const match = results.getByRole('button', { name: /^Research destination/ })
        await match.waitFor()
        assert.equal(await title.isVisible(), width >= 768)
        if (width >= 768) assert.ok((await title.boundingBox()).width >= 240)
        assert.equal(await results.getByText(outside.title).count(), surface === 'global' ? 1 : 0)
        if (surface === 'project') assert.deepEqual(searches.at(-1), ['project-root'])
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-search-${width}.png` })
        }
        await match.click()
        await page.waitForURL('**/note-2')
        await title.waitFor()
        if (width < 768) assert.equal(await results.isVisible(), false)
        if (surface === 'project' && width === 1440) {
          // Opening the second note must not put the first note on its undo stack.
          await editor.getByText('Second body', { exact: true }).click()
          const beforeUndo = await editor.innerText()
          await page.keyboard.press('Control+z')
          assert.equal(await editor.innerText(), beforeUndo)
        }

        await page.goto(noteUrl('note-1'))
        await title.waitFor()
        offline = true
        await title.fill('My draft')
        await editor.fill('Draft body')
        await page.reload()
        const recovered = page.getByText('Draft recovered', { exact: true })
        await recovered.waitFor()
        assert.equal(await title.inputValue(), 'My draft')
        assert.equal(await editor.innerText(), 'Draft body')
        await page.goto(noteUrl('note-2'))
        await title.waitFor()
        assert.equal(await title.inputValue(), destination.title)
        account = 'another-account'
        await page.goto(noteUrl('note-1'))
        await title.waitFor()
        assert.equal(await title.inputValue(), 'Original note')
        account = 'owner'
        await page.goto(noteUrl('note-1'))
        await recovered.waitFor()

        offline = false
        remoteEdit(2, 'Remote body two')
        await page.getByRole('button', { name: 'Save draft', exact: true }).click()
        await review.click()
        await page.getByText('Remote body two', { exact: true }).waitFor()
        assert.equal(await editor.innerText(), 'Draft body')
        await page.getByRole('button', { name: 'Copy draft text' }).click()
        await page.getByText('Copied to clipboard.', { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'My draft\n\nDraft body')
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-conflict-${width}.png` })
        }

        remoteEdit(3, 'Remote body three')
        await editor.fill('Draft body and remote two')
        await merge.click()
        await review.click()
        await page.getByText('Remote body three', { exact: true }).waitFor()
        await editor.fill('Draft body and remote three')
        await merge.click()
        await page.locator('[data-notes-workspace]').getByText('Saved', { exact: true }).filter({ visible: true }).waitFor()
        assert.deepEqual(expectedVersions, [1, 2, 3])
        await page.reload()
        await title.waitFor()
        assert.equal(await title.inputValue(), 'My draft')
        assert.equal(await editor.innerText(), 'Draft body and remote three')
        assert.equal(await recovered.count(), 0)
        // Keep the restore request open past the autosave deadline.
        if (personal) await fromNoteMenu('History')
        else await page.getByRole('button', { name: 'History', exact: true }).click()
        const restore = page.getByRole('button', { name: 'Restore', exact: true })
        await restore.waitFor()
        let releaseRestore
        holdRestore = new Promise(resolve => { releaseRestore = resolve })
        await title.fill('Discard this edit')
        page.once('dialog', dialog => dialog.accept())
        await restore.click()
        await title.evaluate(async input => {
          if (!input.disabled) throw new Error('Editor unlocked during restore')
          await new Promise(resolve => setTimeout(resolve, 900))
        })
        assert.equal(restoreStarted, true)
        assert.deepEqual(expectedVersions, [1, 2, 3])
        releaseRestore()
        await page.getByText('Restored version 1 as version 5').waitFor()
        assert.equal(await title.inputValue(), 'Original note')

        // A standalone restore 409 refreshes the clean editor without a conflict draft.
        remoteEdit(6, 'Remote before restore')
        await restore.click()
        await page.getByText('Version conflict', { exact: true }).waitFor()
        await page.waitForFunction(() => document.querySelector('[aria-label="Note title"]').value === 'Remote title 6')
        assert.equal(await review.count(), 0)
        await restore.waitFor()
        if (personal) await bar.getByRole('button', { name: 'Side panel', exact: true }).click()
        else await page.getByRole('button', { name: 'Close History panel', exact: true }).click()

        // Exercise both an acknowledged write with a failed GET and a lost
        // write response. Reload must identify the committed snapshot.
        failRead = width >= 768
        loseReceipt = width < 768
        const attemptsBefore = updateRequests.length
        await title.fill('Already committed')
        await retrySave.waitFor()
        assert.equal(current.version, 7)
        failRead = loseReceipt = false
        if (surface === 'project' && width >= 768) {
          if (process.env.NOTES_SCREENSHOTS) {
            await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/project-save-retry-${width}.png` })
          }
          await retrySave.click()
          await page.locator('[data-notes-workspace]').getByText('Saved', { exact: true }).filter({ visible: true }).waitFor()
        } else if (surface === 'project') {
          await page.goto(noteUrl('note-2'))
          await title.waitFor()
          await page.goto(noteUrl('note-1'))
        } else {
          await page.reload()
        }
        await title.waitFor()
        assert.equal(await title.inputValue(), 'Already committed')
        assert.equal(await review.count(), 0)
        assert.equal(await recovered.count(), 0)
        const attempts = updateRequests.slice(attemptsBefore)
        assert.equal(attempts.length, width >= 768 ? 1 : 2)
        if (attempts.length === 2) assert.deepEqual(attempts[1], attempts[0])
        assert.ok(attempts.every(request => request.space === space))
        assert.equal(current.version, 7)

        if (surface === 'global' && width === 1440) {
          // Keep a newer local edit through an own commit, failed read-back,
          // and remote revision. Reload must recognize the actual conflict.
          let releaseRead
          readBarrier = new Promise(resolve => { releaseRead = resolve })
          await title.fill('First submission')
          await page.waitForFunction(() => {
            const key = Object.keys(sessionStorage).find(key => key.startsWith('rainver:note-draft:') && !key.endsWith(':changes'))
            return key && JSON.parse(sessionStorage.getItem(key)).pending?.committedVersion === 8
          })
          await title.fill('Edit still pending')
          remoteEdit(9, 'Concurrent body')
          failRead = true
          releaseRead()
          readBarrier = undefined
          await retrySave.waitFor()
          failRead = false
          await page.reload()
          await review.waitFor()
          assert.equal(await title.inputValue(), 'Edit still pending')
          assert.equal(current.version, 9)
          assert.equal(current.plain_text, 'Concurrent body')

          // Switch Space within the SPA while a debounce is pending. Even a
          // note with the same ID in the destination must not receive a write.
          await page.goto(noteUrl('note-2'))
          await title.waitFor()
          await title.fill('Keep in original space')
          const requestsBeforeSwitch = updateRequests.length
          const switchTo = path => page.evaluate(path => {
            history.pushState(null, '', path)
            dispatchEvent(new PopStateEvent('popstate'))
          }, path)
          await switchTo('/spaces/other-space/knowledge/notes/note-1')
          await page.waitForFunction(() => Array.from(document.querySelectorAll('[aria-label="Note title"]')).some(el => el.offsetHeight && el.value === 'Other space note'))
          await switchTo(`${prefix}/note-2`)
          await page.waitForFunction(() => Array.from(document.querySelectorAll('[aria-label="Note title"]'))
            .some(el => el.offsetHeight && el.value === 'Keep in original space'))
          await page.waitForFunction(() => !Object.keys(sessionStorage).some(key =>
            key.startsWith('rainver:note-draft:') && key.endsWith(',"note-2"]')))
          assert.equal(destination.title, 'Keep in original space')
          destination.title = 'Research destination'
          assert.ok(updateRequests.slice(requestsBeforeSwitch).every(request => request.space === space))
        }
        await page.evaluate(() => {
          for (const key of Object.keys(sessionStorage)) {
            if (key.startsWith('rainver:note-draft:')) sessionStorage.removeItem(key)
          }
        })
        await page.goto(noteUrl('note-1'))
        await editor.waitFor()
        const insert = page.getByRole('button', { name: 'Insert', exact: true })
        const read = page.getByRole('button', { name: 'Read', exact: true })
        const outline = page.getByRole('button', { name: 'Contents', exact: true })
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-input-${width}.png` })
        }

        const concept = page.getByRole('button', { name: 'Concept · 2W2H' })
        const imeKey = key => editor.evaluate((element, key) => element.dispatchEvent(new KeyboardEvent('keydown', {
          key, keyCode: 229, isComposing: true, bubbles: true, cancelable: true,
        })), key)
        const choices = page.locator('[data-inline-note-results]')
        const sourceChoice = choices.getByRole('button', { name: destination.title })
        for (const trigger of ['@', '[[', '((']) {
          await editor.fill(trigger + 'Research destination')
          await sourceChoice.waitFor()
          await editor.press('Enter')
          await choices.waitFor({ state: 'hidden' })
          assert.equal(await editor.locator(':scope > p').count(), 2)
          assert.equal(await editor.locator('p').first().textContent(), trigger + 'Research destination')
        }
        await editor.fill('参见[[Research destination')
        await sourceChoice.waitFor()
        if (width < 768) await sourceChoice.tap()
        else {
          await page.keyboard.press('ArrowDown')
          assert.ok(await sourceChoice.evaluate(button => document.activeElement === button))
          await page.keyboard.press('Enter')
        }
        await editor.locator(`a[href="/spaces/${space}/knowledge/notes/${destination.id}"]`).waitFor()
        await showsLinks(1)
        await editor.press('End')
        await page.keyboard.insertText(' ((研究 方法')
        await sourceChoice.waitFor()
        await editor.dispatchEvent('compositionstart')
        await choices.waitFor({ state: 'hidden' })
        assert.equal(await imeKey('Enter'), true)
        await editor.dispatchEvent('compositionend')
        await sourceChoice.waitFor()
        await editor.press('Escape')
        await choices.waitFor({ state: 'hidden' })
        assert.ok((await editor.innerText()).includes('((研究 方法'))
        await editor.press('Backspace')
        await page.keyboard.insertText('法')
        await sourceChoice.waitFor()
        if (width < 768) await sourceChoice.tap()
        else {
          await page.keyboard.press('ArrowDown')
          assert.ok(await sourceChoice.evaluate(button => document.activeElement === button))
          await page.keyboard.press('Enter')
        }
        const selectedBlock = choices.getByRole('button', { name: '研究 方法与结果' })
        await selectedBlock.waitFor()
        await page.getByRole('status').filter({ hasText: 'Edit the query to search notes again' }).waitFor()
        await page.keyboard.press('Backspace')
        await sourceChoice.waitFor()
        assert.equal(await selectedBlock.count(), 0)
        await sourceChoice.click()
        await selectedBlock.waitFor()
        const box = await selectedBlock.boundingBox()
        assert.ok(box && box.x >= 0 && box.x + box.width <= width)
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-paragraphs-${width}.png` })
        }
        if (width < 768) await selectedBlock.tap()
        else {
          await page.keyboard.press('ArrowDown')
          await page.keyboard.press('ArrowDown')
          assert.ok(await selectedBlock.evaluate(button => document.activeElement === button))
          await page.keyboard.press('Enter')
        }
        await editor.locator('[data-note-block-preview]').getByText('研究 方法与结果').waitFor()
        await showsLinks(2)
        await page.locator('[data-notes-workspace]').getByText('Saved', { exact: true }).filter({ visible: true }).waitFor()
        if (personal) {
          assert.deepEqual(savedPointers().map(row => row.pointer), [null, 'methods'].map(sourceBlockId => ({
            noteId: destination.id, spaceId: space, sourceBlockId, version: null,
          })))
          assert.ok(!JSON.stringify(current.content_json).includes(destination.title))
        } else {
          const pointer = current.content_json.content.find(node => node.type === 'noteBlockReference')
          assert.deepEqual(pointer.attrs, { blockId: pointer.attrs.blockId, noteId: destination.id, sourceBlockId: 'methods', version: null })
          assert.ok(JSON.stringify(current.content_json).includes('Research destination'))
        }
        assert.ok(!JSON.stringify(current.content_json).includes('研究 方法'))
        await read.click()
        const pointerDownload = page.waitForEvent('download')
        await page.getByRole('button', { name: 'Export saved HTML' }).click()
        const pointerHtml = await readFile(await (await pointerDownload).path(), 'utf8')
        assert.match(pointerHtml, /Referenced block · view in Rainver/)
        assert.doesNotMatch(pointerHtml, /研究 方法与结果|data-rainver-note-block/)
        await page.getByRole('button', { name: 'Edit', exact: true }).click()
        const hostUrl = page.url()
        const pagesBeforeNavigation = context.pages().length
        const markDocument = () => page.evaluate(() => {
          window.noteNavigationMarker = Math.random()
          return window.noteNavigationMarker
        })
        const navigationMarker = await markDocument()
        const noteLink = editor.getByRole('link', { name: personal ? destination.title + ' · Notes space' : destination.title, exact: true })
        const blockLink = editor.getByRole('link', { name: '研究 方法与结果' })
        const hoverCard = page.locator('[data-note-link-preview]')
        await openLinks(2)
        const linksPanel = page.getByRole('region', { name: 'Links', exact: true })
        assert.equal(await linksPanel.getByRole('link').count(), 2)
        if (personal) assert.deepEqual(await linksPanel.getByRole('link').evaluateAll(links => links.map(a => a.getAttribute('href'))),
          [sourcePath(destination), sourcePath(destination) + '#note-block-methods'])
        if (width >= 768) {
          await linksPanel.getByRole('link').first().hover()
          await hoverCard.getByRole('button', { name: 'Open beside' }).click()
          const beside = page.getByRole('complementary', { name: 'Source', exact: true })
          await beside.getByText(/Second body/).waitFor()
          await beside.getByRole('button', { name: 'Close panel' }).click()
        } else if (personal) await bar.getByRole('button', { name: 'Side panel', exact: true }).click()
        else await page.keyboard.press('Escape')
        await linksPanel.waitFor({ state: 'hidden' })
        await noteLink.hover()
        const grip = page.locator('[data-branch-handle] button')
        await grip.waitFor()
        const gripRect = await grip.boundingBox()
        const row = await noteLink.locator('xpath=ancestor::p').boundingBox()
        assert.ok(gripRect.x >= 0 && gripRect.x + gripRect.width <= row.x - 4)
        await page.mouse.move(0, 0)
        for (const link of [noteLink, blockLink]) {
          assert.equal(await link.evaluate(el => getComputedStyle(el).cursor), 'pointer')
        }
        if (process.env.NOTES_REFERENCE_SHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_REFERENCE_SHOTS}/links-${surface}-${width}.png` })
        }
        if (width < 768) await noteLink.tap()
        else {
          const notePreview = personal ? destination.plain_text : 'Second body'
          for (const [link, text] of [[noteLink, notePreview], [blockLink, '研究 方法与结果']]) {
            const focused = await page.evaluateHandle(() => document.activeElement)
            await link.hover()
            const rect = await link.boundingBox()
            for (let i = 0; i < 10; i++) {
              await page.mouse.move(rect.x + rect.width / 2 + i, rect.y + rect.height / 2)
              await page.waitForTimeout(45)
            }
            assert.ok(await hoverCard.isVisible(), 'Movement inside one link does not restart the hover delay')
            await hoverCard.getByText(text, { exact: true }).waitFor()
            assert.ok(await focused.evaluate(el => document.activeElement === el))
            const popup = await hoverCard.boundingBox()
            assert.ok(popup.x >= 0 && popup.x + popup.width <= width)
            const other = await (link === noteLink ? blockLink : noteLink).boundingBox()
            assert.ok(popup.x >= other.x + other.width || popup.x + popup.width <= other.x ||
              popup.y >= other.y + other.height || popup.y + popup.height <= other.y, 'Preview leaves the other link reachable')
            if (process.env.NOTES_REFERENCE_SHOTS) {
              const kind = link === noteLink ? 'note' : 'block'
              await page.screenshot({ path: `${process.env.NOTES_REFERENCE_SHOTS}/hover-${kind}-${surface}-${width}.png` })
            }
            await page.keyboard.press('Escape')
            await hoverCard.waitFor({ state: 'detached' })
          }
          await noteLink.hover()
          await hoverCard.getByText(notePreview, { exact: true }).waitFor()
          destination.can_read_content = false
          await page.evaluate(() => window.dispatchEvent(new Event('focus')))
          if (personal) {
            await editor.getByText('Block unavailable', { exact: true }).nth(1).waitFor()
            await hoverCard.waitFor({ state: 'detached' })
            assert.equal(await noteLink.count(), 0)
            assert.equal(await blockLink.count(), 0)
          } else await hoverCard.getByText('Note unavailable').waitFor()
          assert.equal(await hoverCard.getByText('Second body').count(), 0)
          destination.can_read_content = true
          if (personal) await page.evaluate(() => window.dispatchEvent(new Event('focus')))
          await noteLink.click()
        }
        await page.waitForURL(`**${prefix}/${destination.id}`)
        await editor.getByText('Second body', { exact: true }).waitFor()
        assert.equal(await title.inputValue(), destination.title)
        assert.equal(context.pages().length, pagesBeforeNavigation, 'The inline note link stays in the current tab')
        assert.equal(await page.evaluate(() => window.noteNavigationMarker), navigationMarker)
        await page.goto(hostUrl)
        const blockNavigationMarker = await markDocument()
        const openSource = editor.locator('[data-note-block-preview] a[href$="#note-block-methods"]')
        await openSource.click()
        await page.waitForURL(`**${prefix}/${destination.id}#note-block-methods`)
        await editor.locator('p.note-block-highlight').filter({ hasText: '研究 方法与结果' }).waitFor()
        if (personal) {
          const citingBlock = current.content_json.content[0].attrs.blockId
          assert.ok(citingBlock)
          assert.equal(await backlinks.getByRole('link', { name: current.title, exact: true }).getAttribute('href'),
            `${prefix}/${current.id}#note-block-${citingBlock}`)
        }
        if (process.env.NOTES_REFERENCE_SHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_REFERENCE_SHOTS}/jump-${surface}-${width}.png` })
        }
        assert.equal(context.pages().length, pagesBeforeNavigation, 'The block source link stays in the current tab')
        assert.equal(await page.evaluate(() => window.noteNavigationMarker), blockNavigationMarker)
        await page.goto(hostUrl)
        await noteLink.waitFor()
        await editor.evaluate(element => element.editor.commands.clearContent())
        await showsLinks(0)

        for (const trigger of ['/', '／', '、']) {
          await editor.fill('')
          await page.keyboard.insertText(trigger)
          await concept.waitFor()
          if (trigger === '/') {
            const options = page.getByRole('list', { name: 'Insert', exact: true }).getByRole('button')
            const rows = await options.evaluateAll(buttons => buttons.map(button => {
              const { top, bottom, left, right } = button.getBoundingClientRect()
              const label = document.createRange()
              label.selectNodeContents(button.querySelector('span'))
              return { top, bottom, left, right, text: label.getBoundingClientRect().left }
            }))
            assert.equal(rows.length, 22)
            for (const [i, row] of rows.entries()) {
              assert.ok(!i || row.top >= rows[i - 1].bottom, 'Each command has its own row')
              assert.equal(row.left, rows[0].left)
              assert.equal(row.right, rows[0].right)
              assert.equal(row.text, rows[0].text)
              if (width < 768) assert.ok(row.bottom - row.top >= 44)
            }
            await page.keyboard.press('ArrowDown')
            assert.ok(await options.nth(1).evaluate(el => el === document.activeElement))
            await page.keyboard.press('ArrowUp')
            await page.keyboard.press('ArrowUp')
            assert.ok(await options.last().evaluate(el => el === document.activeElement))
            await page.keyboard.press('ArrowDown')
            assert.ok(await options.first().evaluate(el => el === document.activeElement))
            await editor.focus()
          }
          await editor.dispatchEvent('compositionstart', { data: '' })
          await concept.waitFor({ state: 'hidden' })
          for (const key of ['Enter', 'Escape']) {
            assert.equal(await imeKey(key), true, `IME ${key} remains available for ${trigger}`)
          }
          assert.equal(await editor.locator('h2').count(), 0)
          await editor.dispatchEvent('compositionend', { data: '' })
          await concept.waitFor()
          await editor.press('Escape')
          await concept.waitFor({ state: 'hidden' })
          assert.equal((await editor.innerText()).trimEnd(), trigger)
        }
        await editor.fill('已有文字、')
        assert.equal(await concept.count(), 0)
        await editor.fill('/research')
        await page.getByRole('button', { name: 'Research template' }).waitFor()
        await page.keyboard.press('ArrowDown')
        await page.keyboard.press('Enter')
        await editor.getByRole('heading', { name: 'Research question' }).waitFor()
        if (width < 768) await insert.tap(); else await insert.click()
        await page.getByRole('button', { name: 'Meeting template' }).waitFor()
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-insert-${width}.png` })
        }
        await page.getByRole('button', { name: 'Meeting template' }).click()
        await editor.getByRole('heading', { name: 'Decisions' }).waitFor()

        const paste = formats => editor.evaluate((element, formats) => {
          const clipboardData = new DataTransfer()
          for (const [type, text] of Object.entries(formats)) clipboardData.setData(type, text)
          element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
        }, formats)
        const markdown = '## Pasted heading\n\n**Important**\n\n- First item'
        await page.evaluate(text => navigator.clipboard.writeText(text), markdown)
        await editor.press('Control+Shift+V')
        await editor.getByText('## Pasted heading', { exact: true }).waitFor()
        assert.equal(await editor.getByText('**Important**', { exact: true }).count(), 1)
        assert.equal(await editor.locator('strong').count(), 0)
        await editor.press('Control+V')
        await editor.getByRole('heading', { name: 'Pasted heading' }).waitFor()
        assert.equal(await editor.locator('strong').innerText(), 'Important')

        const sourceUrl = 'https://example.org/source'
        const webExcerpt = (url, html) => `Version:1.0\r\nSourceURL:${url}\r\n<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`
        const source = editor.getByRole('link', { name: sourceUrl })
        await paste({ 'text/html': `<meta property="og:url" content="${sourceUrl}"><blockquote cite="${sourceUrl}"><p>Unattributed excerpt</p></blockquote>` })
        await editor.getByText('Unattributed excerpt').waitFor()
        await paste({ 'text/html': webExcerpt('javascript:alert(1)', '<p>Invalid source excerpt</p>') })
        await editor.getByText('Invalid source excerpt').waitFor()
        assert.equal(await source.count(), 0)

        const ordinaryUrl = 'https://example.org/ordinary'
        await paste({ 'text/plain': ordinaryUrl, 'text/uri-list': ordinaryUrl, 'text/html': `<a href="${ordinaryUrl}">${ordinaryUrl}</a>` })
        assert.equal(await editor.getByRole('link', { name: ordinaryUrl }).count(), 1)
        await paste({ 'text/html': webExcerpt(sourceUrl, '<a href="https://example.org/target">Copied link</a>') })
        assert.equal(await editor.getByRole('link', { name: 'Copied link' }).count(), 1)
        assert.equal(await source.count(), 0)
        await paste({ 'text/plain': '```\nDrop target\n```' })
        const code = editor.locator('pre code').filter({ hasText: 'Drop target' })
        await code.scrollIntoViewIfNeeded()
        const droppedIntoCode = await code.evaluate(element => {
          const editor = element.closest('.tiptap').editor
          const dataTransfer = new DataTransfer()
          dataTransfer.setData('text/plain', ' drop content')
          const { x, y, height } = element.getBoundingClientRect()
          const coords = { left: x + 4, top: y + height / 2 }
          const target = editor.view.posAtCoords(coords)
          if (!target || !editor.state.doc.resolve(target.pos).parent.type.spec.code) return false
          element.dispatchEvent(new DragEvent('drop', {
            dataTransfer, clientX: coords.left, clientY: coords.top, bubbles: true, cancelable: true,
          }))
          return true
        })
        assert.equal(droppedIntoCode, true)
        await editor.locator('pre').filter({ hasText: 'drop content' }).waitFor()
        // Drive the cursor directly so the synthetic drop cannot keep it in
        // the code block when the follow-up paste event is dispatched.
        const outsideCode = await editor.evaluate(element => {
          element.editor.commands.setTextSelection(1)
          return !element.editor.state.selection.$from.parent.type.spec.code
        })
        assert.equal(outsideCode, true)
        await paste({ 'text/html': webExcerpt(sourceUrl, '<p>Web excerpt</p>') })
        assert.equal(await source.getAttribute('href'), sourceUrl)
        assert.doesNotMatch(await editor.innerText(), /Version:1\.0|SourceURL:/)

        const filler = Array.from({ length: 90 }, (_, index) => `Paragraph ${index + 1} for outline navigation.`)
        await paste({ 'text/plain': [...filler, '## Distant heading', ...filler.slice(0, 20)].join('\n\n') })
        const distant = editor.getByRole('heading', { name: 'Distant heading', exact: true })
        await distant.waitFor()
        const pane = page.locator('[data-note-scroll-pane]:visible')
        const contents = page.getByRole('navigation', { name: 'Contents' })
        const back = page.getByRole('button', { name: 'Back to previous position' })
        async function jumpFromScrolledPosition(heading) {
          await pane.evaluate(element => { element.scrollTop = 350 })
          // A pointer would first bring the button into view, which scrolls the note to where the strip ends on a phone.
          await outline.dispatchEvent('click')
          const previousTop = await pane.evaluate(element => {
            if (element.scrollHeight - element.clientHeight <= 700 || element.scrollTop <= 0) {
              throw new Error('Outline fixture must have a scrollable pane and a nonzero starting position')
            }
            return element.scrollTop
          })
          await contents.getByRole('button', { name: heading, exact: true }).click()
          const jumpedTop = await pane.evaluate(element => element.scrollTop)
          assert.ok(jumpedTop > previousTop + 500, `Outline must scroll from ${previousTop} to the distant heading, got ${jumpedTop}`)
          return previousTop
        }
        const editingTop = await jumpFromScrolledPosition('Distant heading')
        assert.ok(await distant.evaluate(element => document.activeElement === element.closest('[contenteditable]')
          && element.contains(getSelection().anchorNode) && getSelection().isCollapsed && getSelection().anchorOffset === 0))
        await page.keyboard.insertText('Edited ')
        const editedHeading = editor.getByRole('heading', { name: 'Edited Distant heading', exact: true })
        await editedHeading.waitFor()
        await back.click()
        assert.equal(await pane.evaluate(element => element.scrollTop), editingTop)

        await read.click()
        assert.equal(await editor.getAttribute('contenteditable'), 'false')
        assert.equal(await insert.count(), 0)
        await page.locator('[data-notes-workspace]').getByText('Saved', { exact: true }).filter({ visible: true }).waitFor()
        const exportButton = page.getByRole('button', { name: 'Export saved HTML' })
        const downloadEvent = page.waitForEvent('download')
        await exportButton.click()
        const download = await downloadEvent
        assert.ok(download.suggestedFilename().endsWith('.html'))
        const manuscript = await context.newPage()
        await manuscript.setContent(await readFile(await download.path(), 'utf8'))
        assert.equal(await manuscript.locator('h1').first().textContent(), current.title)
        await manuscript.getByRole('heading', { name: 'Edited Distant heading', exact: true }).waitFor()
        assert.equal(await manuscript.getByRole('link', { name: sourceUrl }).getAttribute('href'), sourceUrl)
        assert.equal(await manuscript.locator('button, input, script, [contenteditable]').count(), 0)
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-export-entry-${width}.png` })
          await manuscript.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-manuscript-${width}.png` })
        }
        await manuscript.close()
        current.can_read_content = false
        const unexpected = []
        const recordDownload = item => unexpected.push(item)
        page.on('download', recordDownload)
        await exportButton.click()
        await page.getByText('Could not export the saved note.').waitFor()
        assert.deepEqual(unexpected, [])
        page.off('download', recordDownload)
        current.can_read_content = true
        await editedHeading.evaluate(element => {
          const range = document.createRange()
          range.selectNodeContents(element)
          const selection = window.getSelection()
          selection.removeAllRanges()
          selection.addRange(range)
        })
        const promote = page.getByRole('button', { name: 'Promote to knowledge', includeHidden: true })
        await promote.waitFor()
        await page.getByRole('button', { name: 'Compile notes', exact: true }).click()
        const compilation = page.getByRole('dialog', { name: 'Compile notes' })
        const manuscriptTitle = compilation.getByLabel('Manuscript title')
        await manuscriptTitle.evaluate(input => { input.focus(); input.select() })
        await promote.waitFor({ state: 'detached' })
        await manuscriptTitle.fill('Research notebook')
        await compilation.getByRole('button', { name: destination.title, exact: true }).click()
        await compilation.getByRole('button', { name: current.title, exact: true }).click()
        const compile = compilation.getByRole('button', { name: 'Export HTML (2 chapters)', exact: true })
        assert.deepEqual(await compilation.getByRole('button', { pressed: true }).locator('span:last-child').allTextContents(), [destination.title, current.title])
        current.can_read_content = false
        page.on('download', recordDownload)
        await compile.click()
        await compilation.getByRole('alert').filter({ hasText: current.title }).waitFor()
        assert.deepEqual(unexpected, [])
        page.off('download', recordDownload)
        current.can_read_content = true
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-compile-retry-${width}.png` })
        }
        const volumeDownload = page.waitForEvent('download')
        await compile.click()
        const volume = await volumeDownload
        assert.equal(volume.suggestedFilename(), 'Research notebook.html')
        const book = await context.newPage()
        await book.setContent(await readFile(await volume.path(), 'utf8'))
        assert.deepEqual(await book.locator('nav a').allTextContents(), [destination.title, current.title])
        assert.deepEqual(await book.locator('section > h2:first-child').allTextContents(), [destination.title, current.title])
        assert.match(await book.locator('section').first().innerText(), /Second body/)
        assert.doesNotMatch(await book.locator('body').innerText(), /Outside body/)
        if (process.env.NOTES_SCREENSHOTS) {
          await book.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-volume-${width}.png` })
        }
        await book.getByRole('link', { name: current.title, exact: true }).click()
        assert.equal(await book.evaluate(() => location.hash), '#chapter-2')
        assert.ok((await book.pdf({ format: 'A4' })).subarray(0, 5).equals(Buffer.from('%PDF-')))
        await book.close()
        const readingTop = await jumpFromScrolledPosition('Edited Distant heading')
        assert.ok(await editedHeading.evaluate(element => document.activeElement === element))
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-reading-${width}.png` })
        }
        await back.click()
        assert.equal(await pane.evaluate(element => element.scrollTop), readingTop)
        await page.getByRole('button', { name: 'Edit', exact: true }).click()
        assert.equal(await editor.getAttribute('contenteditable'), 'true')
        assert.equal(await source.count(), 1)
        assert.match(JSON.stringify(current.content_json), /https:\/\/example\.org\/source/)
        if (process.env.NOTES_SCREENSHOTS) {
          await page.evaluate(() => {
            localStorage.setItem('rainver:locale', 'zh-CN')
            localStorage.setItem('rainver:theme', 'light')
          })
          await page.reload()
          await page.getByRole('button', { name: '插入', exact: true }).click()
          await page.getByRole('button', { name: '会议模板', exact: true }).waitFor()
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-insert-zh-${width}.png` })
          await page.getByRole('button', { name: '阅读', exact: true }).click()
          await page.getByRole('button', { name: '导出已保存的 HTML' }).waitFor()
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-export-zh-${width}.png` })
          await page.getByRole('button', { name: '合订笔记', exact: true }).click()
          const dialog = page.getByRole('dialog', { name: '合订笔记' })
          for (const name of [destination.title, current.title]) await dialog.getByRole('button', { name, exact: true }).click()
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-compile-zh-${width}.png` })
        }
        if (width === 1440) {
          await page.evaluate(() => localStorage.setItem('rainver:locale', 'en'))
          const content = Array.from({ length: 40 }, (_, i) => ({
            type: 'paragraph', attrs: { blockId: 'line-' + i },
            content: [{ type: 'text', text: 'Writing line ' + i }],
          }))
          content[26].content = [{ type: 'text', text: 'Check source',
            marks: [{ type: 'link', attrs: { href: prefix + '/' + destination.id, target: '_self' } }] }]
          current.content_json = { type: 'doc', content }
          await page.goto(noteUrl(current.id))
          await page.reload()
          const line = editor.getByText('Writing line 28', { exact: true })
          await line.waitFor()
          for (const w of [1023, 1024, 1279, 1280, 1535, 1536]) {
            await page.setViewportSize({ width: w, height: 900 })
            assert.ok((await editor.boundingBox()).width >= 560, 'Keep a writing column at ' + w)
          }
          await line.evaluate(el => el.scrollIntoView({ block: 'center' }))
          await line.click()
          await page.keyboard.press('End')
          const check = editor.getByText('Check source', { exact: true })
          await check.hover()
          if (personal) {
            // Same-Space authored links still use a scoped detail read, unlike inline pointers.
            await hoverCard.getByText('Second body', { exact: true }).waitFor()
            destination.can_read_content = false
            await page.evaluate(() => window.dispatchEvent(new Event('focus')))
            await hoverCard.getByText('Note unavailable').waitFor()
            assert.equal(await hoverCard.getByText('Second body').count(), 0)
            destination.can_read_content = true
            await page.evaluate(() => window.dispatchEvent(new Event('focus')))
            await hoverCard.getByText('Second body', { exact: true }).waitFor()
          }
          await hoverCard.getByRole('button', { name: 'Open beside' }).click()
          const beside = page.getByRole('complementary', { name: 'Source', exact: true })
          await beside.getByText(/Second body/).waitFor()
          await beside.getByRole('button', { name: 'Close panel' }).click()
          await line.click()
          await page.keyboard.press('End')
          for (const via of ['back', 'tab']) {
            await check.click()
            await editor.getByText('Second body', { exact: true }).waitFor()
            if (via === 'back') await page.goBack()
            else await page.getByRole('tab', { name: current.title, exact: true }).click()
            await page.waitForFunction(() => document.activeElement?.isContentEditable &&
              getSelection()?.anchorNode?.textContent === 'Writing line 28')
            const box = await line.boundingBox()
            assert.ok(box.y > 150 && box.y < 800)
          }
          await page.keyboard.insertText(' verified')
          await editor.getByText('Writing line 28 verified', { exact: true }).waitFor()
          await page.keyboard.press('Control+End')
          await page.keyboard.press('Enter')
          await page.keyboard.insertText('/')
          await concept.waitFor()
          const menu = await page.locator('[data-caret-menu]').boundingBox()
          const cursor = await editor.evaluate(el => el.editor.view.coordsAtPos(el.editor.state.selection.head))
          assert.ok(Math.min(Math.abs(cursor.top - menu.y - menu.height), Math.abs(menu.y - cursor.bottom)) < 15)

          if (surface === 'project') {
            const saved = page.locator('[data-notes-workspace]').getByText('Saved', { exact: true }).filter({ visible: true })
            await page.keyboard.press('Escape')
            await page.keyboard.press('Control+s')
            await saved.waitFor()
            // Two notes can start with identical document JSON. Saving a change
            // in the first must not carry its body into a rename of the second.
            for (const item of [current, destination]) {
              item.plain_text = 'Shared starting text'
              item.content_json = doc(item.plain_text)
            }
            await page.goto(noteUrl(current.id))
            await editor.getByText('Shared starting text', { exact: true }).waitFor()
            await editor.fill('First note only')
            await page.keyboard.press('Control+s')
            await saved.waitFor()
            assert.equal(current.content_json.content[0].content[0].text, 'First note only')
            await search.fill('Research')
            await match.click()
            await page.waitForURL(noteUrl(destination.id))
            await page.waitForFunction(name => document.querySelector('[aria-label="Note title"]')?.value === name, destination.title)
            await title.fill('Renamed second note')
            await page.keyboard.press('Control+s')
            await saved.waitFor()
            assert.equal(destination.title, 'Renamed second note')
            assert.equal(destination.content_json.content[0].content[0].text, 'Shared starting text')
            await page.reload()
            await editor.waitFor()
            assert.equal(await editor.innerText(), 'Shared starting text')
          }
        }
        assert.deepEqual(errors, [])
      } catch (error) {
        console.error(error, page.url(), (await page.locator('body').innerText()).slice(-2200))
        throw error
      } finally {
        await context.close()
      }
    })
  }
}

for (const width of [1440, 390]) {
  test(`Notes block references (${width}px)`, { timeout: 60_000 }, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 960 }, hasTouch: width < 768,
      serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'],
    })
    const page = await context.newPage()
    await page.addInitScript(() => localStorage.setItem('rainver:note-toolbar', 'shown'))
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const source = note('embed-source', 'Source note', 'Current source block', 'inbox')
    let destination = note('embed-destination', 'Destination note', 'Destination body', 'inbox')
    let otherDestination = { ...note(destination.id, 'Other Space note', 'Other Space body', 'inbox'), space_id: 'other-space' }
    const prefix = `/spaces/${space}/knowledge/notes`
    const savedDocs = []
    const reads = []
    let account = 'owner'
    let withdrawn = false
    let liveText = 'Current source block'
    let holdLiveRead
    let unavailable = false
    await page.route('**/api/v1/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname.replace('/api/v1', '')
      let data
      switch (path) {
        case '/me':
          data = { id: account, name: account, default_space_id: space, instance_role: 'admin', is_instance_admin: true }
          break
        case '/me/spaces':
          data = [
            { id: space, name: 'Notes space', type: 'personal', role: 'owner' },
            { id: 'other-space', name: 'Other space', type: 'team', role: 'owner' },
          ]
          break
        case '/me/plugins/effective':
          data = { spaces: [] }
          break
        case '/notes/collections':
          data = folders
          break
        case '/knowledge/notes':
          data = paged([source, destination])
          break
        case '/knowledge/notes/embed-source':
          data = { ...source, content_json: doc(liveText), plain_text: liveText }
          break
        case '/knowledge/notes/embed-destination':
          data = route.request().headers()['x-rainver-space-id'] === space
            ? destination : otherDestination
          break
        case '/knowledge/notes/embed-source/block-reference': {
          const version = url.searchParams.get('version')
          const headers = route.request().headers()
          const etag = `"${version ?? liveText}"`
          reads.push([headers['x-rainver-space-id'], url.searchParams.get('block_id'), version, headers['if-none-match']])
          if (!version && holdLiveRead) await holdLiveRead
          if (unavailable) return route.fulfill({ status: 503, json: { detail: 'Read unavailable' } })
          if (withdrawn || account !== 'owner') return route.fulfill({ status: 404, json: { detail: 'Note block unavailable' } })
          if (headers['if-none-match'] === etag) return route.fulfill({ status: 304, headers: { etag } })
          return route.fulfill({ headers: { etag }, json: {
            version: Number(version ?? 2), content_json: doc(version ? 'Historical source block' : liveText),
          } })
        }
        case '/actions/knowledge.note.update': {
          const { changes } = route.request().postDataJSON()
          if (route.request().headers()['x-rainver-space-id'] !== space) {
            otherDestination = { ...otherDestination, ...changes, version: otherDestination.version + 1 }
            data = { status: 'succeeded', data: { id: otherDestination.id, space_id: 'other-space', version: otherDestination.version } }
            break
          }
          savedDocs.push(changes.content_json)
          destination = { ...destination, ...changes, version: destination.version + 1 }
          data = { status: 'succeeded', data: { id: destination.id, space_id: space, version: destination.version } }
          break
        }
        case '/knowledge/notes/embed-source/block-backlinks':
        case '/knowledge/notes/embed-destination/block-backlinks':
        case '/knowledge/notes/embed-source/links':
        case '/knowledge/notes/embed-destination/links':
        case '/knowledge/notes/embed-source/backlinks':
        case '/knowledge/notes/embed-destination/backlinks':
        case '/knowledge/notes/embed-source/shares':
        case '/knowledge/notes/embed-destination/shares':
        case '/focus-areas':
        case '/providers/usable':
          data = []
          break
        case '/projects':
        case '/rooms/pending-approvals':
          data = paged([])
          break
        case '/me/agent-attention/snapshot':
          data = { type: 'attention.snapshot', seq: 1, version: 'note', unread_count: 0, page: paged([]), notices: [] }
          break
        case '/me/agent-attention/stream':
          return route.fulfill({ status: 503, body: '' })
        default:
          return route.fulfill({ status: 404, json: { detail: 'Unavailable in fixture' } })
      }
      return route.fulfill({ json: data })
    })

    const insert = page.getByRole('button', { name: 'Embed note block', exact: true })
    const previews = page.locator('[data-note-block-preview]:visible')
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
    const open = id => page.goto(`${baseUrl}${prefix}/${id}`)
    const editor = () => page.locator('.rich-text-editor-surface:visible')
    const versionError = 'Enter a whole version number from 1 to 2147483647.'
    async function embed(link, version, invalid = false) {
      await insert.click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox', { name: 'Block link' }).fill(link)
      if (version) await dialog.getByRole('textbox', { name: 'Override version (optional)' }).fill(version)
      await dialog.getByRole('button', { name: 'Embed note block' }).click()
      if (invalid) {
        await dialog.getByRole('alert').getByText(versionError).waitFor()
        assert.equal(await dialog.getByRole('textbox', { name: 'Override version (optional)' }).getAttribute('aria-invalid'), 'true')
        await page.keyboard.press('Escape')
      }
      await dialog.waitFor({ state: 'hidden' })
    }

    try {
      await page.clock.install()
      await open(source.id)
      await editor().getByText('Current source block', { exact: true }).click()
      await page.getByRole('button', { name: 'Copy block link', exact: true }).click()
      const liveLink = await clipboard()
      assert.equal(new URL(liveLink).hash, '#note-block-first')
      await page.getByRole('button', { name: 'Copy block version link' }).click()
      const pinnedLink = await clipboard()
      assert.equal(new URL(pinnedLink).hash, '#note-version-1-block-first')

      await open(destination.id)
      await editor().getByText('Destination body', { exact: true }).click()
      for (const version of ['0', '1.5', '2147483648', 'not a version']) await embed(liveLink, version, true)
      await embed(liveLink)
      await previews.getByText('Current source block', { exact: true }).waitFor()
      if (width < 768) await embed(liveLink, '1')
      else await embed(pinnedLink)
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-note-block-preview]')).filter(el => el.getClientRects().length).length === 2)
      await page.getByRole('button', { name: 'Read', exact: true }).click()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      await page.locator('[data-notes-workspace]').getByText('Saved', { exact: true }).filter({ visible: true }).waitFor()
      await page.reload()
      await previews.getByText('Current source block', { exact: true }).waitFor()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      const embeds = savedDocs.at(-1).content.filter(node => node.type === 'noteBlockReference')
      assert.deepEqual(embeds.map(node => node.attrs.version).sort(), [1, null])
      assert.equal(new Set(embeds.map(node => node.attrs.blockId)).size, 2)
      for (const embed of embeds) {
        assert.deepEqual(Object.keys(embed.attrs).sort(), ['blockId', 'noteId', 'sourceBlockId', 'version'])
        assert.equal(embed.attrs.sourceBlockId, 'first')
        assert.equal(embed.attrs.noteId, source.id)
        assert.equal(embed.content, undefined)
      }

      await editor().press('Control+a')
      await editor().press('Control+c')
      const copiedHtml = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read()
        return (await item.getType('text/html')).text()
      })
      assert.match(copiedHtml, /data-rainver-note-block/)
      assert.ok(copiedHtml.includes(pinnedLink) && copiedHtml.includes(liveLink))
      assert.doesNotMatch(copiedHtml, /Current source block|Historical source block/)
      assert.doesNotMatch(await clipboard(), /Current source block|Historical source block/)

      await editor().press('Control+x')
      await previews.first().waitFor({ state: 'detached' })
      await editor().press('Control+v')
      await previews.getByText('Current source block', { exact: true }).waitFor()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      await page.locator('[data-notes-workspace]').getByText('Saved', { exact: true }).filter({ visible: true }).waitFor()
      const pasted = savedDocs.at(-1).content.filter(node => node.type === 'noteBlockReference')
      assert.deepEqual(pasted.map(({ attrs: { noteId, sourceBlockId, version } }) => ({ noteId, sourceBlockId, version })),
        embeds.map(({ attrs: { noteId, sourceBlockId, version } }) => ({ noteId, sourceBlockId, version })))
      assert.doesNotMatch(JSON.stringify(savedDocs.at(-1)), /Current source block|Historical source block/)

      let releaseLiveRead
      holdLiveRead = new Promise(resolve => { releaseLiveRead = resolve })
      const conditional = page.waitForRequest(request => request.url().includes('block-reference?block_id=first')
        && !request.url().includes('version=') && request.headers()['if-none-match'])
      try {
        await page.clock.fastForward(15_100)
        await conditional
        assert.equal(await previews.getByText('Current source block', { exact: true }).count(), 1)
        assert.equal(await previews.getByText('Loading block…').count(), 0)
      } finally {
        holdLiveRead = undefined
        releaseLiveRead()
      }

      const shotDir = process.env.NOTES_REFERENCE_SHOTS
      if (shotDir) await page.screenshot({ path: `${shotDir}/notes-embeds-${width}.png` })
      await previews.getByRole('link', { name: 'Historical source block' }).click()
      await page.waitForURL(`**/${source.id}#note-version-1-block-first`)
      await page.waitForFunction(() => document.querySelector('[aria-label="Note title"]')?.value === 'Source note')
      await previews.getByText('Version 1', { exact: true }).waitFor()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      if (shotDir) await page.screenshot({ path: `${shotDir}/notes-pinned-source-${width}.png` })

      await open(`${source.id}#note-version-2147483648-block-first`)
      await page.getByRole('alert').getByText(versionError).waitFor()
      assert.equal(await previews.count(), 0)
      await open(destination.id)
      await previews.getByText('Current source block', { exact: true }).waitFor()
      liveText = 'Updated live block'
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await previews.getByText('Updated live block', { exact: true }).waitFor()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      // Navigation can leave the pointer over the pinned link. A stationary
      // pointer must not trigger a popup over the neighbouring live link.
      await page.clock.fastForward(400)
      assert.equal(await page.locator('[data-note-link-preview]').count(), 0)
      await previews.getByRole('link', { name: 'Updated live block' }).click()
      await page.waitForURL(`**/${source.id}#note-block-first`)
      await editor().locator('.note-block-highlight').getByText('Updated live block', { exact: true }).waitFor()
      await open(destination.id)
      await previews.getByText('Updated live block', { exact: true }).waitFor()
      withdrawn = true
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await previews.getByText('Block unavailable', { exact: true }).nth(1).waitFor()
      assert.equal(await previews.getByRole('link').count(), 0)
      withdrawn = false
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await previews.getByText('Updated live block', { exact: true }).waitFor()
      unavailable = true
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await previews.getByText('Block unavailable', { exact: true }).nth(1).waitFor()
      unavailable = false

      await page.evaluate(id => {
        history.pushState(null, '', `/spaces/other-space/knowledge/notes/${id}`)
        dispatchEvent(new PopStateEvent('popstate'))
      }, destination.id)
      await editor().getByText('Other Space body', { exact: true }).waitFor()
      assert.equal(await previews.count(), 0)
      const beforeCrossSpace = reads.length
      await editor().getByText('Other Space body', { exact: true }).click()
      await editor().press('Control+v')
      await editor().getByText('Destination body', { exact: true }).waitFor()
      assert.equal(await previews.count(), 0)
      assert.equal(reads.length, beforeCrossSpace)

      account = 'reader'
      await open(destination.id)
      await previews.getByText('Block unavailable', { exact: true }).nth(1).waitFor()
      assert.equal(await previews.getByRole('link').count(), 0)
      assert.ok(reads.every(([scope, block]) => scope === space && block === 'first'))
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  })
}

for (const width of [1280, 390]) {
  test(`Unified Notes uses source authority and private organization (${width}px)`, { timeout: 40_000 }, async () => {
    const mobile = width === 390
    const context = await browser.newContext({ viewport: { width, height: 844 }, serviceWorkers: 'block', hasTouch: mobile, permissions: ['clipboard-read', 'clipboard-write'] })
    const page = await context.newPage()
    page.setDefaultTimeout(6500)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.addInitScript(phone => {
      localStorage.setItem('rainver:locale', phone ? 'zh-CN' : 'en')
      localStorage.setItem('rainver:theme', phone ? 'light' : 'dark')
      localStorage.setItem('rainver:note-toolbar', 'shown')
      localStorage.setItem('rainver:note-stars:writer', '["team-note"]')
    }, mobile)
    const shot = async label => {
      const output = process.env.NOTES_WORKBENCH_SHOTS
      if (output) await page.screenshot({ animations: 'disabled', path: `${output}/notes-${label}-${width}.png` })
    }
    const team = 'team'
    const teamProject = { ...project, space_id: team, pinned: false, hidden: false, collapsed: false, shortcut: false }
    const original = { ...note('team-note', 'Design notebook', 'Working notes', 'project-root'), space_id: team, primary_project_id: teamProject.id }
    original.content_json.content.push(...Array.from({ length: 36 }, (_, i) => ({
      type: 'paragraph', attrs: { blockId: `work-${i}` }, content: [{ type: 'text', text: `Work line ${i}` }],
    })))
    const documents = new Map([[original.id, original], ['idea', note('idea', 'Idea pool', 'Local ideas', 'inbox')]])
    const pointers = [null, 1].flatMap(version => [null, 'first'].map(sourceBlockId => ({
      type: 'notePointer', attrs: { spaceId: team, noteId: original.id, version, sourceBlockId },
    })))
    documents.get('idea').content_json.content.push({ type: 'paragraph', content: pointers })
    let fullGraphs = 0, validations = 0, readOnly = false, citationError = false
    const favorites = new Map()
    const links = new Set()
    const spaces = [
      { id: space, name: 'Personal', type: 'personal', role: 'owner' },
      { id: team, name: 'Rainver', type: 'team', role: 'member' },
    ]
    const readHeaders = []
    const teamReads = []
    const teamFolder = { ...collection('team-folder', 'Team drafts'), space_id: team }
    const projectRoot = { ...collection('project-root', 'Team notebook'), space_id: team, project_id: teamProject.id, system_role: 'project' }
    const secondRoot = { ...projectRoot, id: 'second', name: 'Other project', project_id: 'other' }
    const mutations = []
    let revoked = false

    await page.route('**/api/v1/**', async route => {
      const method = route.request().method()
      const { pathname, searchParams } = new URL(route.request().url())
      const path = pathname.slice('/api/v1'.length)
      const header = route.request().headers()['x-rainver-space-id']
      if (path.startsWith('/knowledge/notes/team-note')) teamReads.push(path)
      let data
      if (path === '/me') data = { id: 'writer', name: 'Rain', default_space_id: space }
      else if (path === '/me/spaces') data = spaces
      else if (path === '/me/notes/organizer' && method === 'GET') data = {
        personal_space_id: space, spaces, projects: revoked ? [] : [teamProject, { ...teamProject, id: 'other', name: 'Other project' }],
        inbox: collection('inbox', 'Inbox'), source_folders: [teamFolder],
        folders: [
          { ...collection('personal-folder', 'Collections'), project_id: null },
          ...(!revoked ? [projectRoot, secondRoot] : []),
        ],
      }
      else if (path === '/me/notes/graph') {
        if (searchParams.get('citations') !== 'only') fullGraphs++
        if (citationError) return route.fulfill({ status: 502, json: {} })
        const outgoing = searchParams.get('root') === 'idea' && !revoked ? pointers.map(({ attrs }) => ({
          id: original.id, title: original.title, space: 'Rainver',
          path: '/spaces/team/knowledge/notes/team-note' + (attrs.version ? '#note-version-1' : '') +
            (attrs.sourceBlockId ? (attrs.version ? '-block-first' : '#note-block-first') : ''),
        })) : []
        data = { incoming: [], outgoing }
      } else if (path === '/me/notes/preview') {
        if (revoked) return route.fulfill({ status: 404, json: {} })
        if (route.request().headers()['if-none-match'] === '"preview"') {
          validations++
          return route.fulfill({ status: 304 })
        }
        return route.fulfill({ headers: { ETag: '"preview"' }, json: { title: 'Private title', space: 'Rainver', text: 'Secret excerpt' } })
      }
      else if (path === '/notes/collections') data = header === team ? [teamFolder, projectRoot, secondRoot,
        { ...teamFolder, id: 'shelf', name: 'Projects', system_role: 'projects_root' },
        { ...teamFolder, id: 'hidden', name: 'Hidden', is_hidden: true },
        { ...teamFolder, id: 'below', name: 'Hidden shelf', system_role: 'projects_root', parent_id: 'hidden' }] :
        [collection('personal-folder', 'Collections'), { ...collection('hidden', 'Old'), is_hidden: true }]
      else if (path === '/actions/knowledge.note.placement.add') {
        const input = route.request().postDataJSON()
        mutations.push({ input, header })
        if (!input.share_with_project) return route.fulfill({ status: 409, json: { error: {
          code: 'operation_conflict', metadata: { code: 'note_cross_project_share_required' },
        } } })
        data = { status: 'succeeded', data: { id: original.id, space_id: team, version: 1 } }
      }
      else if (path === '/me/notes/organizer' && method === 'PATCH') {
        const input = route.request().postDataJSON()
        mutations.push({ input, header })
        if (input.kind === 'import_favorites') for (const id of input.ids) { if (!favorites.has(id)) favorites.set(id, true) }
        if (input.kind === 'favorite') favorites.set(input.note.id, input.enabled)
        if (input.kind === 'place') links.add(input.note.id)
        if (input.kind === 'remove') links.delete(input.note.id)
        if (input.kind === 'project') teamProject[input.field] = input.enabled
        data = { status: 'succeeded', data: { updated: true } }
      } else if (path === '/me/notes') {
        readHeaders.push(header)
        const query = searchParams.get('q')
        const source = searchParams.get('source')
        const status = searchParams.get('status') ?? 'active'
        data = { has_more: false, items: [...documents.values()].filter(item =>
          (!revoked || item.space_id !== team) && (!source || item.space_id === source) &&
          (!query || item.title.includes(query)) && (searchParams.has('lookup') || item.status === status) &&
          (!searchParams.has('starred') || searchParams.get('starred').split(',').includes(item.id)) &&
          (searchParams.get('view') !== 'favorites' || favorites.get(item.id)) &&
          (!searchParams.has('personal_folder') || links.has(item.id))).map(item => ({
          id: item.id, title: item.title, space_id: item.space_id, space_name: spaces.find(row => row.id === item.space_id).name,
          project_id: item.primary_project_id, updated_at: item.updated_at, status: item.status, restore_status: 'active',
          favorite: Boolean(favorites.get(item.id)), can_read_content: true, can_edit: item.space_id !== team || !readOnly, position: 10,
        })) }
      } else if (path === '/actions/knowledge.note.create') {
        const input = route.request().postDataJSON()
        mutations.push({ input, header })
        documents.set('new-note', note('new-note', 'New', 'Private text', 'inbox'))
        data = { status: 'succeeded', data: { id: 'new-note', space_id: space, version: 1 } }
      } else if (path === '/actions/knowledge.note.update') {
        const input = route.request().postDataJSON()
        mutations.push({ input, header })
        const item = documents.get(input.note_id)
        if (header !== item.space_id || (revoked && header === team)) return route.fulfill({ status: 404, json: {} })
        Object.assign(item, input.changes, { version: item.version + 1 })
        data = { status: 'succeeded', data: { id: item.id, space_id: header, version: item.version } }
      } else if (path === '/actions/knowledge.note.delete') {
        const input = route.request().postDataJSON()
        mutations.push({ input, header })
        const item = documents.get(input.note_id)
        if (header !== item.space_id || (revoked && header === team)) return route.fulfill({ status: 404, json: {} })
        item.status = 'deleted'
        data = { status: 'succeeded', data: { id: item.id, space_id: header, version: item.version } }
      } else if (path === '/knowledge/notes') data = paged([...documents.values()].filter(note => note.space_id === header && note.status === 'active'))
      else if (path.endsWith('/block-backlinks') || /\/(links|shares|backlinks)$/.test(path)) data = []
      else if (path.startsWith('/knowledge/notes/')) {
        data = documents.get(path.split('/').at(-1))
        if (!data || header !== data.space_id || (revoked && header === team)) return route.fulfill({ status: 404, json: {} })
        data = { ...data, current_user_can_edit: !readOnly }
      } else if (path === '/me/plugins/effective') data = { spaces: [] }
      else if (path === '/knowledge/summary') data = {
        notes: { active: 1, total: 1, archived: 0 }, wiki: { active: 0 }, sources: { total: 0 },
      }
      else if (path === '/knowledge/items' || path === '/knowledge/sources') data = paged([])
      else if (['/focus-areas', '/providers/usable'].includes(path)) data = []
      else return route.fulfill({ status: 404, json: {} })
      return route.fulfill({ json: data })
    })
    const entry = page.getByRole('button', { name: mobile ? '切换知识栏目' : 'Switch Knowledge section' })
    const browse = page.getByRole('button', { name: mobile ? '浏览' : 'Browse', exact: true })
    const title = page.getByRole('textbox', { name: mobile ? '笔记标题' : 'Note title', exact: true })
    const editor = page.locator('.rich-text-editor-surface:visible')
    const row = text => page.getByRole('region', { name: mobile ? '笔记搜索结果' : 'Note search results' }).getByRole('button', { name: new RegExp(`^${text}\\b(?! 的操作)`) })
    try {
      await page.goto(`${baseUrl}/spaces/${space}/knowledge/home`)
      await page.getByRole('button', { name: /^(Switch Space|切换空间)$/i }).waitFor()
      await page.getByText(mobile ? '继续工作' : 'Continue working', { exact: true }).waitFor()
      await entry.click()
      assert.equal(await page.getByRole('menuitem', { name: /^(My notes|我的笔记)$/ }).count(), 0)
      await shot('entry')
      await page.getByRole('menuitem', { name: mobile ? '笔记' : 'Notes', exact: true }).click()
      // One Space's address lists that Space only; the address without a Space lists all of them.
      const scope = name => page.getByRole('complementary', { name: mobile ? '浏览笔记' : 'Browse notes' }).getByRole('button', { name, exact: true })
      const places = page.getByRole('button', { name: mobile ? '返回文件夹' : 'Back to folders', exact: true })
      // On a phone the places come first, and the list is in one of them.
      const go = async name => { await places.or(scope(name)).filter({ visible: true }).first().waitFor(); if (await places.isVisible()) await places.click(); await scope(name).click() }
      if (mobile) await go('全部笔记')
      await row('Idea pool').waitFor()
      assert.equal(await row('Design notebook').count(), 0)
      await page.evaluate(() => sessionStorage.setItem('rainver:notes-tabs:workbench:writer', '["team/team-note"]'))
      teamReads.length = 0
      await page.goto(baseUrl + '/my-notes')
      await page.waitForURL(baseUrl + '/knowledge/notes')
      if (mobile) await go('全部笔记')
      await row('Design notebook').waitFor()
      await page.getByRole('button', { name: /^(Switch Space|切换空间)$/i }).waitFor()
      await go(mobile ? '收藏' : 'Favorites')
      await row('Design notebook').waitFor()
      await row('Idea pool').waitFor({ state: 'hidden' })
      assert.ok(mutations.some(entry => entry.input.kind === 'import_favorites' && !entry.header))
      await go(mobile ? '全部笔记' : 'All notes')
      await row('Idea pool').waitFor()
      assert.deepEqual(teamReads, [])
      assert.equal(await page.getByText('Team drafts').count(), 0)
      const dialog = page.getByRole('dialog')
      await page.getByRole('button', { name: mobile ? '更多笔记操作' : 'More note actions' }).click()
      await page.getByRole('menuitem', { name: mobile ? '管理来源文件夹' : 'Manage source folders' }).click()
      await dialog.getByRole('button', { name: mobile ? '按 Space 筛选' : 'Filter by Space' }).click()
      await page.getByRole('option', { name: 'Rainver' }).click()
      await dialog.locator('button[aria-haspopup="listbox"]').nth(1).click()
      await page.getByRole('option', { name: 'Team drafts' }).click()
      await dialog.getByRole('button', { name: mobile ? '隐藏文件夹' : 'Hide folder' }).waitFor()
      await dialog.locator('button[aria-haspopup="listbox"]').last().click()
      await page.getByRole('option', { name: 'Projects', exact: true }).waitFor()
      assert.equal(await page.getByRole('option', { name: /Hidden shelf/ }).count(), 0)
      await shot('source')
      await page.getByRole('option', { name: 'Projects', exact: true }).click()
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      if (!mobile) {
        await page.getByRole('button', { name: 'Actions for Design notebook' }).click()
        await page.getByRole('menuitem', { name: 'File original in source' }).click()
        await dialog.getByRole('button', { name: 'Folder name' }).click()
        await page.getByRole('option', { name: 'Other project' }).click()
        await dialog.getByRole('button', { name: 'File original in source' }).click()
        await dialog.getByText(/Sharing also grants/).waitFor()
        const attempts = () => mutations.filter(row => row.input.collection_id === 'second')
        assert.deepEqual(attempts().map(row => [row.header, row.input.share_with_project]), [[team, false]])
        await dialog.getByRole('button', { name: 'Share with this Project and file' }).click()
        await dialog.waitFor({ state: 'hidden' })
        assert.deepEqual(attempts().map(row => [row.header, row.input.share_with_project]), [[team, false], [team, true]])
      }
      if (mobile) {
        await page.getByRole('button', { name: 'Design notebook 的操作' }).click()
        await page.getByRole('menuitem', { name: '添加到个人文件夹' }).click()
        await page.getByRole('menuitem', { name: 'Collections', exact: true }).click()
      } else await row('Design notebook').dragTo(scope('Collections'))
      await go('Collections')
      await row('Design notebook').waitFor()
      assert.ok(links.has(original.id))
      assert.equal(original.placements[0].collection_id, 'project-root')
      await go(mobile ? '全部笔记' : 'All notes')
      await row('Design notebook').click()
      await page.waitForURL('**/spaces/team/knowledge/notes/team-note')
      const line = editor.getByText('Work line 25', { exact: true })
      await line.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await line.click()
      await page.keyboard.press('End')
      if (!mobile) {
        const before = await line.boundingBox()
        await row('Idea pool').click()
        await editor.getByText('Local ideas').waitFor()
        await page.getByRole('tab', { name: 'Design notebook', exact: true }).click()
        await editor.getByText('Work line 25', { exact: true }).waitFor()
        // The second open note brought the row of tabs with it.
        assert.ok(Math.abs((await line.boundingBox()).y - before.y) < 24 + (await page.getByRole('tablist').boundingBox()).height)
        await page.keyboard.insertText(' preserved')
        await editor.getByText('Work line 25 preserved', { exact: true }).waitFor()
      }
      const beforeBackground = teamReads.length
      await title.fill('Design revised')
      if (mobile) await browse.click()
      await row('Idea pool').click()
      await editor.getByText('Local ideas').waitFor()
      await page.waitForFunction(() => Array.from(document.querySelectorAll('[role="tab"]')).some(tab => tab.textContent.trim() === 'Design revised'))
      assert.equal(documents.get('team-note').title, 'Design revised')
      const save = mutations.find(entry => entry.input.note_id === 'team-note' && entry.input.changes?.title === 'Design revised')
      assert.equal(save.header, team)
      const previews = editor.locator('[data-note-block-preview] a')
      await previews.nth(3).waitFor()
      const validation = page.waitForResponse(response => response.url().includes('/me/notes/preview?') && response.status() === 304)
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await validation
      assert.ok(validations)
      if (!mobile) {
        const body = editor
        await body.press('Control+a')
        await body.press('Control+c')
        const html = await page.evaluate(async () => (await (await navigator.clipboard.read())[0].getType('text/html')).text())
        assert.equal(html.match(/data-note-pointer/g)?.length, 4)
        assert.doesNotMatch(html, /Private title|Secret excerpt/)
        await body.press('Control+x')
        await previews.first().waitFor({ state: 'detached' })
        await body.press('Control+v')
        await previews.nth(3).waitFor()
        await body.press('Control+s')
        await page.locator('[data-notes-workspace]').getByText('Saved', { exact: true }).filter({ visible: true }).waitFor()
        const pasted = documents.get('idea').content_json.content.flatMap(node => node.content ?? []).filter(node => node.type === 'notePointer')
        assert.deepEqual(pasted, pointers)
      }
      assert.equal(fullGraphs, 0)
      await shot('workbench')
      if (!mobile) {
        const chip = page.getByRole('button', { name: 'Side panel', exact: true })
        await chip.click()
        await page.getByRole('button', { name: 'Links 4', exact: true }).click()
        const panel = page.getByRole('region', { name: 'Links', exact: true })
        assert.equal(await panel.getByRole('link').count(), 4)
        citationError = true
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await panel.getByText('Could not load relations.').waitFor()
        await shot('retry')
        citationError = false
        await panel.getByRole('button', { name: 'Retry' }).click()
        await chip.click()
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      if (mobile) { await browse.click(); await shot('browse') }
      await page.getByRole('button', { name: mobile ? 'Design revised 的操作' : 'Actions for Design revised' }).click()
      await page.getByRole('menuitem', { name: mobile ? '将原笔记移入回收站' : 'Move original to trash' }).click()
      await page.getByRole('dialog').getByText(/Rainver/).waitFor()
      await page.getByRole('dialog').getByRole('button', { name: mobile ? '将原笔记移入回收站' : 'Move original to trash' }).click()
      await row('Design revised').waitFor({ state: 'hidden' })
      await go(mobile ? '回收站' : 'Trash')
      await row('Design revised').waitFor()
      revoked = true
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await row('Design revised').waitFor({ state: 'hidden' })
      await page.getByRole('tab', { name: 'Design revised', exact: true }).waitFor({ state: 'hidden' })
      assert.deepEqual(teamReads.slice(beforeBackground), [])
      assert.ok(readHeaders.length && readHeaders.every(header => header === undefined))
      await go('Collections')
      const filed = page.waitForResponse(response => response.url().endsWith('/me/notes/organizer') &&
        response.request().method() === 'PATCH' && response.request().postDataJSON()?.note?.id === 'new-note')
      await page.getByRole('button', { name: mobile ? '新建' : 'New', exact: true }).click()
      await page.waitForURL('**/spaces/notes-space/knowledge/notes/new-note')
      await filed
      assert.ok(links.has('new-note'))
      const created = mutations.find(entry => entry.input.visibility === 'private')
      assert.equal(created.header, space)
      assert.equal(created.input.collection_id, undefined)
      if (!mobile) {
        await editor.getByText('Private text', { exact: true }).waitFor()
        original.status = 'active'
        revoked = false
        await page.goBack()
        await editor.getByText('Local ideas').waitFor()
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await previews.first().waitFor()
        await previews.first().click()
        await editor.getByText('Work line 25 preserved').waitFor()
        await shot('regained')
        const before = mutations.length
        await editor.getByText('Working notes', { exact: true }).click()
        await page.keyboard.press('End')
        await page.keyboard.insertText(' unsaved')
        readOnly = true
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        await page.getByText(/Read-only server version/).waitFor()
        await editor.getByText('Working notes', { exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: 'Edit', exact: true }).count(), 0)
        await shot('readonly')
        readOnly = false
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        await editor.getByText('Working notes unsaved', { exact: true }).waitFor()
        assert.equal(mutations.length, before)
      }
      assert.deepEqual(errors, [])
    } catch (error) {
      console.log(page.url(), (await page.locator('body').innerText()).slice(-600))
      await shot('error')
      throw error
    } finally { await context.close() }
  })
}
