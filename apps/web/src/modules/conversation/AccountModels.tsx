import { useState } from 'react'
import { toast } from 'sonner'
import type { ConversationAccountModel, ConversationAccountModels } from '@rainver/protocol'
import type { RuntimeSessionConfigOption } from '../../types/api'
import { Button } from '../../components/ui/button'
import type { SelectOption } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { accountName, refusalText } from './ConversationAccountChoice'

type Translate = ReturnType<typeof useAppTranslation>['t']
type SelectConfigOption = Extract<RuntimeSessionConfigOption, { type: 'select' }>

const OTHER_ACCOUNT = 'other-account\u001f'

/** The model of another account that a menu value names; null for one the account in use offers. */
export const otherAccountModel = (value: string): string | null =>
  value.startsWith(OTHER_ACCOUNT) ? value.slice(OTHER_ACCOUNT.length) : null

/** Under automatic choice every listed model can be saved: the turn runs on an account that offers it. */
export function withAccountModels(options: RuntimeSessionConfigOption[], accounts?: ConversationAccountModels): RuntimeSessionConfigOption[] {
  if (accounts?.mode !== 'auto') return options
  return options.map(option => option.category !== 'model' || option.type !== 'select' ? option : {
    ...option,
    options: [...option.options.filter(choice => choice.value === 'default'),
      ...accounts.models.map(({ value, name, description, group }) => ({ value, name, description, group }))],
  })
}

/**
 * One menu for all the accounts: what each of them has comes first without a
 * heading, the rest under a heading that says who has it. A row never names an
 * account, so it is no wider than before.
 */
export function accountModelChoices(option: SelectConfigOption, accounts: ConversationAccountModels, canMove: boolean, t: Translate): SelectOption[] {
  const usable = new Set(option.options.map(choice => choice.value))
  const heading = (having: string[]): string | undefined => {
    if (having.length === accounts.accounts.length) return undefined
    if (accounts.accounts.length > 2) return t('conversation_ui.account_models.some')
    return t('conversation_ui.account_models.only', { account: accountName(accounts.accounts.find(entry => entry.account === having[0])!, t) })
  }
  const groups = new Map<string | undefined, SelectOption[]>([[undefined, option.options.filter(choice => choice.value === 'default')
    .map(choice => ({ value: choice.value, label: t('conversation_ui.model.runtime_default') }))]])
  for (const model of accounts.models) {
    const groupLabel = heading(model.accounts), here = usable.has(model.value)
    const choice = { value: here ? model.value : OTHER_ACCOUNT + model.value, disabled: !here && !canMove,
      label: `${model.group ? `${model.group} · ` : ''}${model.name ?? model.value}`, ...(groupLabel ? { groupLabel } : {}) }
    groups.set(groupLabel, [...groups.get(groupLabel) ?? [], choice])
  }
  return [...groups.values()].flat()
}

/** Choosing a model only another account has: nothing moves until the person names the account. */
export function AccountModelConfirm({ agentName, model, accounts, busy, disabled, onSwitch, onClose }: {
  agentName: string
  model: string
  accounts: ConversationAccountModels
  /** Work is under way, which keeps its account. */
  busy: boolean
  disabled: boolean
  onSwitch: (choice: ConversationAccountModel) => Promise<void>
  onClose: () => void
}) {
  const { t } = useAppTranslation()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const wanted = accounts.models.find(entry => entry.value === model)
  if (!wanted) return null
  const name = wanted.name ?? wanted.value
  const move = async (account: ConversationAccountModels['accounts'][number]) => {
    setSaving(true); setError('')
    try {
      await onSwitch({ account: account.account, model })
      toast.success(t('conversation_ui.account_models.done', { agent: agentName, model: name, account: accountName(account, t) }))
      onClose()
    } catch (cause) { setError(refusalText(cause, t)) } finally { setSaving(false) }
  }
  return <div role="group" aria-label={t('conversation_ui.account_models.label', { agent: agentName })} className="space-y-2 rounded-md bg-muted p-3 text-sm">
    <p className="break-words font-medium leading-snug text-foreground">{t('conversation_ui.account_models.title', { model: name })}</p>
    <p className="text-xs text-muted-foreground">{t('conversation_ui.account_models.effect', { agent: agentName })}</p>
    {busy && <p role="note" className="text-xs text-muted-foreground">{t('conversation_ui.account_models.busy', { agent: agentName })}</p>}
    <div className="flex flex-wrap gap-2">
      {accounts.accounts.filter(account => wanted.accounts.includes(account.account)).map(account =>
        <Button key={account.account} type="button" size="sm" variant="outline" className="h-auto min-h-8 max-w-full whitespace-normal break-words text-left"
          disabled={disabled || busy || saving} onClick={() => void move(account)}>
          {t(saving ? 'conversation_ui.account_models.switching' : 'conversation_ui.account_models.confirm', { account: accountName(account, t) })}
        </Button>)}
      <Button type="button" size="sm" variant="ghost" className="h-auto min-h-8 whitespace-normal" disabled={saving} onClick={onClose}>{t('conversation_ui.account_models.cancel')}</Button>
    </div>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>
}
