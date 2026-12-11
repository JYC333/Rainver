import { useEffect, useSyncExternalStore } from 'react'
import { KeyboardShortcutBindingSchema, type KeyboardShortcutBinding as Binding, type KeyboardShortcutPreference } from '@rainver/protocol'
import { get, request } from '../api/transport'
import { registerInMemoryResidue, scopedUserStorageKey, sessionEpoch } from './sessionResidue'

const modifierCode = /^(Alt|Control|Meta|Shift)(Left|Right)$/

export const shortcutActions = [{
  id: 'voice_record',
  defaultBinding: { code: 'KeyV', alt: true, ctrl: false, meta: false, shift: true },
}] as const
type Action = (typeof shortcutActions)[number]['id']
export function signature(binding: Binding): string {
  return [binding.ctrl && 'Control', binding.alt && 'Alt', binding.shift && 'Shift', binding.meta && 'Meta', binding.code]
    .filter(Boolean).join('+')
}

export function shortcutLabel(binding: Binding, sideLabel: (side: 'Left' | 'Right', key: string) => string): string {
  const modifier = modifierCode.exec(binding.code)
  if (modifier) return sideLabel(modifier[2] as 'Left' | 'Right', modifier[1])
  return signature(binding).replace(/(Key|Digit)([A-Z0-9])$/, '$2').replace(/\+/g, ' + ')
}

type ShortcutState = { state: 'loading' | 'error' } | { state: 'ready'; binding: KeyboardShortcutPreference['binding'] }
const loading: ShortcutState = { state: 'loading' }
const states = new Map<string, ShortcutState>()
const pending = new Set<string>()
const listeners = new Set<() => void>()
const keyOf = (userId: string, action: Action) => JSON.stringify([userId, action])
const pathOf = (action: Action) => `/me/keyboard-shortcuts/${action}`

function notify() {
  listeners.forEach(listener => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

registerInMemoryResidue(() => {
  states.clear()
  pending.clear()
  notify()
})

function legacyBinding(key: string): Binding | null | undefined {
  try {
    const raw = localStorage.getItem(key)
    if (raw === 'disabled') return null
    if (raw) {
      const binding = KeyboardShortcutBindingSchema.safeParse(JSON.parse(raw))
      if (binding.success) return binding.data
    }
  } catch { /* unreadable legacy preference */ }
  return undefined
}

export async function loadShortcut(userId: string, action: Action) {
  const key = keyOf(userId, action)
  if (pending.has(key)) return
  pending.add(key)
  const epoch = sessionEpoch()
  states.set(key, loading)
  notify()
  try {
    const legacyKey = scopedUserStorageKey('keyboard-shortcut', userId, action)
    const legacy = legacyBinding(legacyKey)
    const options = { includeSpaceContext: false }
    const { binding } = legacy === undefined
      ? await get<KeyboardShortcutPreference>(pathOf(action), options)
      : await request<KeyboardShortcutPreference>('PUT', pathOf(action), { binding: legacy, import_if_missing: true }, options)
    if (epoch === sessionEpoch()) {
      states.set(key, { state: 'ready', binding })
      if (legacy !== undefined) {
        try { localStorage.removeItem(legacyKey) } catch { /* server already saved it */ }
      }
    }
  } catch {
    if (epoch === sessionEpoch()) states.set(key, { state: 'error' })
  } finally {
    if (epoch === sessionEpoch()) {
      pending.delete(key)
      notify()
    }
  }
}

export function useShortcutPreference(userId: string | undefined, action: Action) {
  const key = userId ? keyOf(userId, action) : ''
  const preference = useSyncExternalStore(subscribe, () => states.get(key) ?? loading, () => loading)
  useEffect(() => {
    if (userId && !states.has(key)) void loadShortcut(userId, action)
  }, [userId, action, key])
  const binding = preference.state === 'ready'
    ? preference.binding === 'default' ? shortcutActions.find(item => item.id === action)!.defaultBinding : preference.binding
    : null
  return { binding, state: preference.state }
}

export function useShortcut(userId: string | undefined, action: Action): Binding | null {
  return useShortcutPreference(userId, action).binding
}

export async function saveShortcut(userId: string, action: Action, binding: KeyboardShortcutPreference['binding']) {
  const key = keyOf(userId, action)
  if (states.get(key)?.state !== 'ready' || pending.has(key)) throw new Error('Shortcut is not ready to save')
  pending.add(key)
  const epoch = sessionEpoch()
  try {
    const saved = await request<KeyboardShortcutPreference>('PUT', pathOf(action), { binding }, { includeSpaceContext: false })
    if (epoch !== sessionEpoch()) return
    states.set(key, { state: 'ready', binding: saved.binding })
    notify()
  } finally {
    if (epoch === sessionEpoch()) pending.delete(key)
  }
}

export function createShortcutCapture() {
  let pendingModifier: string | null = null
  return {
    reset() { pendingModifier = null },
    read(event: KeyboardEvent): Binding | null {
      const code = event.code || event.key
      if (event.type === 'keyup') {
        if (code !== pendingModifier) return null
        pendingModifier = null
        return event.isComposing ? null : { code, alt: false, ctrl: false, meta: false, shift: false }
      }
      if (event.repeat) {
        if (code !== pendingModifier) pendingModifier = null
        return null
      }
      const previousModifier = pendingModifier
      pendingModifier = null
      if (event.isComposing || event.key === 'Process' || (event.key === 'Dead' && !modifierCode.test(code))) return null
      if (modifierCode.test(code)) {
        const otherModifier = (event.altKey && !code.startsWith('Alt'))
          || (event.ctrlKey && !code.startsWith('Control') && !event.getModifierState('AltGraph'))
          || (event.metaKey && !code.startsWith('Meta')) || (event.shiftKey && !code.startsWith('Shift'))
        if (!otherModifier && !previousModifier) pendingModifier = code
        return null
      }
      if (event.getModifierState('AltGraph')) return null
      const binding = { code, alt: event.altKey, ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey }
      return KeyboardShortcutBindingSchema.safeParse(binding).success ? binding : null
    },
  }
}
