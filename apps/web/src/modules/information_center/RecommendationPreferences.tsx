import { useCallback, useEffect, useState } from 'react'
import { Loader2, RotateCcw } from 'lucide-react'
import type { InformationRecommendationEvidence, InformationRecommendationPreferences, InformationRecommendationSetting } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { Button } from '../../components/ui/button'
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Select } from '../../components/ui/select'
import { readFailure, type ReadFailure } from './readFailure'

const SETTINGS: readonly InformationRecommendationSetting[] = ['learned', 'more', 'less', 'neutral']

/**
 * The person's own recommendation preferences, opened from Recommended: every topic and Source they read now with the
 * evidence and the weight it gives, an explicit setting that replaces it, the results they marked (with Clear), and a
 * reset. Every change is saved on the server and re-read here; `onChanged` lets Recommended re-read its order.
 * Inside a Project (`scope`) the server lists only that Project's topics, Sources and marks; the dialog says that the
 * preferences and a reset are person-wide. A failed or refused read never leaves an earlier answer on screen.
 */
export function RecommendationPreferencesDialog({ open, onOpenChange, onChanged, scope }: {
  open: boolean; onOpenChange: (open: boolean) => void; onChanged: () => void; scope?: { spaceId: string; projectId: string }
}) {
  const { t } = useAppTranslation()
  const [prefs, setPrefs] = useState<InformationRecommendationPreferences | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | ReadFailure>('loading')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const scopeSpace = scope?.spaceId, scopeProject = scope?.projectId
  const load = useCallback(async (signal?: AbortSignal) => {
    setState('loading')
    try {
      const next = await informationCenterApi.recommendationPreferences(signal, scopeSpace && scopeProject ? { spaceId: scopeSpace, projectId: scopeProject } : undefined)
      if (signal?.aborted) return
      setPrefs(next)
      setState('ready')
    } catch (error) {
      if (signal?.aborted) return
      // Nothing earlier stays visible: a refusal (lost access, another account) or a failed read drops it.
      setPrefs(null)
      setState(readFailure(error))
    }
  }, [scopeSpace, scopeProject])
  useEffect(() => {
    if (!open) { setPrefs(null); return }
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [open, load])
  const save = (write: () => Promise<unknown>) => {
    setSaving(true)
    setFailed(false)
    write().then(async () => { await load(); onChanged() }, error => {
      if (readFailure(error) === 'refused') { setPrefs(null); setState('refused') } else setFailed(true)
    }).finally(() => setSaving(false))
  }
  const evidence = (e: InformationRecommendationEvidence) =>
    t('information_recommendation.dialog.evidence', { read: e.read, starred: e.starred, more: e.more_like_this, not: e.not_interested, ignored: e.ignored })
  const weight = (n: number) => (n > 0 ? `+${n}` : String(n))
  const options = SETTINGS.map(value => ({ value, label: t(`information_recommendation.dialog.settings.${value}`) }))

  type Row = { key: string; target: 'topic' | 'source'; id: string; space_id: string; name: string; place: string; setting: InformationRecommendationSetting; effective: number; evidence: InformationRecommendationEvidence }
  const rows = (target: 'topic' | 'source'): Row[] => target === 'topic'
    ? (prefs?.topics ?? []).map(p => ({ key: p.goal_id, target, id: p.goal_id, space_id: p.space_id, name: p.title ?? t('information_recommendation.reason.unnamed_topic'), place: p.project ? `${p.space_name} / ${p.project.name}` : p.space_name, setting: p.setting, effective: p.effective_weight, evidence: p.evidence }))
    : (prefs?.sources ?? []).map(p => ({ key: p.source_connection_id, target, id: p.source_connection_id, space_id: p.space_id, name: p.name ?? t('information_recommendation.reason.unnamed_source'), place: p.space_name, setting: p.setting, effective: p.effective_weight, evidence: p.evidence }))

  const section = (target: 'topic' | 'source') => {
    const list = rows(target)
    return (
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t(`information_recommendation.dialog.${target === 'topic' ? 'topics' : 'sources'}`)}</h3>
        {!list.length && <p className="text-sm text-muted-foreground">{t(`information_recommendation.dialog.empty_${target === 'topic' ? 'topics' : 'sources'}`)}</p>}
        <ul className="divide-y divide-border rounded-lg border border-border">
          {list.map(row => (
            <li key={row.key} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium break-words">{row.name}</p>
                <p className="text-xs text-muted-foreground break-words">{row.place}</p>
                <p className="text-xs text-muted-foreground">{evidence(row.evidence)} · {t('information_recommendation.dialog.effective', { weight: weight(row.effective) })}</p>
              </div>
              <div className="w-full shrink-0 sm:w-56">
                <Select size="sm" ariaLabel={t('information_recommendation.dialog.setting_label', { name: row.name })} options={options} value={row.setting} disabled={saving}
                  onChange={value => save(() => informationCenterApi.setRecommendationPreference({ target: row.target, space_id: row.space_id, id: row.id, setting: value as InformationRecommendationSetting }))} />
              </div>
            </li>
          ))}
        </ul>
      </section>
    )
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[90dvh] w-[calc(100vw-1rem)] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('information_recommendation.dialog.title')}</DialogTitle>
            <DialogDescription>{t('information_recommendation.dialog.description')}</DialogDescription>
            {scope && <p className="text-sm text-muted-foreground">{t('information_recommendation.dialog.project_scope')}</p>}
          </DialogHeader>
          {state === 'loading' && !prefs && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />{t('information_center.loading')}</p>}
          {(state === 'retry' || state === 'refused') && (
            <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-sm">
              <span>{t(state === 'refused' ? 'information_center.refused' : 'information_center.failed')}</span>
              <Button variant="outline" size="sm" onClick={() => void load()}>{t('information_center.retry')}</Button>
            </div>
          )}
          {prefs && (
            <div className="space-y-5" aria-busy={saving || state === 'loading'}>
              {failed && <p role="alert" className="text-sm text-destructive">{t('information_recommendation.dialog.failed')}</p>}
              {section('topic')}
              {section('source')}
              <section className="space-y-2">
                <h3 className="text-sm font-semibold">{t('information_recommendation.dialog.marked')}</h3>
                {!prefs.feedback.length && <p className="text-sm text-muted-foreground">{t('information_recommendation.dialog.marked_empty')}</p>}
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {prefs.feedback.map(mark => (
                    <li key={mark.key} className="flex flex-wrap items-center justify-between gap-2 p-3">
                      <div className="min-w-0">
                        <p className="text-sm break-words">{mark.title ?? '—'}</p>
                        <p className="text-xs text-muted-foreground">{t(`information_recommendation.dialog.signal.${mark.signal}`)} · {formatDateTime(mark.created_at)}</p>
                      </div>
                      <Button variant="outline" size="sm" disabled={saving} onClick={() => save(() => informationCenterApi.recommendationFeedback({ key: mark.key, signal: null }))}>{t('information_recommendation.dialog.clear')}</Button>
                    </li>
                  ))}
                </ul>
                {prefs.hidden_feedback > 0 && <p className="text-xs text-muted-foreground">{t(scope ? 'information_recommendation.dialog.hidden_marked_project' : 'information_recommendation.dialog.hidden_marked', { count: prefs.hidden_feedback })}</p>}
              </section>
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
                <p className="text-xs text-muted-foreground">{prefs.reset_at ? t('information_recommendation.dialog.reset_at', { time: formatDateTime(prefs.reset_at) }) : ''}</p>
                <div className="flex flex-wrap gap-2">
                  <Button variant="destructive" size="sm" disabled={saving} onClick={() => setConfirmReset(true)}><RotateCcw className="h-4 w-4" aria-hidden />{t('information_recommendation.dialog.reset')}</Button>
                  <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>{t('information_recommendation.dialog.done')}</Button>
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={confirmReset} onOpenChange={setConfirmReset} title={t('information_recommendation.dialog.reset_title')} description={t(scope ? 'information_recommendation.dialog.reset_body_project' : 'information_recommendation.dialog.reset_body')}
        confirmLabel={t('information_recommendation.dialog.reset_confirm')} onConfirm={() => save(() => informationCenterApi.resetRecommendationPreferences())} />
    </>
  )
}
