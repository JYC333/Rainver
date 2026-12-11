import { act, renderHook, waitFor } from '@testing-library/react'
import { clearSessionResidue, scopedUserStorageKey } from './sessionResidue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShortcutCapture, loadShortcut, saveShortcut, signature, useShortcut } from './keyboardShortcuts'

describe('shortcut capture', () => {
  const down = (code: string, options: KeyboardEventInit = {}) => new KeyboardEvent('keydown', { code, ...options })
  const up = (code: string, options: KeyboardEventInit = {}) => new KeyboardEvent('keyup', { code, ...options })

  it('recognizes the default chord and ignores repeat and IME events', () => {
    const capture = createShortcutCapture()
    expect(signature(capture.read(down('KeyV', { altKey: true, shiftKey: true }))!)).toBe('Alt+Shift+KeyV')
    expect(capture.read(down('KeyV', { altKey: true, shiftKey: true, repeat: true }))).toBeNull()
    expect(capture.read(down('KeyV', { altKey: true, shiftKey: true, isComposing: true }))).toBeNull()
  })

  it('recognizes one standalone Right Alt release and resets on focus loss', () => {
    const capture = createShortcutCapture()
    expect(capture.read(down('AltRight', { altKey: true }))).toBeNull()
    expect(capture.read(up('AltRight'))?.code).toBe('AltRight')
    expect(capture.read(up('AltRight'))).toBeNull()
    capture.read(down('AltRight', { altKey: true }))
    capture.reset()
    expect(capture.read(up('AltRight'))).toBeNull()
  })

  it('keeps AltGraph chords and composing Right Alt taps available for text input', () => {
    const capture = createShortcutCapture()
    const altGraph = (code: string) => {
      const event = down(code, { key: 'AltGraph', altKey: true, ctrlKey: true })
      Object.defineProperty(event, 'getModifierState', { value: (key: string) => key === 'AltGraph' })
      return event
    }
    capture.read(altGraph('AltRight'))
    expect(capture.read(altGraph('KeyE'))).toBeNull()
    expect(capture.read(up('AltRight'))).toBeNull()
    capture.read(down('AltRight', { altKey: true, isComposing: true }))
    expect(capture.read(up('AltRight'))).toBeNull()
  })
})

afterEach(() => {
  clearSessionResidue()
  vi.unstubAllGlobals()
})

it('loads each account separately and keeps a disabled shortcut after switching back', async () => {
  let account = 'first'
  const server = new Map()
  vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
    if (options.method === 'PUT') server.set(account, JSON.parse(options.body))
    return Response.json(server.get(account) ?? { binding: 'default' })
  }))
  const { result, rerender } = renderHook(({ user }) => useShortcut(user, 'voice_record'), {
    initialProps: { user: account },
  })
  await waitFor(() => expect(result.current?.code).toBe('KeyV'))
  await act(async () => { await saveShortcut('first', 'voice_record', null) })
  expect(result.current).toBeNull()
  act(() => clearSessionResidue())
  account = 'second'
  rerender({ user: account })
  await waitFor(() => expect(result.current?.code).toBe('KeyV'))
  act(() => clearSessionResidue())
  account = 'first'
  await act(async () => { rerender({ user: account }) })
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(result.current).toBeNull()
  expect(server.get('first')).toEqual({ binding: null })
  expect(server.has('second')).toBe(false)
})

it('imports a legacy preference only if the server has never saved one', async () => {
  const key = scopedUserStorageKey('keyboard-shortcut', 'first', 'voice_record')
  localStorage.setItem(key, 'disabled')
  const fetch = vi.fn(async () => Response.json({ binding: 'default' }))
  vi.stubGlobal('fetch', fetch)
  await loadShortcut('first', 'voice_record')
  const { result } = renderHook(() => useShortcut('first', 'voice_record'))
  expect(result.current?.code).toBe('KeyV')
  expect(fetch).toHaveBeenCalledWith('/api/v1/me/keyboard-shortcuts/voice_record', expect.objectContaining({
    method: 'PUT', body: JSON.stringify({ binding: null, import_if_missing: true }),
  }))
  expect(localStorage.getItem(key)).toBeNull()
})
