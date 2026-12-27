import { useEffect, useState, type ReactNode } from 'react'
import { type CliAccountChoice, type ConversationAccountOption, type ConversationAgentAccounts, type IdleSummarySetting } from '@rainver/protocol'
import { ChevronDown } from 'lucide-react'
import { agentsApi, roomsApi, type RequestOptions } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import AccountVerification from '../usage/AccountVerification'
import { AccountShare, AccountTicks, accountName, accountWindows, choiceLabel, hasOwnChoice, useAccountAction } from './ConversationAccountChoice'
import { readingFreshness } from './quotaDismissal'
import { AccountUsage, UsageMeters, UsageTimes } from './UsageMeters'

type RefreshControl = (key: string, target: { host_id: string; runtime_key: string; installation: string }, account: string) => { button: ReactNode; status: ReactNode }

interface Shared {
  sessionId: string
  roomId: string
  scope: RequestOptions
  agents: Array<{ id: string; name: string }>
  now: number
  /** Opens this Agent's own settings, where it can be given other accounts. */
  onOpenAgent?: (agentId: string) => void
  onChanged: () => void
  refreshControl: RefreshControl
  /** What stands in for a reading no Host can give: the API plan this Agent's CLI is linked to, or that it has none. */
  linkedPlan: (agentId: string) => ReactNode
}

export interface CliGroup { key: string; title: string; copy: ConversationAgentAccounts['copy']; entries: [ConversationAgentAccounts, ...ConversationAgentAccounts[]] }

/** The Agents that share logins: one Host, one CLI, and the machine's own copy apart from Rainver's. */
export function cliGroups(entries: ConversationAgentAccounts[], t: ReturnType<typeof useAppTranslation>['t']): CliGroup[] {
  const groups = new Map<string, CliGroup>()
  for (const entry of entries) {
    const key = `${entry.host_id}:${entry.runtime_key}:${entry.copy}`
    const group = groups.get(key)
    if (group) group.entries.push(entry)
    else groups.set(key, { key, title: '', copy: entry.copy, entries: [entry] })
  }
  const all = [...groups.values()]
  return all.map(group => {
    const [first] = group.entries
    const twins = all.filter(other => other.entries[0].runtime_key === first.runtime_key)
    return { ...group, title: [first.runtime_name,
      ...(twins.some(other => other.copy !== group.copy) ? [t(`conversation_ui.accounts.copy_${group.copy}`)] : []),
      ...(twins.some(other => other.entries[0].host_id !== first.host_id) ? [first.host_name] : [])].join(' · ') }
  })
}

/** The Usage panel's accounts: each once, under its CLI, with who uses it. Which ones may be used is chosen once per CLI. */
export function ConversationAccounts({ groups, selectedAgents, ...shared }: Shared & { groups: CliGroup[]; selectedAgents: string[] }) {
  const addressed = (group: CliGroup) => group.entries.some(entry => selectedAgents.includes(entry.agent_id))
  return <>{[...groups].sort((a, b) => Number(addressed(b)) - Number(addressed(a))).map(group =>
    <CliAccounts key={group.key} title={group.title} entries={group.entries} {...shared} />)}</>
}

function CliAccounts({ title, entries, agents, roomId, sessionId, scope, now, onOpenAgent, onChanged, refreshControl, linkedPlan }: Shared & { title: string; entries: CliGroup['entries'] }) {
  const { t } = useAppTranslation()
  const [editing, setEditing] = useState(false)
  const { busy, run, status } = useAccountAction(onChanged)
  const [first] = entries
  const nameOf = (id: string) => agents.find(agent => agent.id === id)?.name ?? t('conversation_ui.usage.agent')
  const accounts = [...new Map([...entries].reverse().flatMap(entry => entry.accounts.map(account => [account.account, account] as const))).values()]
  const users = (account: ConversationAccountOption) => entries.filter(entry => entry.accounts.some(option => option.in_use && option.account === account.account))
  const used = accounts.filter(account => users(account).length), unused = accounts.filter(account => !users(account).length)
  const unplaced = entries.filter(entry => !entry.accounts.some(account => account.in_use))
  const choosable = accounts.length > 1
  const choice = first.cli_choice
  const save = async (next: CliAccountChoice | null, everywhere: boolean) => {
    if (await run(() => agentsApi.saveConversationAccountChoice(first.agent_id, sessionId, { scope: 'cli', choice: next, ...(everywhere ? { save_as_default: true } : {}) }, scope),
      t('conversation_ui.accounts.saved'))) setEditing(false)
  }
  const agentTag = (entry: ConversationAgentAccounts) => {
    const own = hasOwnChoice(entry)
    const label = <>{nameOf(entry.agent_id)}{own && <span className="text-primary"> · {t('conversation_ui.accounts.own')}</span>}</>
    return choosable && onOpenAgent
      ? <Button key={entry.agent_id} type="button" size="sm" variant="outline" className="h-auto min-h-6 max-w-full whitespace-normal rounded-full px-2 py-0.5 text-left font-normal"
          title={t('conversation_ui.accounts.open_agent', { agent: nameOf(entry.agent_id) })} onClick={() => onOpenAgent(entry.agent_id)}>{label}</Button>
      : <span key={entry.agent_id} className="break-words rounded-full bg-muted px-2 py-0.5 text-foreground">{label}</span>
  }
  const refreshOf = (account: ConversationAccountOption) => first.can_refresh && (!account.problem || account.problem === 'needs_verification')
    ? refreshControl(`${first.host_id}:${first.runtime_key}:${account.installation}`, { host_id: first.host_id, runtime_key: first.runtime_key, installation: account.installation }, accountName(account, t)) : null
  const problem = (account: ConversationAccountOption) => account.problem && <span className="block text-xs text-warning">{t(`conversation_ui.accounts.problem_${account.problem}`)}</span>
  const notes = (account: ConversationAccountOption, status: ReactNode, plan?: ReactNode) => <>
    {account.problem === 'needs_verification' && <AccountVerification url={account.verification_url} />}
    {plan || !account.problem && !account.windows.length && <p className="text-xs text-muted-foreground">{t('conversation_ui.usage.unknown')}</p>}
    {status}
  </>
  return <section aria-label={title} className="space-y-2 rounded-md border border-border p-2.5">
    <div className="flex items-center justify-between gap-2">
      <h3 className="min-w-0 break-words text-sm font-medium">{title}</h3>
      {choosable && <Button type="button" size="sm" variant="ghost" className="h-auto min-h-7 min-w-0 max-w-[60%] whitespace-normal px-2 text-right text-primary" aria-expanded={editing}
        aria-label={t('conversation_ui.accounts.choose', { agent: title })} aria-description={choiceLabel(choice, accounts, t)} onClick={() => setEditing(!editing)}>
        {choiceLabel(choice, accounts, t)}<ChevronDown className={cn('size-4 shrink-0', editing && 'rotate-180')} /></Button>}
    </div>
    {editing && <>
      {first.cli_source === 'default' && <p role="note" className="text-xs text-muted-foreground">{t('conversation_ui.accounts.from_default')}</p>}
      <AccountTicks accounts={accounts} saved={choice} rules={{ base: choice, editable: true }} offerEverywhere busy={busy} now={now}
        onSave={(next, everywhere) => void save(next, everywhere)} onCancel={() => setEditing(false)}>
        {choice && <Button type="button" size="sm" variant="ghost" className="h-auto min-h-8 whitespace-normal text-left" disabled={busy} onClick={() => void save(null, false)}>{t('conversation_ui.accounts.clear')}</Button>}
      </AccountTicks>
      {entries.some(hasOwnChoice) && <p role="note" className="text-xs text-muted-foreground">{t('conversation_ui.accounts.exceptions')}</p>}
    </>}
    {status}
    {used.map(account => {
      const refresh = refreshOf(account), plan = linkedPlan(users(account)[0]!.agent_id)
      return <AccountUsage key={account.account} name={accountName(account, t)} windows={accountWindows(account)} now={now} refresh={refresh?.button}
        users={<span role="group" aria-label={t('conversation_ui.accounts.used_by')} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 text-xs">{users(account).map(agentTag)}</span>}>
        {problem(account)}{notes(account, refresh?.status, plan)}
      </AccountUsage>
    })}
    {unused.map(account => {
      const refresh = refreshOf(account), windows = accountWindows(account)
      return <details key={account.account}>
        <summary className="cursor-pointer text-xs"><span className="inline-flex w-[calc(100%-1.25rem)] items-start justify-between gap-2 align-top">
          <span className="min-w-0 break-words">{accountName(account, t)} <span className="text-muted-foreground">· {t('conversation_ui.accounts.unused')}</span>
            {windows.some(window => readingFreshness(window.checked_at, now) === 'stale') && <span className="text-warning"> · {t('conversation_ui.usage.stale')}</span>}{problem(account)}</span>
          <AccountShare account={account} now={now} oneLine /></span></summary>
        <div className="mt-1.5 flex items-start gap-2"><div className="min-w-0 flex-1 space-y-1.5">
          {windows.length > 0 && <><UsageMeters windows={windows} now={now} /><UsageTimes windows={windows} now={now} /></>}
          {notes(account, refresh?.status)}
        </div>{refresh?.button}</div>
      </details>
    })}
    {unplaced.length > 0 && <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"><span>{t('conversation_ui.accounts.unplaced')}</span>{unplaced.map(agentTag)}</div>}
    <LongConversations entries={entries} agents={agents} roomId={roomId} sessionId={sessionId} scope={scope} onChanged={onChanged} />
  </section>
}

/** Summaries of long conversations, set for all of `entries`: the Agents of one CLI. `cli` names it on a card that is not its own. */
export function LongConversations({ entries, agents, roomId, sessionId, scope, onChanged, cli }: Pick<Shared, 'agents' | 'roomId' | 'sessionId' | 'scope' | 'onChanged'> & { entries: CliGroup['entries']; cli?: string }) {
  const { t } = useAppTranslation()
  const { busy, run, status } = useAccountAction(onChanged)
  const [first] = entries
  const shown = entries.find(entry => entry.idle_summary.enabled) ?? first
  const nameOf = (id: string) => agents.find(agent => agent.id === id)?.name ?? t('conversation_ui.usage.agent')
  return <>{status}<IdleSummary cli={cli} entry={shown} mixed={entries.some(entry => entry.idle_summary.enabled !== shown.idle_summary.enabled)} agents={entries.map(entry => ({ id: entry.agent_id, name: nameOf(entry.agent_id), ready: entry.can_summarize }))} busy={busy}
    onSave={(setting, asDefault) => void run(() => agentsApi.saveConversationIdleSummary(first.agent_id, sessionId, { setting, ...(asDefault ? { save_as_default: true } : {}) }, scope), t('conversation_ui.accounts.saved_summary'))}
    onCompact={agentId => void run(() => roomsApi.compactAgentContext(roomId, agentId, sessionId, scope), t('conversation_ui.accounts.compact_started'))} /></>
}

function IdleSummary({ cli, entry, mixed, agents, busy, onSave, onCompact }: {
  cli?: string; /** Whose setting is shown: it is saved for all of `agents`, the Agents on this CLI. */
  entry: ConversationAgentAccounts; /** Set per Agent before, and not alike. */ mixed: boolean; agents: Array<{ id: string; name: string; ready: boolean }>
  busy: boolean; onSave: (setting: IdleSummarySetting, asDefault: boolean) => void; onCompact: (agentId: string) => void
}) {
  const { t } = useAppTranslation()
  const setting = entry.idle_summary
  const [tokens, setTokens] = useState(String(Math.round(setting.min_tokens / 1000)))
  useEffect(() => setTokens(String(Math.round(setting.min_tokens / 1000))), [setting.min_tokens])
  const minimum = Math.max(10, Math.min(2000, Math.round(Number(tokens)) || 200)) * 1000
  return <details className="text-xs" open={setting.enabled || undefined}>
    <summary className="cursor-pointer font-medium">{t('conversation_ui.accounts.long')}{cli && ` · ${cli}`}</summary>
    <div className="mt-2 space-y-2">
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-primary" ref={node => { if (node) node.indeterminate = mixed }} checked={setting.enabled && !mixed} disabled={busy || (!entry.idle_summary_available && !setting.enabled)}
          onChange={event => onSave({ enabled: event.target.checked, min_tokens: minimum }, false)} />
        <span>{t('conversation_ui.accounts.idle')}<span className="block text-muted-foreground">
          {entry.idle_summary_available ? t('conversation_ui.accounts.idle_hint') : t('conversation_ui.accounts.idle_unavailable')}</span></span>
      </label>
      {setting.enabled && <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1"><span className="block text-muted-foreground">{t('conversation_ui.accounts.idle_min')}</span>
          <Input type="number" className="w-24" min={10} max={2000} value={tokens} disabled={busy} onChange={event => setTokens(event.target.value)} /></label>
        <Button type="button" size="sm" variant="outline" disabled={busy || minimum === setting.min_tokens} onClick={() => onSave({ enabled: true, min_tokens: minimum }, false)}>{t('conversation_ui.accounts.save')}</Button>
        {entry.idle_summary_source === 'conversation' && <Button type="button" size="sm" variant="ghost" disabled={busy}
          onClick={() => onSave({ enabled: true, min_tokens: minimum }, true)}>{t('conversation_ui.accounts.idle_everywhere')}</Button>}
      </div>}
      <div><div className="flex flex-wrap gap-2">{agents.map(agent => <Button key={agent.id} type="button" size="sm" variant="outline" className="h-auto min-h-8 whitespace-normal" disabled={busy || !agent.ready} onClick={() => onCompact(agent.id)}>
          {agents.length > 1 ? t('conversation_ui.accounts.compact_agent', { agent: agent.name }) : t('conversation_ui.accounts.compact')}</Button>)}</div>
        <p className="mt-1 text-muted-foreground">{t('conversation_ui.accounts.compact_hint')}</p></div>
    </div>
  </details>
}
