import { useEffect, useRef, useState } from 'react'
import { SpaceLink } from '../../core/spaceNav'
import type { WechatConnectorStatus } from '@rainver/protocol'
import { projectNotificationApi, wechatConnectorApi } from '../../api/notifications'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import { sessionEpoch } from '../../lib/sessionResidue'
import { errMsg } from '../../lib/utils'

export function ProjectNotificationsDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const { t } = useAppTranslation()
  const [wechat, setWechat] = useState<boolean>()
  const [status, setStatus] = useState<WechatConnectorStatus>()
  const [preferenceFailed, setPreferenceFailed] = useState(false)
  const [connectorFailed, setConnectorFailed] = useState(false)
  const [preferenceAttempt, setPreferenceAttempt] = useState(0)
  const [connectorAttempt, setConnectorAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirming, setConfirming] = useState(false)
  const scope = useRef<AbortController | null>(null)
  const loadFailed = preferenceFailed || connectorFailed

  useEffect(() => {
    const controller = new AbortController()
    const epoch = sessionEpoch()
    const isCurrent = () => !controller.signal.aborted && epoch === sessionEpoch()
    void wechatConnectorApi.state(controller.signal).then(
      state => { if (isCurrent()) setStatus(state.status) },
      () => { if (isCurrent()) setConnectorFailed(true) },
    )
    return () => controller.abort()
  }, [connectorAttempt])

  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    const epoch = sessionEpoch()
    const isCurrent = () => !controller.signal.aborted && epoch === sessionEpoch()
    void projectNotificationApi.get(projectId, controller.signal).then(
      preferences => {
        if (isCurrent()) {
          setWechat(preferences.wechat)
          setConfirming(false)
        }
      },
      () => { if (isCurrent()) setPreferenceFailed(true) },
    )
    return () => controller.abort()
  }, [projectId, preferenceAttempt])

  function retryPreference() {
    setWechat(undefined)
    setPreferenceFailed(false)
    setPreferenceAttempt(attempt => attempt + 1)
  }

  function retryRead() {
    if (preferenceFailed) retryPreference()
    if (connectorFailed) {
      setConnectorFailed(false)
      setConnectorAttempt(attempt => attempt + 1)
    }
  }

  useEffect(() => {
    if (!confirming) return
    const epoch = sessionEpoch()
    const onOnline = () => { if (epoch === sessionEpoch()) retryPreference() }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [confirming])

  async function toggle(enabled: boolean) {
    const controller = scope.current
    const epoch = sessionEpoch()
    const isCurrent = () => controller && !controller.signal.aborted && epoch === sessionEpoch()
    setBusy(true)
    setError('')
    try {
      const preferences = await projectNotificationApi.set(projectId, enabled)
      if (isCurrent()) setWechat(preferences.wechat)
    } catch (failure) {
      if (!isCurrent()) return
      setError(errMsg(failure))
      const status = (failure as { status?: number } | null)?.status
      if (!status || status >= 500) {
        setConfirming(true)
        retryPreference()
      }
    } finally {
      if (isCurrent()) setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="w-[calc(100%-2rem)] max-w-md">
        <DialogHeader>
          <DialogTitle>{t('notifications.projectTitle')}</DialogTitle>
          <DialogDescription>{t('notifications.projectDescription')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <p className="text-sm">{t('notifications.inApp')}</p>
          {wechat === undefined ? (
            (confirming || !loadFailed) && <p role="status" className="text-sm">{t(confirming ? 'notifications.confirmingPreference' : 'notifications.loading')}</p>
          ) : (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 accent-primary" checked={wechat} disabled={busy} onChange={event => void toggle(event.target.checked)} />
              {t('notifications.projectWechat')}
            </label>
          )}
          {status && <p className="text-sm" role="status">
            {t(status === 'connected' ? 'notifications.projectConnected' : 'notifications.projectNotReady')}
          </p>}
          {loadFailed && (
            <div className="space-y-2">
              <p role="alert" className="text-sm text-destructive">{t('notifications.loadFailed')}</p>
              <Button variant="outline" size="sm" disabled={busy} onClick={retryRead}>{t('notifications.retry')}</Button>
            </div>
          )}
          <Button asChild variant="outline" size="sm"><SpaceLink to="/connectors">{t('nav.connectors')}</SpaceLink></Button>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
      </DialogContent>
    </Dialog>
  )
}
