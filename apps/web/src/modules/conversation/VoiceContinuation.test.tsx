import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readConversationDraft, writeConversationDraft } from './conversationDraft'
import { useVoiceContinuation, VoiceContinuationProvider, type VoiceDestination } from './VoiceContinuation'

afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

function setup(destination: VoiceDestination) {
  const controller = new AbortController()
  function Recorder() {
    const continuation = useVoiceContinuation()!
    return <button onClick={() => {
      const session = continuation.claim(destination, controller)
      session.phase('recording', async send => {
        if (await session.verifyWritable()) session.complete('Recorded text', Boolean(send))
      })
      session.detach()
    }}>Start test recording</button>
  }
  render(<MemoryRouter><VoiceContinuationProvider><Recorder /></VoiceContinuationProvider></MemoryRouter>)
  fireEvent.click(screen.getByRole('button', { name: 'Start test recording' }))
  return controller
}

describe('voice continuation destinations', () => {
  const destination = {
    title: 'Original Agent', href: '/original', spaceId: 'space-1', draftKey: 'direct:agent:project:session',
  }
  it('keeps the dispatch key across an unknown outcome and sends only the transcript', async () => {
    const send = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(undefined)
    const controller = setup({ ...destination, send })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(controller.signal.aborted).toBe(true))
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0]).toEqual(['Recorded text', expect.any(String), controller.signal])
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
  })

  it('appends to the destination draft without sending or replacing pasted content', async () => {
    const send = vi.fn()
    writeConversationDraft({ destination: destination.draftKey, text: 'Prior draft', pasted_text: 'Paste', input_parts: [] })
    setup({ ...destination, send })
    fireEvent.click(screen.getByRole('button', { name: 'Convert to text and save to original draft' }))
    await waitFor(() => expect(readConversationDraft(destination.draftKey)).toMatchObject({
      text: 'Prior draft\n\nRecorded text', pasted_text: 'Paste',
    }))
    expect(send).not.toHaveBeenCalled()
  })

  it('closes before dispatch when the original destination refuses access', async () => {
    const send = vi.fn()
    const controller = setup({ ...destination, send, verifyWritable: async () => false })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })))
    expect(controller.signal.aborted).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })
})
