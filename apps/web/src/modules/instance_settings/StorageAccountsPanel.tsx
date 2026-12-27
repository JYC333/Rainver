import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { HardDrive } from 'lucide-react'
import { toast } from 'sonner'
import type { OperationOutput, StorageAccount } from '@rainver/protocol'
import { fileStorageApi, quotaBytes, quotaText } from '../../api/fileStorage'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardTitle } from '../../components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { phoneCompact } from '../../components/ui/phoneCompact'
import { useAppTranslation } from '../../i18n'
import { formatBytes } from '../../i18n/format'
import { cn, errMsg } from '../../lib/utils'

type Accounts = OperationOutput<'file.storage.accounts'>
const TYPING_MS = 250

/** What each person's files take, and their limit. The server gives sums and counts only. */
export function StorageAccountsPanel() {
  const { t } = useAppTranslation()
  const [q, setQ] = useState('')
  const [data, setData] = useState<Accounts | null>(null)
  const [failed, setFailed] = useState(false)
  const [changing, setChanging] = useState<StorageAccount | null>(null)
  const read = useRef(0)

  const load = useCallback(async (words: string, from: Accounts | null = null) => {
    const turn = ++read.current
    try {
      const next = await fileStorageApi.accounts({ ...(words.trim() ? { q: words.trim() } : {}), ...(from?.next_cursor ? { cursor: from.next_cursor } : {}) })
      if (turn !== read.current) return
      setData(from ? { ...next, accounts: [...from.accounts, ...next.accounts.filter(account => !from.accounts.some(other => other.user_id === account.user_id))] } : next)
      setFailed(false)
    } catch {
      if (turn === read.current) setFailed(true)
    }
  }, [])
  useEffect(() => {
    const timer = window.setTimeout(() => void load(q), q ? TYPING_MS : 0)
    return () => { window.clearTimeout(timer); read.current++ }
  }, [load, q])

  const changed = (account: StorageAccount) =>
    setData(current => current && { ...current, accounts: current.accounts.map(other => other.user_id === account.user_id ? account : other) })

  return <Card>
    <CardTitle className="flex items-center gap-2"><HardDrive className="size-3.5" /> {t('file_storage.admin.title')}</CardTitle>
    <p className="mt-1 text-sm text-muted-foreground">{t('file_storage.admin.description')}</p>
    {data && <p className="text-sm text-muted-foreground">{t('file_storage.admin.default', { quota: formatBytes(data.default_quota_bytes) })}</p>}
    <Input type="search" className="mt-3 max-w-xs" value={q} maxLength={200} aria-label={t('file_storage.admin.search')} placeholder={t('file_storage.admin.search')} onChange={event => setQ(event.target.value)} />
    {failed && <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 text-sm">
      <span>{t('file_storage.admin.failed')}</span>
      <Button size="sm" variant="outline" className={phoneCompact} onClick={() => void load(q)}>{t('file_storage.retry')}</Button>
    </div>}
    {!data && !failed && <p role="status" className="mt-3 text-sm text-muted-foreground">{t('file_storage.admin.loading')}</p>}
    {data?.accounts.length === 0 && <p role="status" className="mt-3 text-sm text-muted-foreground">{t('file_storage.admin.none')}</p>}
    <ul className="mt-2 divide-y divide-border">
      {data?.accounts.map(account => {
        const over = account.used_bytes > account.quota_bytes, used = t('file_storage.admin.used', { used: formatBytes(account.used_bytes), quota: formatBytes(account.quota_bytes) })
        return <li key={account.user_id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
          <div className="min-w-0 flex-1 basis-52">
            <p className="break-words text-sm font-medium">{account.display_name}</p>
            <p className="break-all text-xs text-muted-foreground">{account.email}</p>
          </div>
          <div className="min-w-0 flex-1 basis-52 space-y-1">
            <p className={cn('flex flex-wrap items-center gap-2 text-sm', over && 'text-destructive')}>{used}{!account.is_default_quota && <Badge variant="muted">{t('file_storage.admin.own_limit')}</Badge>}</p>
            <div role="meter" aria-label={t('file_storage.admin.meter', { name: account.display_name })} aria-valuemin={0} aria-valuemax={account.quota_bytes}
              aria-valuenow={Math.min(account.used_bytes, account.quota_bytes)} aria-valuetext={used} className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div className={cn('h-full', over ? 'bg-destructive' : 'bg-primary')} style={{ width: `${Math.min(100, account.used_bytes / Math.max(account.quota_bytes, 1) * 100)}%` }} />
            </div>
            <p className="text-xs text-muted-foreground">
              {[t('file_storage.admin.files', { count: account.file_count }), ...(account.recycle_bin_bytes ? [t('file_storage.admin.bin', { size: formatBytes(account.recycle_bin_bytes) })] : [])].join(' · ')}
            </p>
          </div>
          <Button size="sm" variant="outline" className={phoneCompact} aria-label={t('file_storage.admin.change_named', { name: account.display_name })} onClick={() => setChanging(account)}>{t('file_storage.admin.change')}</Button>
        </li>
      })}
    </ul>
    {data?.next_cursor && <Button size="sm" variant="outline" className={phoneCompact} onClick={() => void load(q, data)}>{t('file_storage.more')}</Button>}
    {changing && <QuotaDialog account={changing} onClose={() => setChanging(null)} onSaved={changed} />}
  </Card>
}

function QuotaDialog({ account, onClose, onSaved }: { account: StorageAccount; onClose(): void; onSaved(account: StorageAccount): void }) {
  const { t } = useAppTranslation()
  const field = useId()
  const [text, setText] = useState(quotaText(account.quota_bytes))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const bytes = quotaBytes(text, account.quota_bytes)

  async function save(quota: number | null) {
    setSaving(true)
    setError('')
    try {
      const saved = await fileStorageApi.setQuota(account.user_id, quota, crypto.randomUUID())
      onSaved(saved)
      toast.success(t('file_storage.admin.saved', { name: saved.display_name, quota: formatBytes(saved.quota_bytes) }))
      onClose()
    } catch (failure) {
      setError(errMsg(failure))
      setSaving(false)
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose() }}>
    <DialogContent className="w-[calc(100%-2rem)] max-w-md">
      <DialogTitle className="pr-6">{t('file_storage.admin.change_title', { name: account.display_name })}</DialogTitle>
      <DialogDescription>{t('file_storage.admin.change_help')}</DialogDescription>
      <form className="mt-4 space-y-4" onSubmit={event => { event.preventDefault(); if (bytes !== null && !saving) void save(bytes) }}>
        <div className="space-y-1.5">
          <Label htmlFor={field}>{t('file_storage.admin.limit')}</Label>
          <Input id={field} inputMode="decimal" value={text} disabled={saving} aria-invalid={bytes === null} aria-describedby={`${field}-error`} onChange={event => setText(event.target.value)} />
          <p id={`${field}-error`} role="status" className="text-xs text-destructive">{bytes === null ? t('file_storage.admin.invalid') : error}</p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {!account.is_default_quota && <Button type="button" variant="outline" className={cn(phoneCompact, 'mr-auto')} disabled={saving} onClick={() => void save(null)}>{t('file_storage.admin.use_default')}</Button>}
          <Button type="button" variant="ghost" className={phoneCompact} disabled={saving} onClick={onClose}>{t('file_storage.admin.cancel')}</Button>
          <Button type="submit" className={phoneCompact} disabled={saving || bytes === null}>{t(saving ? 'file_storage.admin.saving' : 'file_storage.admin.save')}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
}
