import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'

export default function SavedRefreshError({ onRetry }: { onRetry: () => void }) {
  const { t } = useAppTranslation()
  return <div role="alert" className="flex items-center gap-3 text-sm">
    {t('board_ui.saved_refresh_failed')}
    <Button size="sm" variant="outline" onClick={onRetry}>{t('board_ui.retry_read')}</Button>
  </div>
}
