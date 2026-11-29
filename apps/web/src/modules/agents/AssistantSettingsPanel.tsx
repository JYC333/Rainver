import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Loader2, Settings2 } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi } from '../../api/client'
import { accessDenied, useDetailWrites } from './agentDetailWrites'
import type {
  SpaceAssistantSettingsOut,
  SpaceAssistantSettingsUpdate,
  AssistantResponseStyle,
  AssistantVerbosity,
  AssistantProposalStyle,
} from '../../types/api'
import { Card, CardTitle } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { errMsg } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'

/**
 * Minimal Assistant preferences panel. These are SOFT defaults only — they shape
 * default UI/context behavior. The core system prompt, hard safety policy, and the
 * shell/file/workspace/credential permissions are NOT editable here by design.
 */

const RESPONSE_STYLES: AssistantResponseStyle[] = ['neutral', 'friendly', 'direct', 'formal']
const VERBOSITY: AssistantVerbosity[] = ['concise', 'balanced', 'detailed']
const PROPOSAL_STYLES: AssistantProposalStyle[] = ['proactive', 'balanced', 'conservative']
const CONTEXT_TOGGLES = ['memory', 'wiki', 'sources', 'recent_activities', 'current_project'] as const

/**
 * `projectId` is the Assistant's own Project (null for the Space's own): its
 * preferences are read and written there, never on another Assistant.
 *
 * Its save uses the detail page's preferences lane: closed from before the
 * command is sent until it is read back, across tab switches (this panel
 * unmounts when its tab closes; the lane does not). The values it shows are
 * the detail's confirmed preferences (the latest save or read), so a panel
 * remounted while a save was in flight shows what that save wrote and the
 * next save starts from it. Every read and read back lands in the order it
 * started. A (re)mounted panel shows only what was confirmed after its own
 * read started: a remount whose read fails says so (or that the save was not
 * read back), never the value confirmed before it. A refused read (403/404)
 * withdraws the detail's access, even once this tab has closed. A save whose
 * own read back failed is confirmed by a read that started after its receipt
 * and already answered. Rendered alone, it keeps its own lane keyed by
 * `projectId`, and any refusal (a save's read back too) clears what it shows.
 */
export default function AssistantSettingsPanel({ projectId }: { projectId: string | null }) {
  const { t } = useAppTranslation()
  const [settings, setSettings] = useState<SpaceAssistantSettingsOut | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  // Rendered alone, a refusal from any read (a save's own read back too)
  // drops what was read under the old access at once and offers only a read.
  const { currentEntry, isCurrent, tick, observe, publish, run, lane, confirmed, confirmedSince, deny } = useDetailWrites(projectId ?? '', () => {
    setSettings(null)
    setFailed(true)
  })
  const pending = lane('preferences')
  const shared = confirmed('preferences')
  const [rereading, setRereading] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // Saved, but the read back failed: the next step is a read, never a second write.
  const unread = pending?.phase === 'unread'
  // When this mount's current read started: only a value confirmed from then on is shown.
  const basis = useRef(Number.POSITIVE_INFINITY)

  useEffect(() => {
    let live = true
    const own = currentEntry()
    const startedAt = tick()
    basis.current = startedAt
    setLoading(true)
    setFailed(false)
    setSettings(null)
    agentsApi.getAssistantSettings(projectId)
      .then(value => {
        if (!live || !isCurrent(own)) return
        // Shown through the shared value; a read that started before a newer
        // confirmed save does not replace it.
        publish(own, 'preferences', value, startedAt)
        // A read after a committed save is its read back.
        observe(own, 'preferences', startedAt, () => true)
      })
      .catch(error => {
        // A refusal withdraws the visit's access whether or not this tab is still open.
        const refused = accessDenied(error)
        if (refused) deny(own, error)
        if (!live) return
        // Refused: nothing read before stays on screen (rendered alone, this panel outlives the entry).
        if (refused) setSettings(null)
        else if (!isCurrent(own)) return
        setFailed(true)
      })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [projectId, attempt, currentEntry, deny, isCurrent, observe, publish, tick])

  // The confirmed preferences replace what is shown (and so the next save's
  // starting point), once confirmed after this mount's read started. Applied
  // before paint, so a finished read never shows a frame without its values.
  useLayoutEffect(() => {
    if (shared && shared.at >= basis.current) setSettings(shared.value as SpaceAssistantSettingsOut)
  }, [shared])

  function patch(update: SpaceAssistantSettingsUpdate) {
    setSettings(prev => (prev ? { ...prev, ...update } as SpaceAssistantSettingsOut : prev))
  }

  function toggleContext(key: string, value: boolean) {
    setSettings(prev => prev
      ? { ...prev, default_context_toggles_json: { ...prev.default_context_toggles_json, [key]: value } }
      : prev)
  }

  async function save() {
    if (!settings || pending) return
    const values = {
      response_style: settings.response_style,
      verbosity: settings.verbosity,
      proposal_style: settings.proposal_style,
      default_context_toggles_json: settings.default_context_toggles_json,
    }
    await run('preferences', {
      write: beforeRead => agentsApi.updateAssistantSettings(values, projectId, undefined, beforeRead),
      messages: { saved: t('my_agents_ui.prefs.saved'), unread: t('my_agents_ui.prefs.saved_unread') },
      // The command's own read back is the confirmation, ordered by when it
      // started: a read that started later and answered first is not overwritten.
      // When that read back failed, a read of this entry that started after
      // the receipt and has already answered confirms the save instead.
      settle: async (updated, own, readAt) => {
        if (!updated) return confirmedSince(own, 'preferences', readAt)
        publish(own, 'preferences', updated, readAt)
        return true
      },
    })
  }

  /** Reads the saved preferences back; the values on screen stay until it answers. */
  async function reread() {
    const own = currentEntry()
    const startedAt = tick()
    setRereading(true)
    try {
      const value = await agentsApi.getAssistantSettings(projectId)
      if (!isCurrent(own)) return
      publish(own, 'preferences', value, startedAt)
      observe(own, 'preferences', startedAt, () => true)
    } catch (err) {
      if (!isCurrent(own)) return
      if (accessDenied(err)) {
        setSettings(null)
        setFailed(true)
        deny(own, err)
      } else toast.error(errMsg(err))
    } finally {
      setRereading(false)
    }
  }

  // A read that answered is confirmed before its values are copied in (the
  // layout effect above, in the same commit): that commit is still loading,
  // not a failure banner with Retry.
  const arriving = !settings && !failed && shared !== null && shared.at >= basis.current
  if (loading || arriving) {
    return <Card><div className="flex items-center gap-2 text-muted-foreground p-2"><Loader2 className="size-4 animate-spin" /> {t('my_agents_ui.prefs.loading')}</div></Card>
  }
  if (!settings) {
    return (
      <Card>
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {/* A committed save not read back is still saved: say that, not "could not load". */}
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{t(unread ? 'my_agents_ui.prefs.saved_unread' : failed ? 'my_agents_ui.prefs.failed' : 'my_agents_ui.prefs.loading')}</span>
          <Button size="sm" variant="outline" onClick={() => setAttempt(value => value + 1)}>{t('my_agents_ui.detail.retry')}</Button>
        </div>
      </Card>
    )
  }

  // Edits are closed while a save is in flight (its read back would replace
  // them) and until a committed save has been read back.
  const locked = !settings.can_configure || pending !== null
  const options = (values: readonly string[], group: string) =>
    values.map(value => ({ value, label: t(`my_agents_ui.prefs.${group}_${value}`) }))

  return (
    <Card className="space-y-4">
      <div className="flex items-center gap-2">
        <Settings2 className="size-4" />
        <CardTitle>{t('my_agents_ui.prefs.title')}</CardTitle>
      </div>
      <p className="text-xs text-muted-foreground">{t('my_agents_ui.prefs.hint')}</p>
      {!settings.can_configure && (
        <p className="text-xs text-muted-foreground" role="note">
          {t(settings.scope === 'project' ? 'my_agents_ui.prefs.project_owner_only' : 'my_agents_ui.prefs.space_creator_only')}
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <label className="min-w-0 space-y-1.5">
          <span className="text-xs font-medium text-muted-foreground">{t('my_agents_ui.prefs.response_style')}</span>
          <Select size="sm" ariaLabel={t('my_agents_ui.prefs.response_style')} options={options(RESPONSE_STYLES, 'style')} value={settings.response_style ?? 'neutral'}
            disabled={locked} onChange={v => patch({ response_style: v as AssistantResponseStyle })} />
        </label>
        <label className="min-w-0 space-y-1.5">
          <span className="text-xs font-medium text-muted-foreground">{t('my_agents_ui.prefs.verbosity')}</span>
          <Select size="sm" ariaLabel={t('my_agents_ui.prefs.verbosity')} options={options(VERBOSITY, 'verbosity')} value={settings.verbosity ?? 'balanced'}
            disabled={locked} onChange={v => patch({ verbosity: v as AssistantVerbosity })} />
        </label>
        <label className="min-w-0 space-y-1.5">
          <span className="text-xs font-medium text-muted-foreground">{t('my_agents_ui.prefs.proposal_style')}</span>
          <Select size="sm" ariaLabel={t('my_agents_ui.prefs.proposal_style')} options={options(PROPOSAL_STYLES, 'proposal')} value={settings.proposal_style ?? 'balanced'}
            disabled={locked} onChange={v => patch({ proposal_style: v as AssistantProposalStyle })} />
        </label>
      </div>

      <fieldset disabled={locked} className="m-0 min-w-0 space-y-2 border-0 p-0">
        <legend className="text-xs font-medium text-muted-foreground">{t('my_agents_ui.prefs.context')}</legend>
        <div className="flex flex-wrap gap-3">
          {CONTEXT_TOGGLES.map(key => (
            <label key={key} className="flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                checked={!!settings.default_context_toggles_json?.[key]}
                onChange={e => toggleContext(key, e.target.checked)}
              />
              {t(`my_agents_ui.prefs.context_${key}`)}
            </label>
          ))}
        </div>
      </fieldset>

      {unread && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{t('my_agents_ui.prefs.saved_unread')}</span>
          <Button size="sm" variant="outline" disabled={rereading} onClick={() => { void reread() }}>
            {rereading ? <Loader2 className="size-4 animate-spin" /> : t('my_agents_ui.detail.retry')}
          </Button>
        </div>
      )}

      <div className="pt-2 border-t border-border">
        <Button size="sm" onClick={save} disabled={locked}>
          {pending?.phase === 'writing' ? <Loader2 className="size-4 animate-spin" /> : t('my_agents_ui.prefs.save')}
        </Button>
      </div>
    </Card>
  )
}
