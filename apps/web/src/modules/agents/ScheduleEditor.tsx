import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import type { ScheduleEditorMode, ScheduleEditorValue } from './scheduleEditorState'
export {
  isScheduleEditorValueValid,
  scheduleConfigFromEditor,
  scheduleEditorFromConfig,
  type ScheduleEditorValue,
} from './scheduleEditorState'
import { SCHEDULE_CADENCES } from './scheduleEditorState'
import { useAppTranslation } from '../../i18n'

/**
 * The stored config may carry a `timezone` the editor preserves but does not
 * edit. Do not call the hour UTC when that timezone is set.
 */
function hourTimezone(value: ScheduleEditorValue): string {
  const timezone = value.preserved?.timezone
  return typeof timezone === 'string' && timezone.trim() ? timezone.trim() : 'UTC'
}

export function ScheduleEditorFields({
  value,
  onChange,
}: {
  value: ScheduleEditorValue
  onChange: (value: ScheduleEditorValue) => void
}) {
  const { t } = useAppTranslation()
  const hour = t('schedule_editor.hour', { timezone: hourTimezone(value) })
  return (
    <>
      <div className="space-y-1.5">
        <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('schedule_editor.cadence')}</label>
        <Select
          ariaLabel={t('schedule_editor.cadence')}
          value={value.mode}
          onChange={mode => onChange({ ...value, mode: mode as ScheduleEditorMode })}
          options={SCHEDULE_CADENCES.map(value => ({ value, label: t(`schedule_editor.${value}`) }))}
        />
      </div>
      {value.mode === 'daily' && (
        <div className="space-y-1.5">
          <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{hour}</label>
          <Input
            aria-label={hour}
            type="number"
            min={0}
            max={23}
            required
            value={value.dailyHour}
            onChange={event => onChange({ ...value, dailyHour: event.target.value })}
            className="w-24"
          />
        </div>
      )}
      {value.mode === 'interval' && (
        <div className="space-y-1.5">
          <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('schedule_editor.interval_hours')}</label>
          <Input
            aria-label={t('schedule_editor.interval_hours')}
            type="number"
            min={1}
            step={1}
            required
            value={value.intervalHours}
            onChange={event => onChange({ ...value, intervalHours: event.target.value })}
            className="w-24"
          />
        </div>
      )}
      {value.mode === 'cron' && (
        <div className="space-y-1.5">
          <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('schedule_editor.cron_expression')}</label>
          <Input
            aria-label={t('schedule_editor.cron_expression')}
            required
            value={value.cron}
            onChange={event => onChange({ ...value, cron: event.target.value })}
            className="font-mono"
          />
        </div>
      )}
      {value.mode !== 'manual' && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={value.enabled}
            onChange={event => onChange({ ...value, enabled: event.target.checked })}
          />
          {t('schedule_editor.enabled')}
        </label>
      )}
    </>
  )
}
