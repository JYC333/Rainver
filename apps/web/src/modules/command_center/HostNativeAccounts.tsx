import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Ellipsis, Loader2, Plus } from 'lucide-react'
import { NATIVE_ACCOUNT_LIMIT, NativeAccountLabelSchema, baseInstallation, nativeAccountSupport } from '@rainver/protocol'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../../components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { Input } from '../../components/ui/input'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import type { Host, HostRuntimeDefinitionOption, HostRuntimeUsage, RuntimeInstallation } from '../../types/api'
import { newAgentWithRuntimePath } from './hostLinks'
import RuntimeAccountLink from './RuntimeAccountLink'
import RuntimeLoginActions, { type HostAgentLoginTarget } from './RuntimeLoginActions'

export type NativeAccountChange =
  | { action: 'add'; installation: string; label: string }
  | { action: 'update'; installation: string; label?: string; disabled?: boolean }
  | { action: 'remove'; installation: string }

type Account = RuntimeInstallation & { native_account: NonNullable<RuntimeInstallation['native_account']> }
export const isAddedAccount = (entry: RuntimeInstallation): entry is Account => entry.native_account !== undefined

/**
 * The vendor accounts added beside each copy's own login. Each has its own
 * login directory on the Host; adding or removing one never changes the login
 * the machine itself uses. An Agent uses one only by naming it.
 */
export default function HostNativeAccounts({ host, adapter, copies, accounts, manageable, usage, busy, targetInstallation, onChange, onLogin }: {
  host: Host
  adapter: HostRuntimeDefinitionOption
  copies: RuntimeInstallation[]
  accounts: Account[]
  manageable: boolean
  usage: ReadonlyMap<string, HostRuntimeUsage>
  busy: boolean
  targetInstallation?: string
  /** Resolves once the Host has answered; rejects with the reason it refused. */
  onChange: (change: NativeAccountChange, name: string) => Promise<void>
  onLogin: (installation: string, target: HostAgentLoginTarget) => void
}) {
  const { t } = useAppTranslation()
  const [naming, setNaming] = useState<{ base: string; account?: Account } | null>(null)
  const [removing, setRemoving] = useState<Account | null>(null)
  const targetRef = useRef<HTMLLIElement | null>(null)
  useEffect(() => {
    targetRef.current?.scrollIntoView?.({ block: 'center' })
    targetRef.current?.focus({ preventScroll: true })
  }, [targetInstallation])
  if (!copies.length) return null
  const support = nativeAccountSupport(host.capabilities_json?.native_accounts, adapter.runtime_key)
  const offline = host.status !== 'online'
  if (support !== 'supported' && !accounts.length) {
    return manageable ? (
      <details className="w-full text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer">{t('native_accounts.unavailable')}</summary>
        <p className="mt-1">{t(`native_accounts.reason.${support}`)}</p>
      </details>
    ) : null
  }
  return <div className="w-full space-y-2">
    {copies.map(copy => {
      const own = accounts.filter(entry => baseInstallation(entry.id) === copy.id)
      if (!own.length && !manageable) return null
      const full = own.length >= NATIVE_ACCOUNT_LIMIT
      return <div key={copy.id} className="space-y-1">
        {own.length > 0 && <ul aria-label={t('native_accounts.title', { copy: copy.id })} className="space-y-1">
          {own.map(entry => {
            const { label, disabled, identity_mismatch, identity_unconfirmed } = entry.native_account
            const target = entry.id === targetInstallation
            const status = disabled ? 'disabled' : identity_mismatch ? 'mismatch' : identity_unconfirmed ? 'unconfirmed' : entry.logged_in === null ? 'unknown' : entry.logged_in ? 'signed_in' : 'signed_out'
            return <li key={entry.id} ref={target ? targetRef : undefined} tabIndex={target ? -1 : undefined}
              data-runtime-installation={entry.id} data-recovery-target={target || undefined}
              className="rounded-md bg-muted px-2 py-1.5 data-[recovery-target=true]:ring-2 data-[recovery-target=true]:ring-primary">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 break-words text-sm font-medium [overflow-wrap:anywhere]">{label}</span>
                {copies.length > 1 && <span className="text-muted-foreground">{copy.id}</span>}
                <Badge variant={status === 'signed_in' ? 'success' : status === 'signed_out' || status === 'mismatch' || status === 'unconfirmed' ? 'warning' : 'outline'}>{t(`native_accounts.${status}`)}</Badge>
                {(usage.has(entry.id) || entry.reports_subscription_quota) && (
                  <RuntimeAccountLink usage={entry.logged_in === false ? undefined : usage.get(entry.id)} hostId={host.id} runtimeKey={adapter.runtime_key} installation={entry.id} />
                )}
                {manageable && <RuntimeLoginActions host={host} adapter={adapter} entry={entry} name={label} onLogin={onLogin} />}
                {adapter.remote_eligible !== false && support !== 'login_not_isolated' && !disabled && !identity_mismatch && !identity_unconfirmed && (
                  <Button asChild size="sm" variant="outline">
                    <SpaceLink to={newAgentWithRuntimePath({ host_id: host.id, runtime_key: adapter.runtime_key, installation: entry.id })}
                      aria-label={t('new_agent.from_host_aria', { installation: label, runtime: adapter.display_name, host: host.name })}>
                      {t('new_agent.from_host')}
                    </SpaceLink>
                  </Button>
                )}
                {manageable && <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="ghost" disabled={offline || busy} aria-label={t('native_accounts.more', { name: label, runtime: adapter.display_name, host: host.name })}><Ellipsis className="size-4" /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setNaming({ base: copy.id, account: entry })}>{t('native_accounts.rename')}</DropdownMenuItem>
                    {/* A refusal is already shown as a toast by the owner of the command. */}
                    <DropdownMenuItem onSelect={() => { void onChange({ action: 'update', installation: entry.id, disabled: !disabled }, label).catch(() => undefined) }}>{t(disabled ? 'native_accounts.enable' : 'native_accounts.disable')}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setRemoving(entry)}>{t('native_accounts.remove')}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>}
              </div>
              {support === 'login_not_isolated' && <p className="mt-1 text-muted-foreground">{t('native_accounts.not_isolated_help')}</p>}
              {support !== 'login_not_isolated' && (status === 'mismatch' || status === 'unconfirmed' || status === 'disabled') && <p className="mt-1 text-muted-foreground">{t(`native_accounts.${status}_help`)}</p>}
            </li>
          })}
        </ul>}
        {manageable && support === 'supported' && <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" disabled={offline || busy || full} onClick={() => setNaming({ base: copy.id })}
            aria-label={t('native_accounts.add_label', { copy: copy.id, runtime: adapter.display_name, host: host.name })}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}{t('native_accounts.add')}{copies.length > 1 && ` · ${copy.id}`}
          </Button>
          {full && <span className="text-muted-foreground">{t('native_accounts.limit', { count: NATIVE_ACCOUNT_LIMIT })}</span>}
        </div>}
      </div>
    })}
    {naming && <NameDialog
      key={naming.account?.id ?? naming.base}
      title={naming.account ? t('native_accounts.rename_title') : t('native_accounts.add_title', { runtime: adapter.display_name })}
      description={naming.account ? t('native_accounts.rename_description') : t('native_accounts.add_description', { host: host.name, copy: naming.base })}
      submitLabel={t(naming.account ? 'native_accounts.save' : 'native_accounts.add')}
      initial={naming.account?.native_account.label ?? ''}
      taken={accounts.filter(entry => baseInstallation(entry.id) === naming.base && entry.id !== naming.account?.id).map(entry => entry.native_account.label)}
      onClose={() => setNaming(null)}
      onSubmit={label => onChange(naming.account ? { action: 'update', installation: naming.account.id, label } : { action: 'add', installation: naming.base, label }, label)}
    />}
    {removing && <RemoveDialog account={removing} host={host.name} onClose={() => setRemoving(null)}
      onRemove={() => onChange({ action: 'remove', installation: removing.id }, removing.native_account.label)} />}
  </div>
}

function NameDialog({ title, description, submitLabel, initial, taken, onClose, onSubmit }: {
  title: string; description: string; submitLabel: string; initial: string; taken: string[]
  onClose: () => void; onSubmit: (label: string) => Promise<void>
}) {
  const { t } = useAppTranslation()
  const id = useId()
  const [value, setValue] = useState(initial)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const label = NativeAccountLabelSchema.safeParse(value)
  const duplicate = label.success && taken.some(name => name.toLowerCase() === label.data.toLowerCase())
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!label.success || duplicate || working) return
    if (label.data === initial) { onClose(); return }
    setWorking(true); setError(null)
    try { await onSubmit(label.data); onClose() } catch (caught) { setError(errMsg(caught)); setWorking(false) }
  }
  const problem = duplicate ? t('native_accounts.name_taken') : error
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="w-[calc(100%-2rem)] max-w-md">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      <form className="mt-4 space-y-3" onSubmit={event => void submit(event)}>
        <div className="space-y-1">
          <label htmlFor={id} className="text-sm font-medium">{t('native_accounts.name')}</label>
          <Input id={id} autoFocus autoComplete="off" maxLength={60} value={value} placeholder={t('native_accounts.name_placeholder')} aria-describedby={`${id}-hint`} aria-invalid={Boolean(problem) || undefined}
            onChange={event => { setValue(event.target.value); setError(null) }} />
          <p id={`${id}-hint`} className="text-xs text-muted-foreground">{t('native_accounts.name_hint')}</p>
          {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>{t('native_accounts.cancel')}</Button>
          <Button type="submit" disabled={!label.success || duplicate || working}>{working && <Loader2 className="size-4 animate-spin" />}{working ? t('native_accounts.working') : submitLabel}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
}

function RemoveDialog({ account, host, onClose, onRemove }: { account: Account; host: string; onClose: () => void; onRemove: () => Promise<void> }) {
  const { t } = useAppTranslation()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function remove() {
    setWorking(true); setError(null)
    try { await onRemove(); onClose() } catch (caught) { setError(errMsg(caught)); setWorking(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="w-[calc(100%-2rem)] max-w-md">
      <DialogHeader>
        <DialogTitle className="break-words [overflow-wrap:anywhere]">{t('native_accounts.remove_title', { name: account.native_account.label })}</DialogTitle>
        <DialogDescription>{t('native_accounts.remove_description', { host })}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>{t('native_accounts.cancel')}</Button>
        <Button variant="destructive" disabled={working} onClick={() => void remove()}>{working && <Loader2 className="size-4 animate-spin" />}{t(working ? 'native_accounts.working' : 'native_accounts.remove')}</Button>
      </div>
    </DialogContent>
  </Dialog>
}
