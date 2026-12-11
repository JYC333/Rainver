import { Badge } from '../../components/ui/badge'
import { useAppTranslation } from '../../i18n'
import type { ActivityInboxRecord, ActivitySourceType } from '../../types/api'
import type { readActivityPointers } from './activityPointers'

const SOURCE_COLORS: Record<ActivitySourceType, 'default' | 'secondary' | 'muted'> = {
  user_capture: 'default',
  web_capture: 'secondary',
  file_import: 'secondary',
  chat_message: 'secondary',
  external_chat: 'secondary',
  run_event: 'muted',
  system_event: 'muted',
  operational_alert: 'muted',
  project_folder_event: 'muted',
  external_source: 'secondary',
  source: 'secondary',
}

export function ActivityRecordBadges({ record, pointers }: {
  record: ActivityInboxRecord
  pointers: ReturnType<typeof readActivityPointers>
}) {
  const { t } = useAppTranslation()
  const { briefing, recommendation } = pointers
  const source = briefing ? t('activity_ui.queue.briefing')
    : recommendation ? t('activity_ui.queue.source_recommendation')
      : t(`activity_ui.source_type.${record.source_type}`, { defaultValue: record.source_type })

  return <>
    <Badge variant={SOURCE_COLORS[record.source_type] ?? 'secondary'}>{source}</Badge>
    <Badge variant="outline">{t(`activity_ui.status.${record.status}`, { defaultValue: record.status })}</Badge>
  </>
}
