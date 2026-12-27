import { useState } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { MOBILE_TAB_ITEMS, RAIL_ITEMS } from '../../core/navigation'
import { railHref, type NavigationScope } from '../../core/navigationScope'
import { useAppTranslation } from '../../i18n'
import { MOBILE_SHORTCUTS_STORAGE } from '../../lib/sessionResidue'
import { Button } from '../ui/button'
import { Select } from '../ui/select'
import { railLabelKey } from './NavigationMenuLinks'

const defaults = MOBILE_TAB_ITEMS.map(item => item.id)

function readProfiles(): Record<string, unknown> {
  const value: unknown = JSON.parse(localStorage.getItem(MOBILE_SHORTCUTS_STORAGE) ?? '{}')
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function readMobileShortcuts(userId?: string): string[] {
  if (!userId) return defaults
  try {
    const ids = readProfiles()[userId]
    if (Array.isArray(ids) && ids.length === defaults.length && new Set(ids).size === defaults.length &&
      ids.every(id => RAIL_ITEMS.some(item => item.id === id))) return ids
  } catch { /* Use the default order when storage cannot be read. */ }
  return defaults
}

export function saveMobileShortcuts(userId: string, ids: string[]) {
  let profiles: Record<string, unknown> = {}
  try { profiles = readProfiles() } catch { /* An unreadable preference can be replaced. */ }
  try {
    localStorage.setItem(MOBILE_SHORTCUTS_STORAGE, JSON.stringify({ ...profiles, [userId]: ids }))
    return true
  } catch { return false }
}

/** A temporary Space restriction never overwrites the account's preferred order. */
export function availableShortcuts(ids: string[], scope: NavigationScope) {
  if (!scope.space && (!scope.allSpaces || !scope.spaces.length)) return MOBILE_TAB_ITEMS
  const order = [...new Set([...ids, ...defaults, ...RAIL_ITEMS.map(item => item.id)])]
  const items = order.map(id => RAIL_ITEMS.find(item => item.id === id)!)
  return items.filter(item => railHref(item, scope) !== null).slice(0, defaults.length)
}

export function MobileShortcuts({ ids, scope, onSave, onCancel }: {
  ids: string[]
  scope: NavigationScope
  onSave: (value: string[]) => boolean
  onCancel: () => void
}) {
  const { t } = useAppTranslation()
  const [draft, setDraft] = useState(ids)
  const [failed, setFailed] = useState(false)
  function move(index: number, to: number) {
    setDraft(current => {
      const next = [...current]
      next[index] = current[to]
      next[to] = current[index]
      return next
    })
  }
  return <div className="space-y-3">
    <div className="grid gap-2">
      {draft.map((id, index) => <div key={index} className="flex items-center gap-1">
        <Select className="min-w-0 flex-1 min-h-[44px]"
          ariaLabel={t('shell.mobile_slot', { position: index + 1 })}
          value={id} onChange={value => setDraft(current => current.map((item, slot) => slot === index ? value : item))}
          options={RAIL_ITEMS.filter(item => item.id === id || !draft.includes(item.id)).map(item => {
            const label = t(railLabelKey(item), { defaultValue: item.label })
            const available = railHref(item, scope) !== null
            return { value: item.id, label: available ? label : t('shell.mobile_unavailable', { name: label }),
              disabled: !available && item.id !== id }
          })}
        />
        <Button type="button" size="icon" variant="ghost" className="size-11 shrink-0"
          aria-label={t('shell.mobile_move_up', { position: index + 1 })} disabled={index === 0}
          onClick={() => move(index, index - 1)}><ArrowUp className="size-4" /></Button>
        <Button type="button" size="icon" variant="ghost" className="size-11 shrink-0"
          aria-label={t('shell.mobile_move_down', { position: index + 1 })} disabled={index === draft.length - 1}
          onClick={() => move(index, index + 1)}><ArrowDown className="size-4" /></Button>
      </div>)}
    </div>
    {failed && <p className="text-sm text-destructive" role="alert">{t('shell.mobile_save_failed')}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="ghost" className="min-h-[44px]" onClick={() => setDraft(defaults)}>{t('shell.mobile_reset')}</Button>
      <Button type="button" variant="outline" className="min-h-[44px]" onClick={onCancel}>{t('core_ui.dialog.cancel')}</Button>
      <Button type="button" className="min-h-[44px]" onClick={() => { if (!onSave(draft)) setFailed(true) }}>{t('shell.mobile_save')}</Button>
    </div>
  </div>
}
