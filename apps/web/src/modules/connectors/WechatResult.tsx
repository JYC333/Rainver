import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { wechatConnectorApi } from '../../api/notifications'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { useAppTranslation } from '../../i18n'

export function WechatResult({ id }: { id: string }) {
  const { t } = useAppTranslation()
  const [result, setResult] = useState<Awaited<ReturnType<typeof wechatConnectorApi.result>>>()
  const [unavailable, setUnavailable] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void wechatConnectorApi.result(id, controller.signal).then(
      data => { if (!controller.signal.aborted) setResult(data) },
      () => { if (!controller.signal.aborted) setUnavailable(true) },
    )
    return () => controller.abort()
  }, [id])

  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4 md:p-6">
      <Button asChild size="sm" variant="outline"><Link to="/connectors">{t('notifications.resultBack')}</Link></Button>
      <h1 className="text-xl font-semibold">{t('notifications.resultTitle')}</h1>
      {unavailable && <p role="alert">{t('notifications.resultUnavailable')}</p>}
      {!unavailable && !result && <p role="status">{t('notifications.loading')}</p>}
      {result && result.items.length === 0 && <p role="status">{t('notifications.resultEmpty')}</p>}
      {result?.items.map((item, index) => (
        <Card key={index} className="space-y-2 break-words p-4">
          {item.title && <h2 className="font-medium">{item.title}</h2>}
          {item.space && <p className="text-xs text-muted-foreground">{item.space}</p>}
          <p className="whitespace-pre-wrap text-sm">{item.text}</p>
        </Card>
      ))}
    </main>
  )
}
