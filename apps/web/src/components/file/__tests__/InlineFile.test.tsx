import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { FileSource } from '../../../api/fileContent'
import { FileCover } from '../FileCover'
import { fileKind } from '../fileKind'
import { InlineFile, SHOWN_TEXT_BYTES, type InlineFileProps } from '../InlineFile'

const check = vi.fn<() => Promise<string>>()
const refusal = (status: number) => Object.assign(new Error('refused'), { status })
const words = (text: string): FileSource => {
  const bytes = new TextEncoder().encode(text)
  return { byteLength: async () => bytes.length, readRange: async (start, end) => bytes.slice(start, end) }
}
const show = (over: Partial<InlineFileProps>) => render(<InlineFile documentKey="k" kind="text" label="A file" source={words('')} address="/at" check={check} {...over} />)
beforeEach(() => { check.mockReset() })

it.each([
  ['application/pdf', 'pdf'], ['image/png', 'image'], ['image/jpeg', 'image'], ['image/gif', 'image'], ['image/webp', 'image'], ['image/avif', 'image'],
  ['audio/mpeg', 'audio'], ['video/mp4', 'video'], ['video/webm', 'video'], ['text/plain; charset=utf-8', 'text'],
  ['application/octet-stream', null], ['application/zip', null], ['', null], [null, null],
])('opens %s in the %s viewer', (type, kind) => expect(fileKind(type)).toBe(kind))

it.each(['<script>window.ran = true</script><h1>Page</h1>', '<svg xmlns="http://www.w3.org/2000/svg" onload="window.ran = true"/>'])('shows markup as its own text: %s', async markup => {
  show({ source: words(markup) })
  expect(await screen.findByText(markup)).toBeVisible()
  expect(document.querySelector('script, svg[onload], iframe, pre h1')).toBeNull()
  expect((window as { ran?: boolean }).ran).toBeUndefined()
})

it('reads only the first part of a long text and cuts between characters', async () => {
  // Three bytes a character: the limit falls inside one.
  const text = '文'.repeat(SHOWN_TEXT_BYTES / 2), source = words(text), read = vi.spyOn(source, 'readRange')
  show({ source })
  expect(await screen.findByText(/Only the first 2 MB/)).toBeVisible()
  expect(read).toHaveBeenCalledExactlyOnceWith(0, SHOWN_TEXT_BYTES, expect.anything())
  const shown = document.querySelector('pre')!.textContent!
  expect(shown).toHaveLength(Math.floor(SHOWN_TEXT_BYTES / 3))
  expect(shown).not.toContain('\uFFFD')
})

it('says that a text is empty', async () => {
  show({})
  expect(await screen.findByText('This file is empty.')).toBeVisible()
})

it('keeps a sound open at its address when the file moves to another one', async () => {
  const { rerender } = show({ kind: 'audio', address: 'blob:one' })
  const element = document.querySelector('audio')!
  fireEvent.loadedMetadata(element)
  rerender(<InlineFile documentKey="k" kind="audio" label="A file" source={words('')} address="/committed" check={check} />)
  expect(document.querySelector('audio')).toBe(element)
  expect(element).toHaveAttribute('src', 'blob:one')
})

it('goes on where it was at the address that the file moved to, and plays only if it played', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  for (const playing of [true, false]) {
    check.mockReset().mockResolvedValueOnce('/saved').mockResolvedValue('/saved')
    play.mockClear()
    const { unmount } = show({ kind: 'video', address: '/arriving' })
    const video = document.querySelector('video')!
    fireEvent.loadedMetadata(video)
    video.currentTime = 42
    vi.spyOn(video, 'paused', 'get').mockReturnValue(!playing)
    fireEvent.error(video)
    await waitFor(() => expect(video).toHaveAttribute('src', '/saved'))
    expect(document.querySelector('video')).toBe(video)
    video.currentTime = 0
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(42)
    expect(play).toHaveBeenCalledTimes(playing ? 1 : 0)
    // It stops at the new address too: the file has not moved again, so it is not tried again.
    fireEvent.error(video)
    expect(await screen.findByText('This browser cannot show this file')).toBeVisible()
    expect(check).toHaveBeenCalledTimes(2)
    unmount()
  }
})

it.each([
  [404, 'You cannot open this file'], [410, 'The saved file is missing'], [422, 'The saved file is damaged'], [503, 'The file could not be opened'],
])('closes a video that stopped, and says why after asking once (%s)', async (status, message) => {
  check.mockRejectedValue(refusal(status))
  show({ kind: 'video' })
  fireEvent.loadedMetadata(document.querySelector('video')!)
  fireEvent.error(document.querySelector('video')!)
  expect(await screen.findByText(message)).toBeVisible()
  expect(document.querySelector('video')).toBeNull()
  expect(check).toHaveBeenCalledOnce()
  expect(!!screen.queryByRole('button', { name: 'Try again' })).toBe(status === 503)
})

it('says when the browser cannot show a file that is there', async () => {
  check.mockResolvedValue('/at')
  show({ kind: 'image' })
  fireEvent.error(document.querySelector('img')!)
  expect(await screen.findByText('This browser cannot show this file')).toBeVisible()
})

it('opens a text again when a person asks', async () => {
  const source = words('words'), length = vi.spyOn(source, 'byteLength').mockRejectedValueOnce(refusal(503))
  show({ source })
  const again = await screen.findByRole('button', { name: 'Try again' })
  await act(async () => fireEvent.click(again))
  expect(await screen.findByText('words')).toBeVisible()
  expect(length).toHaveBeenCalledTimes(2)
})

it('shows a cover, and an icon where there is none or it cannot be had', async () => {
  const { rerender } = render(<FileCover address={null} />)
  expect(document.querySelector('img')).toBeNull()
  rerender(<FileCover address="/cover" />)
  const picture = document.querySelector('img')!
  expect(picture).toHaveAttribute('loading', 'lazy')
  fireEvent.error(picture)
  await waitFor(() => expect(document.querySelector('img')).toBeNull())
  expect(screen.getByTestId('file-cover').querySelector('svg')).toBeInTheDocument()
})
