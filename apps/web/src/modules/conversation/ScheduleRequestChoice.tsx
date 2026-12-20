import { useEffect, useRef, useState } from 'react'
import type { ScheduleRequestOptions } from '@rainver/protocol'
import { scheduleRequestsApi } from '../../api/scheduleRequests'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { formatDateTime } from '../../i18n/format'

/** What the card can decide now: whether an item is chosen and saved, and the card revision that shows it. */
export interface ScheduleRequestChoiceState { applies: boolean; chosen: boolean; revision: string | null; summary: string | null; saving: boolean }
export const scheduleRequestAcceptable = (state: ScheduleRequestChoiceState | null) => Boolean(state && state.applies && state.chosen && state.revision && !state.saving)

/**
 * On the person's own schedule request card, drafted where others read: which of their own items it applies to. The
 * items are read live for this browser only (`schedule.request.options`); the Agent and the conversation's other
 * readers never see them. A choice is checked by that item's own rules and saved by the server, which redraws the
 * card; accepting names the revision shown here.
 */
export function ScheduleRequestChoice({ proposalId, scope, onState, reloadKey = 0 }: {
  proposalId: string
  scope: { spaceId?: string; signal?: AbortSignal }
  onState: (state: ScheduleRequestChoiceState) => void
  reloadKey?: number
}) {
  const { t } = useAppTranslation()
  const [options, setOptions] = useState<ScheduleRequestOptions | null>(null)
  const [selected, setSelected] = useState('')
  const [revision, setRevision] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef(0)
  const keyOf = (choice: { category: string; id: string }) => `${choice.category}:${choice.id}`

  useEffect(() => {
    const request = ++latest.current
    setLoadFailed(false)
    onState({ applies: true, chosen: false, revision: null, summary: null, saving: true })
    scheduleRequestsApi.options(proposalId, scope).then(out => {
      if (request !== latest.current) return
      const chosen = out.choices.find(c => c.selected)
      setOptions(out); setSelected(chosen ? keyOf(chosen) : ''); setRevision(out.card_revision)
      onState({ applies: out.applies, chosen: Boolean(chosen), revision: out.card_revision, summary: out.summary, saving: false })
    }).catch(() => {
      if (request !== latest.current) return
      setLoadFailed(true); onState({ applies: true, chosen: false, revision: null, summary: null, saving: false })
    })
    return () => { if (request === latest.current) latest.current += 1 }
    // onState is the parent's setter; reloading on its identity would refetch on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposalId, scope, reloadKey])

  if (loadFailed) return <p role="alert" className="mt-2 text-xs text-destructive">{t('schedule_rule.request.choices_failed')}</p>
  if (!options || !options.applies) return null
  if (!options.choices.length) return <p role="status" className="mt-2 text-xs text-muted-foreground">{t(options.incomplete ? 'schedule_rule.request.none_incomplete' : 'schedule_rule.request.none')}</p>

  const choose = async (value: string) => {
    if (saving || !value || value === selected) return
    const target = options.choices.find(c => keyOf(c) === value)
    if (!target) return
    const request = ++latest.current
    setSaving(true); setError(null)
    onState({ applies: true, chosen: Boolean(selected), revision, summary: null, saving: true })
    try {
      const out = await scheduleRequestsApi.choose(proposalId, { category: target.category, id: target.id }, crypto.randomUUID(), scope)
      if (request !== latest.current) return
      setSelected(value); setRevision(out.card_revision)
      onState({ applies: true, chosen: true, revision: out.card_revision, summary: out.summary, saving: false })
    } catch (failure) {
      if (request !== latest.current) return
      setError(t('schedule_rule.request.choice_failed', { error: errMsg(failure) }))
      onState({ applies: true, chosen: Boolean(selected), revision, summary: null, saving: false })
    } finally {
      if (request === latest.current) setSaving(false)
    }
  }
  const label = (c: ScheduleRequestOptions['choices'][number]) => [
    c.title ?? t(`mixed_surfaces.action_preview.owner_view_category.${c.category}`),
    t(`mixed_surfaces.action_preview.owner_view_category.${c.category}`),
    t(`mixed_surfaces.action_preview.owner_view_state.${c.state}`),
    ...(c.next_run_at ? [t('schedule_rule.request.next_run', { at: formatDateTime(c.next_run_at) })] : []),
  ].join(' · ')
  return <div className="mt-2 space-y-1" data-testid="schedule-request-choice">
    <p className="text-xs font-medium">{t('schedule_rule.request.choose')}</p>
    <Select
      size="sm"
      ariaLabel={t('schedule_rule.request.choose')}
      value={selected}
      disabled={saving}
      wrapLabels
      onChange={value => void choose(value)}
      options={[
        ...(selected ? [] : [{ value: '', label: t('schedule_rule.request.choose_placeholder'), disabled: true }]),
        ...options.choices.map(c => ({ value: keyOf(c), label: label(c) })),
      ]}
    />
    <p className="text-[11px] text-muted-foreground">{t(options.incomplete ? 'schedule_rule.request.hint_incomplete' : 'schedule_rule.request.hint')}</p>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>
}
