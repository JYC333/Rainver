import { useSyncExternalStore } from 'react'
import { useAppTranslation } from '../../i18n'

/**
 * One action table for execution, help and key hints. Navigation and Escape stay reserved. `only` names the one kind of
 * document an action works in; without it, it works in both.
 */
export const READER_SHORTCUTS: readonly { id: ReaderShortcutId; keys: string; action: string; configurable: boolean; only?: 'text' | 'pdf' }[] = [
  { id: 'move', keys: '↑ / ↓', action: 'reading.shortcutMove', configurable: false, only: 'text' },
  { id: 'highlight', keys: 'h', action: 'reading.shortcutHighlight', configurable: true },
  { id: 'comment', keys: 'n', action: 'reading.shortcutComment', configurable: true },
  { id: 'area', keys: 'a', action: 'reading.shortcutArea', configurable: true, only: 'pdf' },
  { id: 'bookmark', keys: 'b', action: 'reading.shortcutBookmark', configurable: true, only: 'pdf' },
  { id: 'outline', keys: '[', action: 'reading.shortcutOutline', configurable: true },
  { id: 'inspector', keys: ']', action: 'reading.shortcutInspector', configurable: true },
  { id: 'find', keys: '/', action: 'reading.shortcutFind', configurable: true },
  { id: 'focus', keys: 'f', action: 'reading.shortcutFocus', configurable: true },
  { id: 'escape', keys: 'Escape', action: 'reading.shortcutEscape', configurable: false },
  { id: 'help', keys: '?', action: 'reading.shortcutHelp', configurable: false },
]
export type ReaderShortcutId = 'move' | 'highlight' | 'comment' | 'area' | 'bookmark' | 'outline' | 'inspector' | 'find' | 'focus' | 'escape' | 'help'
export type ReaderKeyMap = Record<ReaderShortcutId, string>
const STORAGE_KEY = 'rainver:reader-shortcuts'
const CHANGE_EVENT = 'rainver:reader-shortcuts-changed'
const defaults = () => Object.fromEntries(READER_SHORTCUTS.map(item => [item.id, item.keys])) as ReaderKeyMap

/**
 * Restrict editable bindings to unmodified Latin letters or these punctuation keys, or `''` for no key. Event.key (not
 * physical code) respects the active keyboard layout. An action that a stored map does not know yet takes its own key,
 * unless the person has given that one to another action.
 */
export function validReaderKeyMap(value: unknown): ReaderKeyMap | null {
  if (!value || typeof value !== 'object') return null
  const result = defaults(), stored = value as Record<string, unknown>
  for (const item of READER_SHORTCUTS) {
    if (!item.configurable) continue
    const free = !READER_SHORTCUTS.some(other => other.configurable && stored[other.id] === item.keys)
    const key = item.id in stored ? stored[item.id] : free ? item.keys : ''
    if (typeof key !== 'string' || !/^[a-z[\]\/;,.]?$/.test(key)) return null
    result[item.id] = key
  }
  const keys = READER_SHORTCUTS.map(item => result[item.id]).filter(Boolean)
  return new Set(keys).size === keys.length ? result : null
}
function snapshot(): string { try { return localStorage.getItem(STORAGE_KEY) ?? '' } catch { return '' } }
function subscribe(listener: () => void) {
  window.addEventListener(CHANGE_EVENT, listener); window.addEventListener('storage', listener)
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener('storage', listener) }
}
export function useReaderShortcuts() {
  const { t } = useAppTranslation()
  const raw = useSyncExternalStore(subscribe, snapshot, () => '')
  let keys = defaults()
  try { keys = validReaderKeyMap(JSON.parse(raw)) ?? keys } catch { /* defaults for old/invalid storage */ }
  const save = (value: ReaderKeyMap | null) => {
    try {
      if (value) { const valid = validReaderKeyMap(value); if (!valid) return false; localStorage.setItem(STORAGE_KEY, JSON.stringify(valid)) }
      else localStorage.removeItem(STORAGE_KEY)
      window.dispatchEvent(new Event(CHANGE_EVENT)); return true
    } catch { return false }
  }
  /** The name of a control with the key that does the same. */
  const hint = (label: string, id: ReaderShortcutId) => `${label} (${keys[id] || t('reading.shortcutNotSet')})`
  return { keys, save, hint }
}
export function readerShortcutAction(key: string, shift: boolean, keys: ReaderKeyMap): ReaderShortcutId | undefined {
  if (shift && key !== '?') return undefined
  return READER_SHORTCUTS.find(item => item.id !== 'move' && keys[item.id] && keys[item.id].toLowerCase() === key.toLowerCase())?.id
}

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
// Focus inside one of these means the keys belong to it (menus and listboxes
// move with arrows, dialogs own their keys), modal or not.
const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="menubar"], [role="listbox"], [aria-modal="true"]'

function visible(element: Element): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  return element.getClientRects().length > 0
}

/**
 * Whether an active modal currently owns the page. Radix modals mark the rest
 * of the app aria-hidden (or inert) while open, which covers a dialog opened
 * with focus elsewhere; any other visible aria-modal element counts too. A
 * hidden or closed node, or a non-modal popover that does not hold focus,
 * does not: a persistent hidden node must never disable the Reader's keys.
 */
function modalOpen(root: HTMLElement | null): boolean {
  if (root?.closest('[aria-hidden="true"], [inert]')) return true
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).some(visible)
}

/**
 * Whether a keydown belongs to someone other than the Reader: IME composition
 * (a Chinese candidate key must not highlight), text entry, a focused
 * menu/dialog/listbox, an active modal, a handler that already consumed it, a
 * modified chord, or a key aimed at controls outside this Reader.
 */
export function readerShortcutBlocked(event: KeyboardEvent, root: HTMLElement | null): boolean {
  if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return true
  if (event.metaKey || event.ctrlKey || event.altKey) return true
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest(EDITABLE) || target?.closest(OVERLAY)) return true
  if (modalOpen(root)) return true
  if (target && target !== document.body && target !== document.documentElement && !root?.contains(target)) return true
  return false
}
