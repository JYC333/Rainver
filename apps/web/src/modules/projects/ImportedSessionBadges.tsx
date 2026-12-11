import { AlertTriangle } from 'lucide-react'
import { Badge } from '../../components/ui/badge'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import type { ImportedSession } from '../../types/api'
import { isImportedSessionBusy } from './ImportedSessionReadNotice'

type SessionStatus = Pick<ImportedSession, 'visibility' | 'source_state' | 'runtime_key' | 'load_state' | 'last_error'>

export function ImportedSessionBadges({ session, readOnly = false, compact = false }: {
  session: SessionStatus
  readOnly?: boolean
  compact?: boolean
}) {
  const { t } = useAppTranslation()
  const className = compact ? 'text-[11px]' : undefined

  return <>
    {readOnly && <Badge variant="outline" className={className}>{t('conversation_ui.imported.badge_read_only')}</Badge>}
    {session.visibility === 'private' && <Badge variant="outline" className={className}>{t('conversation_ui.imported.badge_private')}</Badge>}
    {session.load_state === 'partial' && (
      <Badge variant="outline" className={className}>
        {isImportedSessionBusy(session) ? t('conversation_ui.imported.session_busy') : t('conversation_ui.imported.badge_partial')}
      </Badge>
    )}
    {session.source_state === 'gone' && (
      <Badge variant="outline" className={cn('gap-1', className)}>
        <AlertTriangle aria-hidden="true" className="size-3" />
        {t('conversation_ui.imported.badge_gone')}
      </Badge>
    )}
  </>
}
