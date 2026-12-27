import { useState } from 'react'
import {
  CLI_ACCOUNT_AUTO_DEFAULTS, CLI_ACCOUNT_STRATEGIES, CONVERSATION_ACCOUNT_REFUSALS,
  type CliAccountChoice, type CliAccountRef, type CliAccountStrategy, type CliAutoAccountChoice,
  type ConversationAccountOption, type ConversationAgentAccounts,
} from '@rainver/protocol'
import { agentsApi, type RequestOptions } from '../../api/client'
import { refusalCode } from '../../api/transport'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { cn, errMsg } from '../../lib/utils'
import { useQuotaClock } from '../usage/QuotaProgress'
import { windowExpired } from './UsageMeters'

type Translate = ReturnType<typeof useAppTranslation>['t']

/** The copy's own login has no name of its own. */
export const accountName = (account: Pick<ConversationAccountOption, 'label'>, t: Translate) => account.label ?? t('conversation_ui.accounts.own_login')

/** An account refusal the client knows, in the reader's language; anything else as it came. */
export function refusalText(cause: unknown, t: Translate): string {
  const code = CONVERSATION_ACCOUNT_REFUSALS.find(known => known === refusalCode(cause))
  return code ? t(`conversation_ui.accounts.refused_${code}`) : errMsg(cause)
}

/** Its own choice here, or from before choices were made per CLI, its own account rather than the person's default. */
export const hasOwnChoice = (entry: ConversationAgentAccounts) => entry.source === 'conversation' || (entry.source === 'agent' && entry.cli_source !== 'agent')

/** A choice in a few words: the one account, or how many it is made among. */
export function choiceLabel(choice: CliAccountChoice | null, accounts: ConversationAccountOption[], t: Translate): string {
  if (!choice) return t('conversation_ui.accounts.not_chosen')
  if (choice.mode === 'auto') return t('conversation_ui.accounts.auto_count', { count: choice.accounts.length })
  const account = accounts.find(entry => entry.account === choice.account)
  return account ? accountName(account, t) : t('conversation_ui.accounts.gone')
}

/** One request at a time, with its result or refusal in the reader's words. */
export function useAccountAction(onChanged: () => void) {
  const { t } = useAppTranslation()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  async function run(action: () => Promise<unknown>, done: string): Promise<boolean> {
    setBusy(true); setError(null); setNotice(null)
    try {
      await action()
      setNotice(done)
      onChanged()
      return true
    } catch (cause) {
      setError(refusalText(cause, t))
      return false
    } finally { setBusy(false) }
  }
  const status = <>
    {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </>
  return { busy, run, status }
}

/** A held account's old readings say nothing until it is verified. */
export const accountWindows = (account: ConversationAccountOption) => account.problem === 'needs_verification' ? [] : account.windows

/** The fullest window of each allowance an account has. */
export function AccountShare({ account, now, oneLine }: { account: ConversationAccountOption; now: number; /** Side by side where there is room. */ oneLine?: boolean }) {
  const { t } = useAppTranslation()
  const fullest = (['account', 'native', 'third_party'] as const).flatMap(group => accountWindows(account)
    .filter(window => window.group === group && window.utilization !== null && !windowExpired(window, now))
    .sort((a, b) => b.utilization! - a.utilization!)[0] ?? [])
  if (!fullest.length) return <span className="text-xs text-muted-foreground">{account.problem ? '' : t('conversation_ui.usage.unknown')}</span>
  return <span className={cn('flex flex-col items-end text-xs text-muted-foreground', oneLine && 'gap-x-3 whitespace-nowrap sm:flex-row')}>{fullest.map(window => <span key={window.id}>
    {window.group !== 'account' && `${t(`conversation_ui.accounts.pool_${window.group as 'native' | 'third_party'}`)} `}
    <span className={`tabular-nums ${window.utilization! >= 90 ? 'text-destructive' : ''}`}>{oneLine ? `${Math.round(window.utilization!)}%` : t('conversation_ui.usage.used', { pct: Math.round(window.utilization!) })}</span>
  </span>)}</span>
}

/**
 * The accounts that may be used, by ticking them: one is the only one used,
 * several are chosen among automatically. Nothing changes until it is saved.
 */
export function AccountTicks({ accounts, saved, initial, rules, offerEverywhere, busy, now, onSave, onCancel, children }: {
  accounts: ConversationAccountOption[]
  saved: CliAccountChoice | null
  /** Ticked to begin with where nothing is saved. */
  initial?: CliAccountRef[]
  /** The way to choose among several; without `editable` it is the CLI's. */
  rules: { base: CliAccountChoice | null; editable: boolean }
  /** Offers the choice for the person's other conversations too. */
  offerEverywhere?: boolean
  busy: boolean
  now: number
  onSave: (choice: CliAccountChoice, everywhere: boolean) => void
  onCancel: () => void
  children?: React.ReactNode
}) {
  const { t } = useAppTranslation()
  const present = (refs: CliAccountRef[]) => refs.filter(ref => accounts.some(account => account.account === ref))
  const [ticked, setTicked] = useState(() => present(!saved ? initial ?? [] : saved.mode === 'auto' ? saved.accounts : [saved.account]))
  const base: Omit<CliAutoAccountChoice, 'accounts'> = rules.base?.mode === 'auto' ? rules.base : { mode: 'auto', ...CLI_ACCOUNT_AUTO_DEFAULTS }
  const [way, setWay] = useState({ strategy: base.strategy, new_max_pct: base.new_max_pct, keep_max_pct: base.keep_max_pct })
  const [everywhere, setEverywhere] = useState(false)
  const several = ticked.length > 1
  const only = accounts.find(account => account.account === ticked[0])
  const choice: CliAccountChoice | null = several ? { mode: 'auto', accounts: ticked, ...way } : ticked[0] ? { mode: 'fixed', account: ticked[0] } : null
  return <div className="space-y-2 rounded-md bg-muted p-3 text-xs">
    <fieldset disabled={busy}><legend className="mb-1 text-muted-foreground">{t('conversation_ui.accounts.allowed')}</legend>
      {accounts.map(account => {
        const on = ticked.includes(account.account)
        return <label key={account.account} className="flex items-start gap-2 py-1">
          <input type="checkbox" className="mt-0.5 accent-primary" checked={on} disabled={Boolean(account.problem) && !on}
            onChange={() => setTicked(on ? ticked.filter(ref => ref !== account.account) : [...ticked, account.account])} />
          <span className="min-w-0 flex-1 break-words">{accountName(account, t)}
            {account.problem && <span className="block text-warning">{t(`conversation_ui.accounts.problem_${account.problem}`)}</span>}</span>
          <AccountShare account={account} now={now} />
        </label>
      })}
    </fieldset>
    <p aria-live="polite" className={choice ? 'text-primary' : 'text-warning'}>{several ? t('conversation_ui.accounts.effect_several', { count: ticked.length })
      : only ? t('conversation_ui.accounts.effect_one', { account: accountName(only, t) }) : t('conversation_ui.accounts.effect_none')}</p>
    {several && !rules.editable && <p className="text-muted-foreground">{t('conversation_ui.accounts.strategy_shared', { strategy: t(`conversation_ui.accounts.strategy_${way.strategy}`) })}</p>}
    {several && rules.editable && <>
      <Select ariaLabel={t('conversation_ui.accounts.strategy')} value={way.strategy} disabled={busy} overlay wrapLabels
        options={CLI_ACCOUNT_STRATEGIES.map(strategy => ({ value: strategy, label: t(`conversation_ui.accounts.strategy_${strategy}`), description: t(`conversation_ui.accounts.strategy_${strategy}_hint`) }))}
        onChange={value => setWay({ ...way, strategy: value as CliAccountStrategy })} />
      <details><summary className="cursor-pointer">{t('conversation_ui.accounts.limits')}</summary>
        <div className="mt-2 grid grid-cols-2 gap-2">
          {(['new_max_pct', 'keep_max_pct'] as const).map(key => <label key={key} className="space-y-1">
            <span className="block text-muted-foreground">{t(`conversation_ui.accounts.${key}`)}</span>
            <Input type="number" min={1} max={100} value={way[key]} disabled={busy}
              onChange={event => setWay({ ...way, [key]: Math.max(1, Math.min(100, Math.round(Number(event.target.value)) || 1)) })} />
          </label>)}
        </div>
      </details>
    </>}
    {/* One named account is this conversation's decision; only a choice among several can stand for others. */}
    {several && offerEverywhere && <label className="flex items-start gap-2">
      <input type="checkbox" className="mt-0.5 accent-primary" checked={everywhere} disabled={busy} onChange={event => setEverywhere(event.target.checked)} />
      <span>{t('conversation_ui.accounts.everywhere')}</span>
    </label>}
    {/* Stays in view while the panel scrolls: ticking changes nothing until this is pressed. */}
    <div className="sticky bottom-0 flex flex-wrap items-center gap-2 bg-muted py-1">
      <Button type="button" size="sm" disabled={busy || !choice} onClick={() => choice && onSave(choice, several && everywhere)}>{t('conversation_ui.accounts.save')}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{t('conversation_ui.accounts.cancel')}</Button>
      {children}
    </div>
  </div>
}

/** In an Agent's settings: follow what the conversation uses for this CLI, or name this Agent's own accounts. */
export function AgentAccountSetting({ entry, sessionId, scope, disabled, onChanged }: {
  entry: ConversationAgentAccounts; sessionId: string; scope: RequestOptions; disabled?: boolean; onChanged: () => void
}) {
  const { t } = useAppTranslation()
  const now = useQuotaClock()
  const { busy, run, status } = useAccountAction(onChanged)
  const own = hasOwnChoice(entry)
  const [editing, setEditing] = useState(false)
  const choice = own ? entry.choice : null
  const save = (next: CliAccountChoice | null) => run(() => agentsApi.saveConversationAccountChoice(entry.agent_id, sessionId, { scope: 'agent', choice: next }, scope),
    t('conversation_ui.accounts.saved'))
  const used = entry.accounts.filter(account => account.in_use).map(account => account.account)
  return <div className="space-y-2 text-xs">
    <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
      <span>{t('conversation_ui.accounts.account')}</span>
      <Select size="sm" overlay wrapLabels className="max-w-72" disabled={disabled || busy} ariaLabel={t('conversation_ui.accounts.choose', { agent: entry.runtime_name })}
        value={own || editing ? 'own' : 'follow'}
        options={[
          { value: 'follow', label: t('conversation_ui.accounts.follow'), description: choiceLabel(entry.cli_choice, entry.accounts, t) },
          { value: 'own', label: own ? t('conversation_ui.accounts.own_choice', { choice: choiceLabel(choice, entry.accounts, t) }) : t('conversation_ui.accounts.own') },
        ]}
        onChange={next => {
          if (next === 'own') { setEditing(true); return }
          setEditing(false)
          if (own) void save(null)
        }} />
      {own && !editing && <Button type="button" size="sm" variant="ghost" disabled={disabled || busy} onClick={() => setEditing(true)}>{t('conversation_ui.accounts.change')}</Button>}
    </div>
    {editing && <AccountTicks accounts={entry.accounts} saved={choice} initial={used} rules={{ base: entry.cli_choice?.mode === 'auto' ? entry.cli_choice : choice, editable: entry.cli_choice?.mode !== 'auto' }} busy={busy || Boolean(disabled)} now={now}
      onSave={next => void save(next).then(done => { if (done) setEditing(false) })} onCancel={() => setEditing(false)} />}
    {status}
  </div>
}
