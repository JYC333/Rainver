import { useState } from 'react'
import { toast } from 'sonner'
import { hostsApi } from '../../api/client'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import type { Host } from '../../types/api'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'

/**
 * Where this host reaches the provider proxy. The effective address is the
 * one a dispatched run uses. This screen does not derive a second answer.
 */
export default function HostProxyAddress({
  host,
  onChanged,
}: {
  host: Host
  onChanged: () => void
}) {
  const { t } = useAppTranslation()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(host.provider_proxy_base_url ?? '')
  const [busy, setBusy] = useState(false)
  const effective = host.provider_proxy_effective_url ?? null

  async function save(next: string) {
    setBusy(true)
    try {
      await hostsApi.setProviderProxyUrl(host.id, next)
      setEditing(false)
      onChanged()
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setBusy(false)
    }
  }

  if (!editing) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">{t('command_center.proxy_label')}</span>
        {effective ? (
          <>
            <code className="max-w-full break-all font-mono">{effective}</code>
            <span className="text-muted-foreground">
              {host.provider_proxy_base_url ? t('command_center.proxy_set_for_host') : t('command_center.proxy_derived')}
            </span>
          </>
        ) : (
          <span className="max-w-full text-destructive">{t('command_center.proxy_missing')}</span>
        )}
        <Button size="sm" variant="ghost" onClick={() => { setValue(host.provider_proxy_base_url ?? ''); setEditing(true) }}>
          {host.provider_proxy_base_url ? t('command_center.proxy_change') : t('command_center.proxy_override')}
        </Button>
      </div>
    )
  }

  return (
    <div className="w-full space-y-1">
      <Label className="text-xs">{t('command_center.proxy_address_for_host')}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="w-full max-w-sm"
          value={value}
          disabled={busy}
          placeholder={effective ?? 'https://example.invalid/api/v1/provider-proxy'}
          onChange={e => setValue(e.target.value)}
        />
        <Button size="sm" onClick={() => save(value.trim())} disabled={busy}>{t('command_center.proxy_save')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setEditing(false)} disabled={busy}>{t('command_center.proxy_cancel')}</Button>
        {host.provider_proxy_base_url && (
          <Button size="sm" variant="ghost" onClick={() => save('')} disabled={busy}>
            {t('command_center.proxy_use_derived')}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('command_center.proxy_help')}</p>
    </div>
  )
}
