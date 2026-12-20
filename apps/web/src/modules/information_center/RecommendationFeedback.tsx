import { useCallback, useEffect, useRef, useState } from 'react'
import { ThumbsDown, ThumbsUp } from 'lucide-react'
import type { InformationItem, InformationRecommendationReason } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'

/**
 * The person's own feedback on Recommended (information-center module guide, "Recommendation preferences"). It only
 * reorders their Recommended list; All results, collection, the library, search and reminders never change.
 */

type Signal = 'not_interested' | 'more_like_this'

/** "For you: …": why the person's own preferences moved this result, one phrase per reason. */
export function PersonalWhy({ item }: { item: InformationItem }) {
  const { t } = useAppTranslation()
  const reasons = item.ranking.personal?.reasons ?? []
  if (!reasons.length) return null
  const phrase = (r: InformationRecommendationReason) => {
    if (r.target === 'result') return t(`information_recommendation.reason.${r.basis}`)
    const name = r.name ?? t(`information_recommendation.reason.unnamed_${r.target}`)
    const direction = r.weight > 0 ? 'more' : 'less'
    return t(`information_recommendation.reason.${r.basis === 'setting' ? 'setting' : 'learned'}_${direction}`, { name })
  }
  return <p className="text-xs text-muted-foreground">{t('information_recommendation.why', { reasons: reasons.map(phrase).join(' · ') })}</p>
}

/** "Not interested" and "More like this" on one result; the choice can be undone at once. */
export function FeedbackButtons({ item }: { item: InformationItem }) {
  const { t } = useAppTranslation()
  const [signal, setSignal] = useState<Signal | null>(item.ranking.personal?.feedback ?? null)
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle')
  const [changed, setChanged] = useState(false)
  useEffect(() => { setSignal(item.ranking.personal?.feedback ?? null); setChanged(false) }, [item.key, item.ranking.personal?.feedback])
  const send = (next: Signal | null) => {
    setState('busy')
    informationCenterApi.recommendationFeedback({ key: item.key, signal: next }).then(() => { setSignal(next); setChanged(true); setState('idle') }, () => setState('failed'))
  }
  const toggle = (value: Signal) => send(signal === value ? null : value)
  return (
    <div className="flex flex-wrap items-center gap-2">
      {(['not_interested', 'more_like_this'] as const).map(value => (
        <Button key={value} variant={signal === value ? 'secondary' : 'ghost'} size="sm" aria-pressed={signal === value} disabled={state === 'busy'} onClick={() => toggle(value)}>
          {value === 'not_interested' ? <ThumbsDown className="h-4 w-4" aria-hidden /> : <ThumbsUp className="h-4 w-4" aria-hidden />}
          {t(`information_recommendation.${value}`)}
        </Button>
      ))}
      {changed && signal && (
        <span role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {t(`information_recommendation.marked.${signal}`)}
          <Button variant="ghost" size="sm" className="h-auto px-1 py-0 text-xs underline underline-offset-2" onClick={() => send(null)}>{t('information_recommendation.undo')}</Button>
        </span>
      )}
      {state === 'failed' && <span role="alert" className="basis-full text-xs text-destructive">{t('information_recommendation.failed')}</span>}
    </div>
  )
}

const FLUSH_MS = 1500
const SHOWN_RATIO = 0.6

/**
 * Records which Recommended results were really on screen (at least 60% visible), once per result while the page is
 * open, in small batches. This is the only evidence the server accepts for treating a result as ignored; a result
 * merely present in the list is never counted. Failures are dropped: showing evidence is best-effort, never retried.
 */
export function useShownRecorder(enabled: boolean) {
  const sent = useRef(new Set<string>())
  const pending = useRef(new Set<string>())
  const timer = useRef<number | null>(null)
  const observer = useRef<IntersectionObserver | null>(null)
  const flush = useCallback(() => {
    timer.current = null
    const keys = [...pending.current].slice(0, 50)
    keys.forEach(key => pending.current.delete(key))
    if (keys.length) void informationCenterApi.recommendationShown(keys).catch(() => undefined)
    if (pending.current.size) timer.current = window.setTimeout(flush, FLUSH_MS)
  }, [])
  useEffect(() => {
    if (!enabled || typeof IntersectionObserver === 'undefined') return
    observer.current = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.recommendationKey
        if (!key || !entry.isIntersecting || entry.intersectionRatio < SHOWN_RATIO || sent.current.has(key)) continue
        sent.current.add(key)
        pending.current.add(key)
        observer.current?.unobserve(entry.target)
      }
      if (pending.current.size && timer.current === null) timer.current = window.setTimeout(flush, FLUSH_MS)
    }, { threshold: [SHOWN_RATIO] })
    return () => {
      observer.current?.disconnect()
      observer.current = null
      if (timer.current !== null) { window.clearTimeout(timer.current); flush() }
    }
  }, [enabled, flush])
  /** Ref for one result's row; pass its key. */
  return useCallback((key: string) => (node: HTMLElement | null) => {
    if (!node || !enabled || sent.current.has(key)) return
    node.dataset.recommendationKey = key
    observer.current?.observe(node)
  }, [enabled])
}
