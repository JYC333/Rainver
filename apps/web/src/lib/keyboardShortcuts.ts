import { useSyncExternalStore } from 'react'
import { scopedUserStorageKey } from './sessionResidue'

type Binding = { code: string; alt: boolean; ctrl: boolean; meta: boolean; shift: boolean }
const modifierCode = /^(Alt|Control|Meta|Shift)(Left|Right)$/

export const shortcutActions = [{
  id: 'voice_record',
  defaultBinding: { code: 'KeyV', alt: true, ctrl: false, meta: false, shift: true },
}] as const
type Action = (typeof shortcutActions)[number]['id']
const changed = 'rainver:keyboard-shortcuts-changed'

function valid(binding: Binding): boolean {
  if (![binding.alt, binding.ctrl, binding.meta, binding.shift].every(value => typeof value === 'boolean')) return false
  return typeof binding.code === 'string' && binding.code.length > 0 && binding.code !== 'Unidentified'
    && binding.code !== 'Tab' && binding.code !== 'Escape'
}

export function signature(binding: Binding): string {
  return [binding.ctrl && 'Control', binding.alt && 'Alt', binding.shift && 'Shift', binding.meta && 'Meta', binding.code]
    .filter(Boolean).join('+')
}

export function shortcutLabel(binding: Binding, sideLabel: (side: 'Left' | 'Right', key: string) => string): string {
  const modifier = modifierCode.exec(binding.code)
  if (modifier) return sideLabel(modifier[2] as 'Left' | 'Right', modifier[1])
  return signature(binding).replace(/(Key|Digit)([A-Z0-9])$/, '$2').replace(/\+/g, ' + ')
}

function subscribe(listener: () => void) {
  window.addEventListener('storage', listener)
  window.addEventListener(changed, listener)
  return () => {
    window.removeEventListener('storage', listener)
    window.removeEventListener(changed, listener)
  }
}

function storageKey(userId: string, action: Action) {
  return scopedUserStorageKey('keyboard-shortcut', userId, action)
}

export function useShortcut(userId: string | undefined, action: Action): Binding | null {
  const raw = useSyncExternalStore(subscribe, () => {
    try { return userId ? localStorage.getItem(storageKey(userId, action)) : null }
    catch { return null }
  }, () => null)
  const fallback = shortcutActions.find(item => item.id === action)!.defaultBinding
  if (raw === 'disabled') return null
  try {
    const binding = raw ? JSON.parse(raw) as Binding : null
    if (binding && valid(binding)) return binding
  } catch { /* fall back to the registered default */ }
  return fallback
}

export function saveShortcut(userId: string, action: Action, binding: Binding | null | 'default') {
  const key = storageKey(userId, action)
  if (binding === 'default') localStorage.removeItem(key)
  else localStorage.setItem(key, binding === null ? 'disabled' : JSON.stringify(binding))
  window.dispatchEvent(new Event(changed))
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
      return valid(binding) ? binding : null
    },
  }
}
