import { act, renderHook } from '@testing-library/react'
import { clearSessionResidue } from './sessionResidue'
import { describe, expect, it } from 'vitest'
import { createShortcutCapture, saveShortcut, signature, useShortcut } from './keyboardShortcuts'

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

it('isolates disabled bindings by account and follows sign-out cleanup', () => {
  const { result, rerender } = renderHook(({ user }) => useShortcut(user, 'voice_record'), {
    initialProps: { user: 'first' },
  })
  act(() => saveShortcut('first', 'voice_record', null))
  expect(result.current).toBeNull()
  rerender({ user: 'second' })
  expect(result.current?.code).toBe('KeyV')
  clearSessionResidue()
  rerender({ user: 'first' })
  expect(result.current?.code).toBe('KeyV')
})
