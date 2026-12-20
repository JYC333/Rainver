import { useEffect, useRef, useState } from 'react'
import { SpaceLink as Link } from '../../core/spaceNav'
import { dailyReportApi } from '../../api/client'
import { useAppTranslation } from '../../i18n'
import { scheduleRuleText } from '../../i18n/scheduleRuleText'
import type {
  DailyCaptureReportSettingOut,
  DailyReportRunResponse,
  DailyReportArtifactItem,
} from '../../types/api'
import { Input } from '../../components/ui/input'
import { Button } from '../../components/ui/button'
import { formatDateTime } from '../../i18n/format'

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === 'string') return e
  return 'Unknown error'
}

export default function DailyReportSettingsPage() {
  const { t } = useAppTranslation()
  const [setting, setSetting] = useState<DailyCaptureReportSettingOut | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [running, setRunning] = useState(false)
  const [lastRun, setLastRun] = useState<DailyReportRunResponse | null>(null)
  const [reports, setReports] = useState<DailyReportArtifactItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)

  const [reportsFailed, setReportsFailed] = useState(false)
  const reportRequest = useRef(0)

  async function loadReports() {
    const request = ++reportRequest.current
    setReportsFailed(false)
    try {
      const rows = await dailyReportApi.listReports(5)
      if (request === reportRequest.current) setReports(rows)
    } catch {
      if (request === reportRequest.current) setReportsFailed(true)
    }
  }

  useEffect(() => {
    let current = true
    void dailyReportApi.getSettings()
      .then(s => { if (current) setSetting(s) })
      .catch(e => { if (current) setError(errMsg(e)) })
      .finally(() => { if (current) setLoading(false) })
    void loadReports()
    return () => {
      current = false
      reportRequest.current++
    }
  }, [])

  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  function showToast(msg: string) {
    clearTimeout(toastTimer.current)
    setToast(msg)
    toastTimer.current = setTimeout(() => setToast(null), 3000)
  }

  async function toggleEnabled() {
    if (!setting) return
    setSaving(true)
    setError(null)
    try {
      const updated = await dailyReportApi.updateSettings({ enabled: !setting.enabled })
      setSetting(updated)
      showToast(updated.enabled ? 'Daily Report enabled.' : 'Daily Report disabled.')
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setSaving(false)
    }
  }

  /** Resolves whether the server took the schedule, so the editor keeps unsaved input on failure. */
  async function saveSchedule(local_time: string, timezone: string): Promise<boolean> {
    setSaving(true)
    setError(null)
    try {
      const updated = await dailyReportApi.updateSettings({ local_time, timezone })
      setSetting(updated)
      showToast('Schedule saved.')
      return true
    } catch (e) {
      setError(errMsg(e))
      return false
    } finally {
      setSaving(false)
    }
  }

  async function toggleExperienceProposals() {
    if (!setting) return
    setSaving(true)
    setError(null)
    try {
      const updated = await dailyReportApi.updateSettings({
        create_experience_proposals: !setting.create_experience_proposals,
      })
      setSetting(updated)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setSaving(false)
    }
  }

  async function toggleMemoryProposals() {
    if (!setting) return
    setSaving(true)
    setError(null)
    try {
      const updated = await dailyReportApi.updateSettings({
        create_memory_proposals: !setting.create_memory_proposals,
      })
      setSetting(updated)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setSaving(false)
    }
  }

  async function runNow() {
    setRunning(true)
    setError(null)
    try {
      // No date: the server reports the last complete day of the configured timezone.
      const result = await dailyReportApi.run({})
      setLastRun(result)
      void loadReports()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setRunning(false)
    }
  }

  if (loading) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>
  if (!setting) return <div className="p-4 text-sm text-destructive">{error || 'Failed to load settings.'}</div>

  return (
    <div className="max-w-xl mx-auto p-4 space-y-6">
      {toast && (
        <div className="fixed top-4 right-4 bg-card border border-success/40 text-success text-sm px-4 py-2 rounded shadow z-50">
          {toast}
        </div>
      )}

      <div>
        <h1 className="text-lg font-semibold">Daily Capture Report</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Automatically generate a structured daily report from your captures.
          When enabled, the scheduled report runs at your configured local time each day.
          Experience and memory proposals are optional and require your review.
        </p>
      </div>

      {error && (
        <div className="text-sm text-destructive bg-destructive/10 border border-destructive/25 rounded p-2">
          {error}
        </div>
      )}

      {/* Enable toggle */}
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-medium">Enable scheduled report</div>
          <div className="text-xs text-muted-foreground">Run automatically at your configured time</div>
        </div>
        <button
          role="switch" aria-label="Enable scheduled report" aria-checked={setting.enabled}
          onClick={toggleEnabled}
          disabled={saving}
          className={`relative inline-flex shrink-0 ml-2 h-6 w-11 items-center rounded-full transition-colors ${
            setting.enabled ? 'bg-primary' : 'bg-muted-foreground'
          } disabled:opacity-75`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-background transition-transform ${
              setting.enabled ? 'translate-x-6' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {/* Schedule: a trigger rule set in conversation is shown with what each trigger reports; saving a time replaces it. */}
      {setting.schedule && <div className="rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground" data-testid="daily-report-rule">
        <p>{t('schedule_rule.label')}: <span className="text-foreground">{scheduleRuleText(setting.schedule, t)}</span></p>
        <p>{t('schedule_rule.report_window')}</p>
      </div>}
      <ScheduleEditor
        localTime={setting.local_time}
        timezone={setting.timezone}
        onSave={saveSchedule}
        disabled={saving}
      />

      {/* Proposal toggles */}
      <div className="space-y-3">
        <div className="text-sm font-medium">Proposal outputs</div>
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm">Create experience proposals</div>
            <div className="text-xs text-muted-foreground">Default on. Proposals require your review before being saved.</div>
          </div>
          <button
            role="switch" aria-label="Create experience proposals" aria-checked={setting.create_experience_proposals}
            onClick={toggleExperienceProposals}
            disabled={saving}
            className={`relative inline-flex shrink-0 ml-2 h-6 w-11 items-center rounded-full transition-colors ${
              setting.create_experience_proposals ? 'bg-primary' : 'bg-muted-foreground'
            } disabled:opacity-75`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-background transition-transform ${
                setting.create_experience_proposals ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm">Create memory proposals</div>
            <div className="text-xs text-muted-foreground">Default off. Memory proposals require your review before being saved.</div>
          </div>
          <button
            role="switch" aria-label="Create memory proposals" aria-checked={setting.create_memory_proposals}
            onClick={toggleMemoryProposals}
            disabled={saving}
            className={`relative inline-flex shrink-0 ml-2 h-6 w-11 items-center rounded-full transition-colors ${
              setting.create_memory_proposals ? 'bg-primary' : 'bg-muted-foreground'
            } disabled:opacity-75`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-background transition-transform ${
                setting.create_memory_proposals ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>
      </div>

      {/* Manual run */}
      <div className="border-t border-border pt-4 space-y-3">
        <div className="text-sm font-medium">{t('digest_reports.daily_run_title')}</div>
        <p className="text-xs text-muted-foreground">{t('digest_reports.daily_run_hint', { timezone: setting.timezone || 'UTC' })}</p>
        <Button
          onClick={runNow}
          disabled={running}
        >
          {running ? 'Generating…' : 'Generate now'}
        </Button>

        {lastRun && (
          <div role="status" className="text-sm text-muted-foreground">
            {t(lastRun.status === 'completed' ? 'digest_reports.daily_run_ready' : 'digest_reports.daily_run_requested')}
          </div>
        )}
      </div>

      {/* Recent reports */}
      {(reports.length > 0 || reportsFailed) && (
        <div className="border-t border-border pt-4 space-y-2">
          <div className="text-sm font-medium">{t('digest_reports.daily_recent_reports')}</div>
          {reportsFailed && (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-sm text-destructive">{t('digest_reports.daily_reports_load_failed')}</p>
              <Button size="sm" variant="outline" onClick={() => void loadReports()}>{t('pagination.retry')}</Button>
            </div>
          )}
          {reports.map(r => (
            <div key={r.id} className="flex items-center justify-between text-sm">
              <span className="text-foreground">{r.report_date || r.title}</span>
              <Link to={`/artifacts/${r.id}`} className="text-primary underline text-xs">
                View
              </Link>
            </div>
          ))}
        </div>
      )}

      {setting.last_report_date && (
        <div className="text-xs text-muted-foreground">Last report: {setting.last_report_date}</div>
      )}
      {setting.next_run_at && (
        <div className="text-xs text-muted-foreground">
          Next scheduled run: {formatDateTime(setting.next_run_at)}
        </div>
      )}
    </div>
  )
}

function ScheduleEditor({
  localTime,
  timezone,
  onSave,
  disabled,
}: {
  localTime: string
  timezone: string
  onSave: (time: string, tz: string) => Promise<boolean>
  disabled: boolean
}) {
  const [time, setTime] = useState(localTime)
  const [tz, setTz] = useState(timezone)
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    setTime(localTime)
    setTz(timezone)
    setDirty(false)
  }, [localTime, timezone])

  return (
    <div className="space-y-2">
      <div className="text-sm font-medium">Schedule</div>
      <div className="flex flex-wrap gap-3 items-end">
        <div>
          <label htmlFor="report-time" className="text-xs text-muted-foreground">Time (HH:MM)</label>
          <Input id="report-time"
            type="time"
            value={time}
            disabled={disabled}
            onChange={e => { setTime(e.target.value); setDirty(true) }}
            className="mt-1"
          />
        </div>
        <div>
          <label htmlFor="report-zone" className="text-xs text-muted-foreground">Timezone</label>
          <Input id="report-zone"
            type="text"
            value={tz}
            disabled={disabled}
            onChange={e => { setTz(e.target.value); setDirty(true) }}
            placeholder="UTC"
            className="mt-1 w-40"
          />
        </div>
        {dirty && (
          <Button size="sm" variant="outline"
            onClick={() => { void onSave(time, tz).then(saved => { if (saved) setDirty(false) }) }}
            disabled={disabled}
          >
            Save
          </Button>
        )}
      </div>
    </div>
  )
}
