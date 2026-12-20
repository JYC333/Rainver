import { useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { hostsApi } from '../../api/client'
import { useAppTranslation } from '../../i18n'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { errMsg } from '../../lib/utils'
import { SpaceLink } from '../../core/spaceNav'
import { nativeSourceText } from '../providers/nativeSource'
import type { HostRuntimeProvisioningStatus } from '../../types/api'

function healthKey(status: HostRuntimeProvisioningStatus['installation']) {
  if (status.state === 'failed') return 'failed'
  if (status.state === 'ready' && status.active_version === status.desired_version) return 'healthy'
  return status.state === 'ready' ? 'waiting' : 'pending'
}

/**
 * Presentational: the Hosts page owns the one refresh loop and hands this
 * panel the status it already fetched, so a page showing the Server Runtime
 * issues a single poll rather than one per panel.
 */
export default function ServerRuntimeProvisioningPanel({
  hostId,
  hostName,
  canRetry,
  status,
  error,
  loading,
  onRefresh,
}: {
  hostId: string
  hostName: string
  canRetry: boolean
  status: HostRuntimeProvisioningStatus | null
  error: string | null
  loading: boolean
  onRefresh: () => Promise<void> | void
}) {
  const { t } = useAppTranslation()
  const [retrying, setRetrying] = useState(false)

  async function retry() {
    if (retrying) return
    setRetrying(true)
    try {
      await hostsApi.retryServerRuntimeProvisioning(hostId)
      toast.success(t('server_runtime_ui.retry_queued'))
      await onRefresh()
    } catch (caught) {
      toast.error(errMsg(caught))
    } finally {
      setRetrying(false)
    }
  }

  const installation = status?.installation
  const native = nativeSourceText(t, status && {
    hostName, hostKind: 'server', runtimeKey: 'opencode', runtimeName: 'OpenCode',
    installation: { id: 'managed', version: status.installation.active_version, logged_in: status.native_account.logged_in, login_unshareable: status.native_account.login_unshareable, native_model_count: null },
  })
  const healthy = installation?.state === 'ready' && installation.active_version === installation.desired_version
  const badgeVariant = installation?.state === 'failed'
    ? 'destructive'
    : healthy ? 'success' : 'warning'

  return (
    <section className="w-full space-y-1.5 border-t border-border pt-2" aria-label={t('server_runtime_ui.title')}>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium">OpenCode</span>
        {installation && <Badge variant={badgeVariant}>{t(`server_runtime_ui.${healthKey(installation)}`)}</Badge>}
        {/* The Hosts page keeps the last good status when a read fails, because
            "could not ask again" is not "the copy disappeared" — but then the
            error branch below is unreachable and the badge silently claims to
            be current. Say the status is stale right where it is read. */}
        {installation && error && (
          <span className="text-destructive" role="status">{t('server_runtime_ui.stale', { detail: error })}</span>
        )}
        {installation && <span className="text-muted-foreground">{t('server_runtime_ui.state', { state: t(`execution_target.state_${installation.state}`, { defaultValue: installation.state }) })}</span>}
        {(loading || retrying) && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 px-1.5"
          aria-label={t('server_runtime_ui.refresh')}
          onClick={() => { void onRefresh() }}
          disabled={loading || retrying}
        >
          <RefreshCw className="size-3" />
        </Button>
      </div>
      {installation ? (
        <>
          <p className="text-xs text-muted-foreground">
            {t('server_runtime_ui.versions', {
              desired: installation.desired_version,
              installed: installation.installed_version ?? t('server_runtime_ui.none'),
              active: installation.active_version ?? t('server_runtime_ui.not_reported'),
            })}
          </p>
          {/* Where the login happens, in the words the Agent and Space pages use for the same copy. */}
          <p className="text-sm text-muted-foreground"><span className="text-foreground">{native.label}</span> — {native.hint}</p>
          {status.native_account.login_unshareable && (
            <SpaceLink to="/providers" className="text-sm underline underline-offset-2">{t('model_source.manage_services')}</SpaceLink>
          )}
          {installation.error && <p className="text-xs text-destructive">{installation.error}</p>}
          {installation.state === 'failed' && canRetry && (
            <Button type="button" size="sm" variant="outline" onClick={() => void retry()} disabled={retrying}>
              {t('server_runtime_ui.retry')}
            </Button>
          )}
        </>
      ) : error ? (
        <div className="flex items-center gap-2 text-xs text-destructive">
          <span>{t('server_runtime_ui.load_failed', { detail: error })}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => { void onRefresh() }}>{t('server_runtime_ui.retry_status')}</Button>
        </div>
      ) : <p className="text-xs text-muted-foreground">{t('server_runtime_ui.loading')}</p>}
    </section>
  )
}
