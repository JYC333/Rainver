import { describe, expect, it, beforeEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useConversationDraft } from './useConversationDraft'
import {
  clearConversationDraft,
  draftFileSearchQuery,
  readConversationDraft,
  writeConversationDraft,
} from './conversationDraft'

describe('draftFileSearchQuery', () => {
  it('searches by file name so a long path still fits the 200-character query limit', () => {
    const deep = `${'directory-segment/'.repeat(20)}deeply-nested-file.ts`
    expect(deep.length).toBeGreaterThan(200)
    expect(draftFileSearchQuery(deep)).toBe('deeply-nested-file.ts')
    expect(draftFileSearchQuery('README.md')).toBe('README.md')
    expect(draftFileSearchQuery(`${'n'.repeat(300)}.ts`)).toHaveLength(200)
  })
})

describe('conversation drafts', () => {
  beforeEach(() => sessionStorage.clear())

  it('does not recreate accepted text when a second editor flushes the same restored draft', async () => {
    const destination = 'room:room-1:session-1'
    writeConversationDraft({ destination, text: 'The submitted message', input_parts: [] })
    const options = { destination, initialValue: () => '', textOf: (text: string) => text,
      withText: (_previous: string, text: string) => text, flushOnUnmount: true }
    const previous = renderHook(() => useConversationDraft(options))
    await waitFor(() => expect(previous.result.current.value).toBe('The submitted message'))
    const active = renderHook(() => useConversationDraft(options))
    await waitFor(() => expect(active.result.current.value).toBe('The submitted message'))
    act(() => { active.result.current.beginSubmission(active.result.current.draftRef.current).accept() })
    expect(readConversationDraft(destination)).toBeNull()

    previous.unmount()
    expect(readConversationDraft(destination)).toBeNull()
  })

  it('keeps a newer draft another editor saved while the receipt was pending', async () => {
    const destination = 'room:room-1:session-1'
    const options = { destination, initialValue: () => '', textOf: (text: string) => text,
      withText: (_previous: string, text: string) => text, flushOnUnmount: true }
    const oldEditor = renderHook(() => useConversationDraft(options))
    act(() => oldEditor.result.current.setValue('Submitted message'))
    const receipt = oldEditor.result.current.beginSubmission(oldEditor.result.current.draftRef.current)
    writeConversationDraft({ destination, edit_id: 'new-editor', text: 'New unsent draft', input_parts: [] })
    act(() => { receipt.accept() })
    expect(oldEditor.result.current.value).toBe('')
    oldEditor.unmount()
    expect(readConversationDraft(destination)).toMatchObject({ edit_id: 'new-editor', text: 'New unsent draft' })
  })

  it('round-trips a destination-scoped text and logical input draft', () => {
    writeConversationDraft({
      destination: 'room:room-1:session-1',
      text: 'continue this',
      input_parts: [{
        kind: 'file_reference',
        project_folder_id: 'folder-1',
        workspace_location_id: 'location-1',
        relative_path: 'src/index.ts',
        display_name: 'index.ts',
        media_type: 'text/plain',
        byte_size: 12,
        sha256: 'a'.repeat(64),
      }],
    })

    expect(readConversationDraft('room:room-1:session-1')).toMatchObject({
      destination: 'room:room-1:session-1',
      text: 'continue this',
      input_parts: [{ relative_path: 'src/index.ts' }],
    })
    expect(readConversationDraft('room:room-2:session-1')).toBeNull()
  })

  it('discards malformed and superseded schemas', () => {
    sessionStorage.setItem('rainver:conversation-draft:v1:room%3Aroom-1', JSON.stringify({
      version: 0,
      destination: 'room:room-1',
      text: 'old',
      input_parts: [],
    }))
    expect(readConversationDraft('room:room-1')).toBeNull()

    writeConversationDraft({ destination: 'room:room-1', text: 'valid', input_parts: [] })
    sessionStorage.setItem('rainver:conversation-draft:v1:room%3Aroom-1', JSON.stringify({
      version: 1,
      destination: 'room:room-1',
      text: 'bad',
      input_parts: [{ kind: 'unknown' }],
      saved_at: new Date().toISOString(),
    }))
    expect(readConversationDraft('room:room-1')).toBeNull()
  })

  it('discards drafts older than the recovery window', () => {
    sessionStorage.setItem('rainver:conversation-draft:v1:room%3Aroom-1', JSON.stringify({
      version: 1,
      destination: 'room:room-1',
      text: 'stale',
      input_parts: [],
      saved_at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    }))
    expect(readConversationDraft('room:room-1')).toBeNull()
  })

  it('keeps the route a person chose for a Room draft, and nothing else in its place', () => {
    writeConversationDraft({ destination: 'room:room-1:session-1', text: 'ask @Codex', input_parts: [], route_choice: 'direct' })
    expect(readConversationDraft('room:room-1:session-1')?.route_choice).toBe('direct')
    writeConversationDraft({ destination: 'room:room-1:session-1', text: 'ask @Codex', input_parts: [] })
    expect(readConversationDraft('room:room-1:session-1')).not.toHaveProperty('route_choice')
    sessionStorage.setItem(
      `rainver:conversation-draft:v1:${encodeURIComponent('room:room-1:session-1')}`,
      JSON.stringify({ version: 1, destination: 'room:room-1:session-1', text: 'ask', input_parts: [], route_choice: 'everyone', saved_at: new Date().toISOString() }),
    )
    expect(readConversationDraft('room:room-1:session-1')).toMatchObject({ text: 'ask' })
    expect(readConversationDraft('room:room-1:session-1')).not.toHaveProperty('route_choice')
  })

  it('keeps the stored draft when the current text cannot be sent as written', () => {
    writeConversationDraft({ destination: 'room:room-1:session-1', text: 'short', input_parts: [] })
    writeConversationDraft({ destination: 'room:room-1:session-1', text: 'x'.repeat(8001), input_parts: [] })
    expect(readConversationDraft('room:room-1:session-1')?.text).toBe('short')

    writeConversationDraft({ destination: 'room:room-1:session-1', text: '   ', input_parts: [] })
    expect(readConversationDraft('room:room-1:session-1')).toBeNull()
  })

  it('clears after a successful send', () => {
    writeConversationDraft({ destination: 'direct:agent-1:project-1:new', text: 'send me', input_parts: [] })
    clearConversationDraft('direct:agent-1:project-1:new')
    expect(readConversationDraft('direct:agent-1:project-1:new')).toBeNull()
  })
})
