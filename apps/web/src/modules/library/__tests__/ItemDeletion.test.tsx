import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useCallback, useEffect, useState } from 'react'
import { toast, Toaster } from 'sonner'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ItemDeletion } from '@rainver/protocol'
import { setLocale } from '../../../i18n'
import { clearSessionResidue } from '../../../lib/sessionResidue'
import { DeleteItem, useRefreshAfterDeletion } from '../ItemDeletion'

type Item = { title: string; deletion: ItemDeletion | null; gone?: boolean }
type Command = { id: string; input: Record<string, unknown>; space: string | null; key: string | null }

/** What the server holds and was asked, and how it answers when it does not simply do it. */
let items: Record<string, Item>, commands: Command[], answer: (command: Command) => Response | Promise<Response> | undefined
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const done = (data: unknown) => json(200, { status: 'succeeded', data })
const refused = (status: number, code: string, metadata: object = {}) => json(status, { error: { code, domain: 'sources', message: code, metadata, retryable: false, request_id: 'r' } })
const trashed = (id: string) => ({ file_id: `file-${id}`, trashed: true, purge_after: '2026-07-31T00:00:00Z', kept: [] })

function List({ name }: { name: string }) {
  const [rows, setRows] = useState<[string, Item][]>([])
  const load = useCallback(async () => setRows(Object.entries(items).filter(([, item]) => !item.gone)), [])
  useEffect(() => { void load() }, [load])
  useRefreshAfterDeletion(load)
  return <ul aria-label={name}>{rows.map(([id, { title, deletion }]) => <li key={id}>{title}<DeleteItem id={id} title={title} spaceId="lab" deletion={deletion} /></li>)}</ul>
}
const shown = () => screen.queryAllByRole('listitem').filter(row => row.closest('ul')).map(row => row.firstChild!.textContent)
const user = userEvent.setup({ delay: null })
async function remove(title: string) {
  await user.click(await screen.findByRole('button', { name: `Delete ${title}` }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
}
/** By `fireEvent`: a press on a message captures the pointer, which jsdom cannot. */
const undo = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Undo' })) }

beforeEach(() => {
  setLocale('en')
  items = {
    paper: { title: 'Paper', deletion: { kind: 'file', project_name: null } },
    page: { title: 'Page', deletion: { kind: 'page', project_name: null } },
    delivered: { title: 'Delivered', deletion: null },
  }
  commands = []
  answer = () => undefined
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    const command = { id: url.replace('/api/v1/actions/', ''), input: JSON.parse(init.body as string), space: headers.get('X-Rainver-Space-Id'), key: headers.get('Idempotency-Key') }
    commands.push(command)
    const other = await answer(command)
    if (other) return other
    const id = command.input.source_item_id ?? (command.input.use as { id: string } | undefined)?.id ?? (command.input.file_id as string).replace('file-', '')
    items[id as string]!.gone = command.id.endsWith('.remove')
    return done(command.id === 'file.use.remove' ? trashed(id as string) : { id, space_id: 'lab' })
  }))
})
afterEach(() => { toast.dismiss(); vi.unstubAllGlobals() })

it('asks first, puts a PDF into the recycle bin and brings it back', async () => {
  render(<><List name="All" /><Toaster /></>)
  await user.click(await screen.findByRole('button', { name: 'Delete Paper' }))
  const dialog = screen.getByRole('dialog', { name: 'Delete “Paper”?' })
  expect(dialog).toHaveAccessibleDescription(/recycle bin with its annotations and comments.*30 days/)
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(commands).toEqual([])

  await remove('Paper')
  expect(await screen.findByText('“Paper” is in the recycle bin')).toBeInTheDocument()
  expect(commands).toEqual([{ id: 'file.use.remove', input: { use: { kind: 'source_item', id: 'paper' } }, space: 'lab', key: expect.any(String) }])
  await waitFor(() => expect(shown()).toEqual(['Page', 'Delivered']))

  await undo()
  expect(await screen.findByText('“Paper” is back')).toBeInTheDocument()
  expect(commands.at(-1)).toEqual({ id: 'file.restore', input: { file_id: 'file-paper' }, space: 'lab', key: expect.any(String) })
  await waitFor(() => expect(shown()).toEqual(['Paper', 'Page', 'Delivered']))
  await waitFor(() => expect(screen.queryByText('“Paper” is in the recycle bin')).not.toBeInTheDocument())
})

it('brings a saved page back into the list that is on screen by then', async () => {
  const { rerender } = render(<><List key="1" name="Articles" /><Toaster /></>)
  await user.click(await screen.findByRole('button', { name: 'Delete Page' }))
  expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/undo this right afterwards but not later/)
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
  await screen.findByText('“Page” was deleted')
  rerender(<><List key="2" name="All material" /><Toaster /></>)
  await waitFor(() => expect(shown()).toEqual(['Paper', 'Delivered']))
  await undo()
  await waitFor(() => expect(shown()).toEqual(['Paper', 'Page', 'Delivered']))
  expect(commands.map(({ id, input, space }) => [id, input, space])).toEqual([
    ['source.item.remove', { source_item_id: 'page' }, 'lab'], ['source.item.restore', { source_item_id: 'page' }, 'lab'],
  ])
})

it('can be undone again after a failure, as the same command, but not once something newer is in its place', async () => {
  render(<><List name="All" /><Toaster /></>)
  await remove('Page')
  answer = () => json(503, { detail: 'Try later' })
  await undo()
  expect(await screen.findByText('Try later')).toBeInTheDocument()
  answer = () => refused(409, 'operation_conflict', { code: 'file_restore_conflict' })
  await undo()
  expect(await screen.findByText('Something newer is in its place, so it cannot come back.')).toBeInTheDocument()
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument())
  const [, first, second] = commands
  expect(second).toEqual(first)
})

it('names the Project whose people lose it, and offers nothing the server does not', async () => {
  items.paper!.deletion = { kind: 'file', project_name: 'Thesis' }
  render(<List name="All" />)
  await user.click(await screen.findByRole('button', { name: 'Delete Paper' }))
  expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/^Everyone in “Thesis” loses it\. It goes to the recycle bin/)
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('button', { name: 'Delete Delivered' })).not.toBeInTheDocument()
})

it('says where a file is still shown, and what somebody else changed first', async () => {
  render(<><List name="All" /><Toaster /></>)
  answer = () => done({ ...trashed('paper'), trashed: false, purge_after: null, kept: [{ kind: 'project_document', label: 'Reading list' }] })
  await remove('Paper')
  expect(await screen.findByText('Taken away. Still shown in: Project document · Reading list')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  answer = () => refused(404, 'operation_not_found')
  items.page!.gone = true
  await remove('Page')
  expect(await screen.findByText('It changed in the meantime. The list is up to date again.')).toBeInTheDocument()
  await waitFor(() => expect(shown()).toEqual(['Paper', 'Delivered']))
})

it('leaves no word of what was deleted once the session is over', async () => {
  render(<><List name="All" /><Toaster /></>)
  await remove('Paper')
  await screen.findByText('“Paper” is in the recycle bin')
  let finish!: (response: Response) => void
  answer = () => new Promise(resolve => { finish = resolve })
  await remove('Page')
  await waitFor(() => expect(commands).toHaveLength(2))
  clearSessionResidue()
  finish(done({ id: 'page', space_id: 'lab' }))
  await waitFor(() => expect(screen.queryByText(/recycle bin/)).not.toBeInTheDocument())
  expect(screen.queryByText('“Page” was deleted')).not.toBeInTheDocument()
})
