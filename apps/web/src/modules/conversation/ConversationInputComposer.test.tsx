import { deferred } from '../projects/__tests__/deferred.test-support'
import { ConversationUserText } from './ConversationDraftEditor'
import { ConversationScope } from './ConversationScope'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sha256Utf8 } from '../project_files/draftController'
import * as React from 'react'
import type { ConversationInputMediaOut, RuntimePromptCapabilities } from '@rainver/protocol'
import { ConversationTextEditor } from './ConversationTextEditor'
import { ConversationComposer } from './ConversationComposer'
import { useConversationDraft } from './useConversationDraft'
import { ConversationInputPartsView } from './ConversationInputComposer'
import { conversationInputApi, projectFoldersApi } from '../../api/client'
import { ConversationInputPartsSchema, type ConversationInputPart } from '@rainver/protocol'

vi.mock('../../api/client', () => ({
  conversationInputApi: {
    uploadImage: vi.fn(),
    deletePendingImage: vi.fn().mockResolvedValue(null),
    imageBlob: vi.fn(),
    searchFiles: vi.fn(),
  },
  projectFoldersApi: {
    tree: vi.fn(),
    locations: vi.fn(),
    file: vi.fn(),
  },
}))

function Harness({ projectId, projectFolderId, sessionId, inputCapabilities, resetToken }: { resetToken?: number; projectId?: string; projectFolderId?: string; sessionId?: string; inputCapabilities?: RuntimePromptCapabilities }) {
  const [parts, setParts] = React.useState<ConversationInputPart[]>([])
  const [sent, setSent] = React.useState(0)
  const send = () => setSent(value => value + 1)
  return (
    <>
      <ConversationComposer submitForm
        editor={<ConversationTextEditor ariaLabel="Message" placeholder="Message" input="hello" onInputChange={() => undefined} disabled={false} inputParts={parts} onSend={send} />}
        inputResetToken={resetToken}
        sending={false}
        sendDisabled={false}
        onSend={send}
        inputParts={parts}
        onInputPartsChange={setParts}
        projectId={projectId}
        projectFolderId={projectFolderId}
        sessionId={sessionId}
        inputCapabilities={inputCapabilities}
      />
      <output data-testid="parts">{JSON.stringify(parts)}</output>
      <output data-testid="sent">{sent}</output>
    </>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(conversationInputApi.uploadImage).mockImplementation(async (file, onProgress) => {
    onProgress?.(100)
    return {
      media_id: 'media-1', filename: file.name, media_type: file.type as 'image/png',
      byte_size: file.size, sha256: 'a'.repeat(64), expires_at: new Date().toISOString(),
    } satisfies ConversationInputMediaOut
  })
  if (!URL.createObjectURL) Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:test' })
  if (!URL.revokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined })
})

function imageFile(name = 'diagram.png') {
  return new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' })
}

describe('shared conversation input composer', () => {
  it('keeps historical Skill chips but avoids duplicating references already in the message text', () => {
    const parts: ConversationInputPart[] = [{ kind: 'skill', skill_package_id: 'skill-1', package_hash: 'a'.repeat(64), display_name: 'Audit' }]
    const { rerender } = render(<ConversationInputPartsView parts={parts} />)
    expect(screen.getByText('/Audit')).toBeInTheDocument()
    rerender(<ConversationInputPartsView parts={parts} text="Please use /Audit here" />)
    expect(screen.queryByText('/Audit')).not.toBeInTheDocument()
  })

  it('uploads a pasted image, renders its thumbnail, and permits image-only send', async () => {
    render(<Harness />)
    const editor = screen.getByLabelText('Message')
    fireEvent.paste(editor, { clipboardData: { files: [imageFile()], types: ['Files'], getData: () => '' } })

    expect(conversationInputApi.uploadImage).toHaveBeenCalled()
    await waitFor(() => expect(JSON.parse(screen.getByTestId('parts').textContent ?? '[]')).toMatchObject([{ kind: 'image', media_id: 'media-1' }]))
    expect(screen.getByAltText('diagram.png')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(screen.getByTestId('sent')).toHaveTextContent('1')
  })

  it('restores a pasted draft image after leaving and removes it only on request', async () => {
    const destination = 'room:room-1:session-1'
    sessionStorage.clear()
    vi.mocked(conversationInputApi.imageBlob).mockResolvedValue(new Blob(['image'], { type: 'image/png' }))

    function DraftComposer() {
      const draft = useConversationDraft({
        destination,
        flushOnUnmount: true,
        initialValue: () => '',
        textOf: text => text,
        withText: (_current, text) => text,
      })
      return <ConversationComposer
        editor={<textarea aria-label="Message" value={draft.value} onChange={event => draft.setValue(event.target.value)} />}
        sending={false}
        sendDisabled={false}
        onSend={vi.fn()}
        inputParts={draft.parts}
        onInputPartsChange={draft.setParts}
      />
    }

    const first = render(<ConversationScope spaceId="source-b"><DraftComposer /></ConversationScope>)
    const editor = screen.getByLabelText('Message')
    fireEvent.change(editor, { target: { value: 'See the diagram' } })
    fireEvent.paste(editor, { clipboardData: { files: [imageFile()] } })
    await screen.findByRole('button', { name: 'Remove diagram.png' })
    first.unmount()
    expect(conversationInputApi.deletePendingImage).not.toHaveBeenCalled()

    const restored = render(<ConversationScope spaceId="source-b"><DraftComposer /></ConversationScope>)
    expect(await screen.findByAltText('diagram.png')).toBeInTheDocument()
    expect(screen.getByLabelText('Message')).toHaveValue('See the diagram')
    expect(conversationInputApi.uploadImage).toHaveBeenCalledTimes(1)
    expect(conversationInputApi.imageBlob).toHaveBeenCalledWith('media-1', expect.objectContaining({ spaceId: 'source-b' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove diagram.png' }))
    expect(conversationInputApi.deletePendingImage).toHaveBeenCalledWith('media-1', expect.objectContaining({ spaceId: 'source-b' }))
    restored.unmount()

    render(<ConversationScope spaceId="source-b"><DraftComposer /></ConversationScope>)
    await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('See the diagram'))
    expect(screen.queryByAltText('diagram.png')).not.toBeInTheDocument()
  })

  it('uploads only as many images from one drop as the cap leaves room for', async () => {
    vi.mocked(conversationInputApi.uploadImage).mockImplementation(() => new Promise(() => undefined))
    render(<Harness />)
    const files = Array.from({ length: 6 }, (_, index) => imageFile(`shot-${index}.png`))
    fireEvent.drop(screen.getByLabelText('Message'), { dataTransfer: { files } })
    await screen.findByRole('progressbar', { name: 'Uploading shot-0.png' })
    expect(conversationInputApi.uploadImage).toHaveBeenCalledTimes(4)
    // A second batch while the first is still uploading finds no slot left.
    fireEvent.drop(screen.getByLabelText('Message'), { dataTransfer: { files: [imageFile('late.png')] } })
    expect(conversationInputApi.uploadImage).toHaveBeenCalledTimes(4)
  })

  it('retries a failed image only after a slot opens and reserves it before another drop', async () => {
    const retry = deferred<ConversationInputMediaOut>()
    const receipt = (filename: string): ConversationInputMediaOut => ({
      media_id: `media-${filename}`, filename, media_type: 'image/png', byte_size: 4,
      sha256: 'a'.repeat(64), expires_at: '2030-01-01T00:00:00Z',
    })
    const upload = vi.mocked(conversationInputApi.uploadImage)
      .mockRejectedValueOnce(new Error('synthetic upload failure'))
      .mockImplementation(async file => receipt(file.name))
    render(<Harness />)
    const drop = (...names: string[]) => fireEvent.drop(screen.getByLabelText('Message'), {
      dataTransfer: { files: names.map(name => imageFile(name)) },
    })
    drop('retry.png')
    const retryButton = await screen.findByRole('button', { name: 'Retry upload' })
    drop('a.png', 'b.png', 'c.png', 'd.png')
    await screen.findByRole('button', { name: 'Preview d.png' })
    fireEvent.click(retryButton)
    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('You can attach up to 4 images.')
    expect(upload).toHaveBeenCalledTimes(5)

    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    upload.mockReturnValueOnce(retry.promise)
    act(() => {
      fireEvent.click(retryButton)
      drop('extra.png')
    })
    expect(upload.mock.calls.map(([file]) => file.name)).toEqual([
      'retry.png', 'a.png', 'b.png', 'c.png', 'd.png', 'retry.png',
    ])
    await act(async () => retry.resolve(receipt('retry.png')))
    const parts = ConversationInputPartsSchema.parse(JSON.parse(screen.getByTestId('parts').textContent!))
    expect(parts.map(part => part.kind === 'image' && part.filename)).toEqual(['b.png', 'c.png', 'd.png', 'retry.png'])
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('starts only one upload for repeated clicks on the same failed image', async () => {
    const pending = deferred<ConversationInputMediaOut>()
    const upload = vi.mocked(conversationInputApi.uploadImage)
      .mockRejectedValueOnce(new Error('synthetic upload failure'))
      .mockReturnValue(pending.promise)
    render(<Harness />)
    fireEvent.drop(screen.getByLabelText('Message'), { dataTransfer: { files: [imageFile()] } })
    const retry = await screen.findByRole('button', { name: 'Retry upload' })
    act(() => {
      fireEvent.click(retry)
      fireEvent.click(retry)
    })
    expect(upload).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('progressbar', { name: 'Uploading diagram.png' })).toBeInTheDocument()
  })

  it('accepts a dropped image and keeps send disabled while upload is unresolved', async () => {
    let finish!: (value: ConversationInputMediaOut) => void
    vi.mocked(conversationInputApi.uploadImage).mockImplementation((file, onProgress) => {
      onProgress?.(42)
      return new Promise(resolve => { finish = resolve as (value: ConversationInputMediaOut) => void })
    })
    render(<Harness />)
    const editor = screen.getByLabelText('Message')
    fireEvent.drop(editor, { dataTransfer: { files: [imageFile('drop.webp')] } })
    expect(await screen.findByRole('progressbar', { name: 'Uploading drop.webp' })).toHaveAttribute('value', '42')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    finish({ media_id: 'media-2', filename: 'drop.webp', media_type: 'image/webp', byte_size: 4, sha256: 'b'.repeat(64), expires_at: new Date().toISOString() })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
  })

  it('cancels an unresolved upload so a late response cannot reinsert it', async () => {
    let finish!: (value: ConversationInputMediaOut) => void
    vi.mocked(conversationInputApi.uploadImage).mockImplementation((file, onProgress) => {
      onProgress?.(42)
      return new Promise(resolve => { finish = resolve as (value: ConversationInputMediaOut) => void })
    })
    render(<Harness />)
    fireEvent.drop(screen.getByLabelText('Message'), { dataTransfer: { files: [imageFile('cancel.png')] } })
    const remove = await screen.findByRole('button', { name: 'Remove cancel.png' })
    fireEvent.click(remove)
    finish({ media_id: 'media-cancelled', filename: 'cancel.png', media_type: 'image/png', byte_size: 4, sha256: 'b'.repeat(64), expires_at: new Date().toISOString() })
    await waitFor(() => expect(conversationInputApi.deletePendingImage).toHaveBeenCalledWith('media-cancelled', expect.any(Object)))
    expect(JSON.parse(screen.getByTestId('parts').textContent ?? '[]')).toEqual([])
    expect(screen.getByTestId('sent')).toHaveTextContent('0')
  })

  it('blocks Enter while an image upload is unresolved', async () => {
    vi.mocked(conversationInputApi.uploadImage).mockImplementation(() => new Promise(() => undefined))
    render(<Harness />)
    const editor = screen.getByLabelText('Message')
    fireEvent.drop(editor, { dataTransfer: { files: [imageFile('enter.png')] } })
    await screen.findByRole('progressbar', { name: 'Uploading enter.png' })
    fireEvent.keyDown(editor, { key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false } })
    expect(screen.getByTestId('sent')).toHaveTextContent('0')
  })

  it('removes a completed image and deletes its pending media record', async () => {
    render(<Harness />)
    fireEvent.paste(screen.getByLabelText('Message'), { clipboardData: { files: [imageFile()], types: ['Files'], getData: () => '' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove diagram.png' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Remove diagram.png' }))
    await waitFor(() => expect(JSON.parse(screen.getByTestId('parts').textContent ?? '[]')).toEqual([]))
    expect(conversationInputApi.deletePendingImage).toHaveBeenCalledWith('media-1', expect.any(Object))
  })

  it('explains an image capability mismatch and blocks send without dropping the image', async () => {
    render(<Harness inputCapabilities={{ image: false, embedded_context: null, resource_link: null }} />)
    fireEvent.paste(screen.getByLabelText('Message'), { clipboardData: { files: [imageFile()], types: ['Files'], getData: () => '' } })
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/not supported/))
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(JSON.parse(screen.getByTestId('parts').textContent ?? '[]')).toHaveLength(1)
  })

  it('opens a nested directory and follows its returned offset to reference a file', async () => {
    vi.mocked(projectFoldersApi.tree).mockImplementation(async (_project, _folder, path, offset) => {
      if (path === '.') return { name: 'source', path, type: 'dir', children: [{ name: 'src', path: 'src', type: 'dir' }] }
      if (path === 'src' && offset === 0) return { name: 'src', path, type: 'dir', next_offset: 73, children: [{ name: 'first.txt', path: 'src/first.txt', type: 'file' }] }
      if (path === 'src' && offset === 73) return { name: 'src', path, type: 'dir', children: [{ name: 'App.tsx', path: 'src/App.tsx', type: 'file', size: 12 }] }
      throw new Error('Unexpected listing')
    })
    vi.mocked(projectFoldersApi.locations).mockResolvedValue([{ id: 'location-1', project_folder_id: 'folder-1', execution_host_id: 'host-1', execution_host_kind: 'server', display_path: null, status: 'active', execution_ready: true } as never])
    vi.mocked(projectFoldersApi.file).mockResolvedValue({ path: 'src/App.tsx', content: 'export const App = 1', size: 20, line_count: 1, sha256: 'c'.repeat(64) })

    render(<Harness projectId="project-1" projectFolderId="folder-1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Reference file' }))
    fireEvent.click(await screen.findByRole('option', { name: /src\// }))
    expect(projectFoldersApi.tree).toHaveBeenCalledTimes(2)
    fireEvent.click(await screen.findByRole('option', { name: /Next page/ }))
    const search = await screen.findByRole('textbox', { name: 'Search files' })
    fireEvent.change(search, { target: { value: 'App' } })
    fireEvent.click(await screen.findByRole('option', { name: /App\.tsx/ }))

    await waitFor(() => expect(screen.getByText('src/App.tsx')).toBeInTheDocument())
    const parts = JSON.parse(screen.getByTestId('parts').textContent ?? '[]')
    expect(parts).toMatchObject([{ kind: 'file_reference', relative_path: 'src/App.tsx', workspace_location_id: 'location-1' }])
    // The server admits the decoded body, so the part carries the body's digest,
    // not `file.sha256`, which hashes the bytes on disk (a BOM included).
    expect(parts[0]).toMatchObject({ byte_size: 20, sha256: await sha256Utf8('export const App = 1') })
    expect(screen.getByLabelText('Referenced files')).toContainElement(screen.getByText('src/App.tsx'))
    expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled()
  })

  it.each(['close', 'switch'])('discards a pending directory page after %s', async action => {
    const late = deferred<Awaited<ReturnType<typeof projectFoldersApi.tree>>>()
    const root = { name: 'repo', path: '.', type: 'dir' as const, next_offset: 31, children: [] }
    vi.mocked(projectFoldersApi.tree).mockImplementation(async (_project, _folder, _path, offset) => offset ? late.promise : root)
    vi.mocked(projectFoldersApi.locations).mockResolvedValue([{ id: 'location', status: 'active' }] as never)
    const props = { projectId: 'project', projectFolderId: 'first' }
    const { rerender } = render(<Harness {...props} />)
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Reference file' }))
    open()
    fireEvent.click(await screen.findByRole('option', { name: /Next page/ }))
    const signal = vi.mocked(projectFoldersApi.tree).mock.lastCall?.[4]?.signal
    if (action === 'close') open()
    else rerender(<Harness {...props} projectFolderId="second" />)
    open()
    await screen.findByRole('option', { name: /Next page/ })
    expect(signal?.aborted).toBe(true)
    await act(async () => late.resolve({ ...root, children: [{ type: 'file', name: 'stale.txt', path: 'stale.txt' }] }))
    expect(screen.queryByText('stale.txt')).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Next page/ })).toBeInTheDocument()
  })

  it.each(['success', 'failure'])('ignores late snapshot %s after reset while a new selection is pending', async outcome => {
    const props = { projectId: 'project-1', projectFolderId: 'folder-1', sessionId: 'session-1' }
    const file = { path: 'note.txt', content: 'abc', line_count: 1, size: 3 }
    vi.mocked(conversationInputApi.searchFiles).mockResolvedValue({ truncated: false, items: [{
      project_folder_id: 'folder-1', workspace_location_id: 'location-1', relative_path: file.path,
      kind: 'file', display_name: file.path, size_bytes: 3, source: 'repo',
    }] })
    const old = deferred<typeof file>()
    const next = deferred<typeof file>()
    vi.mocked(projectFoldersApi.file).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const { rerender } = render(<Harness {...props} />)
    const send = screen.getByRole('button', { name: 'Send' })
    const enter = () => fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' })
    const submit = () => fireEvent.submit(send.closest('form')!)
    await select()
    expect(send).toBeDisabled()
    fireEvent.click(send)
    enter()
    submit()
    expect(screen.getByTestId('sent')).toHaveTextContent('0')

    rerender(<Harness {...props} resetToken={1} />)
    expect(send).toBeEnabled()
    await select()
    await act(async () => {
      if (outcome === 'success') old.resolve(file)
      else old.reject(new Error('obsolete'))
    })
    expect(screen.queryByText(/obsolete/)).toBeNull()
    expect(screen.getByTestId('parts')).toHaveTextContent('[]')
    expect(send).toBeDisabled()
    submit()
    expect(screen.getByTestId('sent')).toHaveTextContent('0')
    next.resolve(file)
    await waitFor(() => expect(send).toBeEnabled())
    expect(JSON.parse(screen.getByTestId('parts').textContent!)).toMatchObject([{ relative_path: file.path }])
    submit()
    expect(screen.getByTestId('sent')).toHaveTextContent('1')

    async function select() {
      if (!screen.queryByRole('option', { name: /note.txt/ })) fireEvent.click(screen.getByRole('button', { name: 'Reference file' }))
      fireEvent.click(await screen.findByRole('option', { name: /note.txt/ }))
    }
  })

  it('uses the initialized session file-search boundary instead of a generic tree search', async () => {
    vi.mocked(conversationInputApi.searchFiles).mockResolvedValue({
      items: [{
        project_folder_id: 'folder-1', workspace_location_id: 'location-1', source: 'Primary · repo',
        relative_path: 'src/App.tsx', display_name: 'App.tsx', kind: 'file', size_bytes: 20,
      }],
      truncated: false,
    })
    vi.mocked(projectFoldersApi.file).mockResolvedValue({ path: 'src/App.tsx', content: 'export const App = 1', size: 20, line_count: 1, sha256: 'c'.repeat(64) })

    render(<Harness projectId="project-1" projectFolderId="folder-1" sessionId="session-1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Reference file' }))
    expect(await screen.findByRole('option', { name: /App\.tsx/ })).toBeInTheDocument()
    expect(conversationInputApi.searchFiles).toHaveBeenCalledWith('session-1', '', expect.any(AbortSignal), expect.any(Object))
    expect(projectFoldersApi.tree).not.toHaveBeenCalled()
  })

  it('refuses a binary file even if its decoded body is empty', async () => {
    vi.mocked(conversationInputApi.searchFiles).mockResolvedValue({
      items: [{ project_folder_id: 'folder-1', workspace_location_id: 'location-1', source: 'repo', relative_path: 'pic.bin', display_name: 'pic.bin', kind: 'file', size_bytes: 12 }],
      truncated: false,
    })
    vi.mocked(projectFoldersApi.file).mockResolvedValue({ path: 'pic.bin', content: '', size: 12, line_count: 0, encoding: 'binary' })
    render(<Harness projectId="project-1" projectFolderId="folder-1" sessionId="session-1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Reference file' }))
    fireEvent.click(await screen.findByRole('option', { name: /pic\.bin/ }))

    expect(await screen.findByText(/Only UTF-8 text files can be referenced/)).toBeVisible()
    expect(screen.getByTestId('parts')).toHaveTextContent('[]')
  })

  it('restores historical images through the authenticated media endpoint', async () => {
    vi.mocked(conversationInputApi.imageBlob).mockResolvedValue(new Blob(['image'], { type: 'image/png' }))
    render(<ConversationInputPartsView parts={[{
      kind: 'image', media_id: 'media-history', filename: 'history.png', media_type: 'image/png', byte_size: 5, sha256: 'f'.repeat(64),
    }]} />)
    await waitFor(() => expect(screen.getByAltText('history.png')).toBeInTheDocument())
    expect(screen.getByAltText('history.png')).toHaveClass('h-24', 'w-full', 'object-contain')
    expect(conversationInputApi.imageBlob).toHaveBeenCalledWith('media-history', expect.any(Object))
  })

  it('shows an accessible fallback when a historical image cannot be loaded', async () => {
    vi.mocked(conversationInputApi.imageBlob).mockRejectedValue(new Error('gone'))
    render(<ConversationInputPartsView parts={[{
      kind: 'image', media_id: 'media-gone', filename: 'gone.png', media_type: 'image/png', byte_size: 5, sha256: 'f'.repeat(64),
    }]} />)
    await waitFor(() => expect(screen.getByRole('img', { name: 'gone.png unavailable' })).toHaveTextContent('Image unavailable'))
  })
  it('keeps image upload and pending-image deletion in the panel source Space', async () => {
    render(<ConversationScope spaceId="source-b"><Harness /></ConversationScope>)
    fireEvent.paste(screen.getByLabelText('Message'), { clipboardData: { files: [imageFile()], types: ['Files'], getData: () => '' } })
    await screen.findByRole('button', { name: 'Remove diagram.png' })
    expect(conversationInputApi.uploadImage).toHaveBeenCalledWith(expect.any(File), expect.any(Function), expect.objectContaining({ spaceId: 'source-b' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove diagram.png' }))
    expect(conversationInputApi.deletePendingImage).toHaveBeenCalledWith('media-1', expect.objectContaining({ spaceId: 'source-b' }))
  })

})

it('retains legacy no-parts consumer controls; only explicit text-only goals opt out',()=>{
 const props={editor:<textarea aria-label="Notebook message"/>,sending:false,sendDisabled:false,onSend:vi.fn()}
 const {container,rerender}=render(<ConversationComposer {...props}/> )
 const controls=container.querySelectorAll('button').length
 expect(controls).toBeGreaterThan(1)
 rerender(<ConversationComposer {...props} inputAttachmentsEnabled={false}/> )
 expect(container.querySelectorAll('button')).toHaveLength(1)
 expect(screen.getByLabelText('Notebook message')).toBeInTheDocument()
})

it('renders a selected paragraph as a link to its source Space and pinned revision', async () => {
  const path = '/spaces/team/knowledge/notes/research#note-version-7-block-methods'
  render(<ConversationUserText text={`[Source note · v7 · ¶](<${path}>)`} />)
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  try {
    fireEvent.click(screen.getByRole('button', {name:'Source note · v7 · ¶'}))
    await waitFor(() => expect(open).toHaveBeenCalledWith(path, '_blank', 'noreferrer'))
  } finally { open.mockRestore() }
})
