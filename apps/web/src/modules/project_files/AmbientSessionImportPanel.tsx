import { IMPORTED_SESSION_DELETE_LIMIT } from '@rainver/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, History, RefreshCw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { useAppTranslation } from '../../i18n'
import { formatDate } from '../../i18n/format'
import { ConfirmDialog } from '../../components/ui/dialog'
import { ImportedSessionBadges } from '../projects/ImportedSessionBadges'
import { ImportedSessionReadNotice } from '../projects/ImportedSessionReadNotice'
import { ambientSessionsApi } from '../../api/client'
import { errMsg } from '../../lib/utils'
import type {
  AmbientImportPolicy,
  AmbientSessionCount,
  ImportedSession,
  WorkspaceLocation,
} from '../../types/api'
import { Card, CardTitle } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Select } from '../../components/ui/select'
import { AmbientSessionPicker } from './AmbientSessionPicker'

/**
 * Consent and state for importing one folder's ambient CLI history from one
 * machine.
 *
 * It lives on the Location because that is what the consent is about — this
 * folder, on this machine, for this runtime. The sessions it produces belong
 * to the Project and are read there.
 */
export function AmbientSessionImportPanel({ location }: { location: WorkspaceLocation }) {
  const { t } = useAppTranslation()
  const [policy, setPolicy] = useState<AmbientImportPolicy | null>(null)
  const [counts, setCounts] = useState<AmbientSessionCount[]>([])
  const [sessions, setSessions] = useState<ImportedSession[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [pendingDelete, setPendingDelete] = useState<string[]>([])
  const deleteButton = useRef<HTMLButtonElement>(null)
  const panelHeading = useRef<HTMLDivElement>(null)
  const confirmedDelete = useRef(false)
  const returnToDelete = useRef(false)
  const loadVersion = useRef(0)
  const deleteLimitReached = selected.size >= IMPORTED_SESSION_DELETE_LIMIT

  useEffect(() => {
    if (busy === null && returnToDelete.current) {
      returnToDelete.current = false
      deleteButton.current?.focus()
    }
  }, [busy])
  const load = useCallback(async () => {
    const version = ++loadVersion.current
    setLoading(true)
    try {
      const [offer, listed] = await Promise.all([
        ambientSessionsApi.offer(location.id),
        ambientSessionsApi.list(location.id),
      ])
      if (version !== loadVersion.current) return
      setPolicy(offer.policy)
      setCounts(offer.counts)
      setSessions(listed.sessions)
      const visible = new Set(listed.sessions.map(session => session.id))
      setSelected(current => new Set([...current].filter(id => visible.has(id))))
    } catch (error) {
      if (version === loadVersion.current) toast.error(errMsg(error))
    } finally {
      if (version === loadVersion.current) setLoading(false)
    }
  }, [location.id])

  // A server-host checkout runs managed profiles and has no ambient history
  // at all, so the whole surface is absent there rather than empty — and it
  // is not asked, since the server answers that question with a 422.
  const remote = location.execution_host_kind === 'remote'
  useEffect(() => {
    if (remote) void load()
  }, [load, remote])

  if (!remote) return null

  const runtimes = countedRuntimes(counts, policy)
  const visibilityFor = (runtimeKey: string, installation: string) =>
    policy?.entries.find(entry =>
      entry.runtime_key === runtimeKey && entry.installation === installation)?.default_visibility ?? 'space_shared'
  const autoExtractFor = (runtimeKey: string, installation: string) =>
    policy?.entries.some(entry => entry.runtime_key === runtimeKey &&
      entry.installation === installation && entry.auto_extract) ?? false

  async function savePolicy(
    patch: Parameters<typeof ambientSessionsApi.setPolicy>[1],
    successMessage?: string,
  ) {
    if (!policy || busy !== null) return
    loadVersion.current += 1
    setLoading(false)
    setBusy(`${patch.runtime_key}:${patch.installation}`)
    try {
      setPolicy(await ambientSessionsApi.setPolicy(location.id, patch))
      if (successMessage) toast.success(successMessage)
    } catch (error) {
      // A lost response can hide a saved change. Use only the policy read back
      // from the server, and keep importing disabled if that read also fails.
      setPolicy(null)
      toast.error(errMsg(error))
      await load()
    } finally {
      setBusy(null)
    }
  }

  async function runSync(runtimeKey: string, installation: string, sessionIds?: string[]) {
    if (!policy || busy !== null) return false
    setBusy(`${runtimeKey}:${installation}`)
    try {
      const report = await ambientSessionsApi.sync(location.id, {
        ...(sessionIds ? { session_ids: sessionIds } : {}),
        runtime_key: runtimeKey, installation, expected_visibility: visibilityFor(runtimeKey, installation),
      })
      const rejected = report.malformed_sessions + report.failed_sessions
      const summary = `${report.sessions_written} session${report.sessions_written === 1 ? '' : 's'}, `
        + `${report.records_inserted} new record${report.records_inserted === 1 ? '' : 's'}`
      // An import that stopped after writing some sessions says what it wrote: that part did happen.
      const committed = report.sessions_written > 0 || report.marked_gone > 0
      // A session read only in part is kept and retried next time, but was not imported whole.
      const partial = report.partial_sessions ?? 0
      const kept = `${summary}${partial > 0 ? ` (${partial} only in part)` : ''}${report.marked_gone > 0 ? `, ${report.marked_gone} marked gone` : ''}`
      if (report.error) toast.error(committed ? `${kept} saved, then the import stopped: ${report.error}` : `Import did not complete: ${report.error}`)
      // Said rather than swallowed: a short total for a reason must not read
      // as a short total because nothing happened.
      else if (rejected > 0) toast.warning(`${summary} — ${rejected} session${rejected === 1 ? '' : 's'} could not be read`)
      else if (sessionIds && report.sessions_written === 0) toast.info(t('conversation_ui.imported.choose_up_to_date'))
      else toast.success(summary)
      await load()
      return !report.error && rejected === 0
    } catch (error) {
      setPolicy(null)
      toast.error(errMsg(error))
      await load()
      return false
    } finally {
      setBusy(null)
    }
  }

  async function removeSelected(ids: string[]) {
    if (ids.length === 0 || ids.length > IMPORTED_SESSION_DELETE_LIMIT || busy !== null) return
    loadVersion.current += 1
    setLoading(false)
    setBusy('delete')
    try {
      const { deleted } = await ambientSessionsApi.remove(ids)
      toast.success(t('conversation_ui.imported.delete_done', { count: deleted }))
      const removed = new Set(ids)
      setSessions(current => current.filter(session => !removed.has(session.id)))
      setSelected(current => new Set([...current].filter(id => !removed.has(id))))
      await load()
    } catch (error) {
      confirmedDelete.current = false
      returnToDelete.current = true
      toast.error(errMsg(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card className="space-y-4 p-4" data-testid="ambient-import-panel">
      <div className="flex items-start justify-between gap-3">
        <div ref={panelHeading} tabIndex={-1}>
          <CardTitle className="flex items-center gap-2 text-base">
            <History className="size-4" />Imported CLI history
          </CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            Sessions you had with your own coding CLI in this folder on this machine. Read-only here; they are
            never continued in place.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading || busy !== null}>
          <RefreshCw className="size-4" />Refresh
        </Button>
      </div>

      {policy && <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t(policy.reminder?.enabled === false ? 'conversation_ui.imported.reminders_off' : 'conversation_ui.imported.reminders_on')}</p>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={async () => {
          loadVersion.current += 1
          setLoading(false)
          setBusy('reminder')
          try { setPolicy(await ambientSessionsApi.setReminder(location.id, policy.reminder?.enabled === false ? 'enable' : 'never')) }
          catch (error) { toast.error(errMsg(error)) }
          finally { setBusy(null) }
        }}>{t(policy.reminder?.enabled === false ? 'conversation_ui.imported.reminders_enable' : 'conversation_ui.imported.reminders_disable')}</Button>
      </div>}

      {runtimes.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {loading ? 'Looking…' : 'This machine has reported no CLI history for this folder yet.'}
        </p>
      ) : (
        <div className="space-y-2">
          {runtimes.map(runtime => (
            <div key={`${runtime.runtime_key}:${runtime.installation}`} className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm font-medium">
                  {runtime.runtime_key}
                  {runtime.installation !== 'own' && <Badge variant="outline" className="text-[11px]">{runtime.installation}</Badge>}
                </div>
                <p className="text-xs text-muted-foreground">
                  {runtime.error
                    ? `Could not be asked: ${runtime.error}`
                    : `${runtime.session_count} session${runtime.session_count === 1 ? '' : 's'} in the last 30 days`}
                  {runtime.newest_updated_at && ` · newest ${formatDate(runtime.newest_updated_at)}`}
                </p>
              </div>
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
                <div className="flex w-full min-w-0 flex-col gap-1 text-xs text-muted-foreground">
                  <span>{t('conversation_ui.imported.visibility_label')}</span>
                  <Select
                    ariaLabel={`${t('conversation_ui.imported.visibility_label')} — ${runtime.runtime_key} ${runtime.installation}`}
                    size="sm"
                    wrapLabels
                    className="w-full min-w-0"
                    value={visibilityFor(runtime.runtime_key, runtime.installation)}
                    disabled={!policy || busy !== null}
                    onChange={value => void savePolicy({
                      runtime_key: runtime.runtime_key,
                      installation: runtime.installation,
                      default_visibility: value as 'private' | 'space_shared',
                    })}
                    options={[
                      { value: 'space_shared', label: t('conversation_ui.imported.visibility_shared') },
                      { value: 'private', label: t('conversation_ui.imported.visibility_private') },
                    ]}
                  />
                  <p aria-hidden="true" className="break-words">
                    {t(visibilityFor(runtime.runtime_key, runtime.installation) === 'private'
                      ? 'conversation_ui.imported.visibility_private'
                      : 'conversation_ui.imported.visibility_shared')}
                  </p>
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={runtime.sync}
                    disabled={!policy || busy !== null}
                    onChange={event => {
                      const sync = event.target.checked
                      void savePolicy({ runtime_key: runtime.runtime_key, installation: runtime.installation, sync },
                        t(sync ? 'conversation_ui.imported.sync_started' : 'conversation_ui.imported.sync_stopped'))
                    }}
                  />
                  {t('conversation_ui.imported.keep_syncing')}
                </label>
                <label
                  className="flex items-center gap-2 text-xs text-muted-foreground"
                  title={t('conversation_ui.imported.extract_help')}
                >
                  <input
                    type="checkbox"
                    checked={autoExtractFor(runtime.runtime_key, runtime.installation)}
                    disabled={!policy || busy !== null}
                    onChange={event => void savePolicy({
                      runtime_key: runtime.runtime_key, installation: runtime.installation, auto_extract: event.target.checked,
                    })}
                  />
                  {t('conversation_ui.imported.extract_automatically')}
                </label>
              </div>
              <AmbientSessionPicker
                locationId={location.id}
                runtimeKey={runtime.runtime_key}
                installation={runtime.installation}
                visibility={visibilityFor(runtime.runtime_key, runtime.installation)}
                disabled={!policy || busy !== null}
                onImport={sessionIds => runSync(runtime.runtime_key, runtime.installation, sessionIds)}
              >
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!policy || busy !== null || runtime.error !== null}
                  onClick={() => void runSync(runtime.runtime_key, runtime.installation)}
                >
                  <Download className="size-4" />{t('conversation_ui.imported.import_recent')}
                </Button>
              </AmbientSessionPicker>
              {runtime.runtime_key === 'codex_cli' && (
                <p className="w-full text-xs text-muted-foreground">{t('conversation_ui.imported.codex_import_hint')}</p>
              )}
            </div>
          ))}
        </div>
      )}

      {sessions.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium">{sessions.length} imported session{sessions.length === 1 ? '' : 's'}</h3>
            {selected.size > 0 && (
              <Button ref={deleteButton} size="sm" variant="destructive" disabled={busy !== null || loading} onClick={() => {
                confirmedDelete.current = false
                setPendingDelete([...selected])
              }}>
                <Trash2 className="size-4" />{t('conversation_ui.imported.delete_selected', { count: selected.size })}
              </Button>
            )}
          </div>
          {deleteLimitReached && <p className="text-xs text-muted-foreground" role="status">
            {t('conversation_ui.imported.delete_limit', { count: IMPORTED_SESSION_DELETE_LIMIT })}
          </p>}
          <div className="space-y-1">
            {sessions.map(session => (
              <div key={session.id} className="flex flex-wrap items-start gap-3 rounded-md border border-border p-2 text-sm">
                <input
                  type="checkbox"
                  aria-label={`Select ${session.title ?? session.vendor_session_id}`}
                  disabled={busy === 'delete' || (deleteLimitReached && !selected.has(session.id))}
                  checked={selected.has(session.id)}
                  onChange={event => {
                    const next = new Set(selected)
                    if (event.target.checked) next.add(session.id)
                    else next.delete(session.id)
                    setSelected(next)
                  }}
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{session.title ?? session.vendor_session_id}</div>
                  <div className="text-xs text-muted-foreground">
                    {session.runtime_key} · {session.record_count} record{session.record_count === 1 ? '' : 's'}
                    {session.last_record_at && ` · ${formatDate(session.last_record_at)}`}
                  </div>
                </div>
                <ImportedSessionBadges session={session} compact />
                <ImportedSessionReadNotice session={session} />
              </div>
            ))}
          </div>
        </div>
      )}
      <ConfirmDialog
        open={pendingDelete.length > 0}
        onOpenChange={open => { if (!open) setPendingDelete([]) }}
        title={t('conversation_ui.imported.delete_title', { count: pendingDelete.length })}
        description={t('conversation_ui.imported.delete_warning')}
        confirmLabel={t('conversation_ui.imported.delete_confirm')}
        onConfirm={() => {
          confirmedDelete.current = true
          void removeSelected(pendingDelete)
        }}
        onCloseAutoFocus={event => {
          event.preventDefault()
          const target = confirmedDelete.current ? panelHeading.current : deleteButton.current ?? panelHeading.current
          target?.focus()
        }}
      />
    </Card>
  )
}

/** Counts the daemon reported, joined with whatever consent already exists for each. */
function countedRuntimes(counts: AmbientSessionCount[], policy: AmbientImportPolicy | null) {
  const entries = policy?.entries ?? []
  const byKey = new Map(counts.map(count => [`${count.runtime_key}:${count.installation}`, count]))
  for (const entry of entries) {
    const key = `${entry.runtime_key}:${entry.installation}`
    if (byKey.has(key)) continue
    // Consent exists for a runtime the host has not reported on lately; the
    // switch must still be visible so it can be turned off.
    byKey.set(key, {
      location_id: '',
      runtime_key: entry.runtime_key,
      installation: entry.installation,
      session_count: 0,
      oldest_updated_at: null,
      newest_updated_at: null,
      error: null,
    })
  }
  return [...byKey.values()].map(count => ({
    ...count,
    sync: entries.some(entry =>
      entry.runtime_key === count.runtime_key && entry.installation === count.installation && entry.sync),
  }))
}
