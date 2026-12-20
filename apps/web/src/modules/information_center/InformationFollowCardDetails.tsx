import type { ReactNode } from 'react'
import { informationFollowCardStarts, type InformationFollowCard } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'
import { intervalText } from './followInterval'

/** The Assistant's follow card (`information.follow.propose`) in conversations. */
export const INFORMATION_FOLLOW_ACTION = 'information.follow.propose'

/**
 * What an Information follow card does, shown to its owner before they decide (information-center module guide,
 * "Assistant tools"): the action, the topic, the Agent that runs it, how often, the budget per check, who sees it and
 * what accepting does. Each condition has its own line, so a long request never pushes one out of view; a frequency
 * the card does not apply is said, with the way to change it. A card that only keeps a paused topic shows no frequency
 * or budget it would apply, says it stays paused and how to resume it. A new topic names the person's similar topics here
 * as separate (never as already covering the request), and when it lists only some, how many there are, how many are
 * listed and how many are not, all of which acceptance checks; a reused topic the person chose says it keeps its own scope.
 */
export function InformationFollowCardDetails({ card, pending }: { card: InformationFollowCard; pending: boolean }) {
  const { t, locale } = useAppTranslation()
  const k = (key: string, options?: Record<string, unknown>) => t(`information_center.follow_card.${key}`, options)
  const every = (seconds: number) => intervalText(seconds, locale)
  const followed = card.mode === 'reuse' && card.current_interval_seconds != null
  const paused = card.mode === 'reuse' && card.goal_status === 'paused'
  const applies = informationFollowCardStarts(card)
  const action = card.mode === 'create' ? k('action_create') : card.mode === 'adjust' ? k('action_adjust')
    : followed ? k('action_reuse_followed') : paused ? k('action_reuse_paused') : k('action_reuse')
  const executor = card.executor
    ? `${k(card.executor.model_name ? 'executor_model' : 'executor_value', { agent: card.executor.agent_name, profile: card.executor.profile_name, model: card.executor.model_name })} · ${k(card.executor.search_path === 'api' ? 'executor_search_api' : 'executor_search_agent')}`
    : k('executor_missing')
  const frequency = applies
    ? k('frequency_value', { interval: every(card.interval_seconds) })
    : card.current_interval_seconds ? k('frequency_unchanged', { interval: every(card.current_interval_seconds) }) : k('frequency_kept')
  const effect = card.mode === 'create' ? k('effect_create')
    : card.mode === 'adjust' ? k('effect_adjust')
      : followed ? join(k('effect_reuse_followed'), paused ? k('effect_reuse_paused') : '')
        : paused ? k('effect_reuse_paused_unfollowed') : k('effect_reuse')
  // The card lists at most 20 similar topics; `similar_here_count` is the whole drafted set (absent on older cards).
  const similarShown = card.similar_here ?? []
  const similarTotal = Math.max(card.similar_here_count ?? 0, similarShown.length)
  return (
    <div className="mt-2 space-y-2 text-xs" data-testid="information-follow-card">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <Row label={k('action')}>{action}</Row>
        <Row label={k('topic')}>{card.topic_title ?? k('topic_new')}</Row>
        <Row label={k('executor')}>{executor}</Row>
        <Row label={k('frequency')}>{frequency}</Row>
        {applies && <Row label={k('budget')}>{k('budget_value', { requests: card.requests_per_run, items: card.items_per_source })}</Row>}
        <Row label={k('sharing')}>{k('sharing_value')}</Row>
        <Row label={k('effect')}>{effect}</Row>
      </dl>
      {card.requested_interval_seconds != null && (
        <p className="rounded-md border border-border bg-muted px-2 py-1 text-foreground">{k('frequency_not_applied', { interval: every(card.requested_interval_seconds) })}</p>
      )}
      {card.mode === 'create' && similarShown.length > 0 && (
        <div className="space-y-1 rounded-md border border-border bg-muted px-2 py-1 text-foreground" data-testid="information-follow-similar-here">
          <p className="break-words">{k('similar_here', { titles: similarShown.map(topic => `“${topic.title ?? k('topic_new')}”`).join(locale.startsWith('zh') ? '、' : ', ') })}</p>
          {similarTotal > similarShown.length && (
            <p className="break-words" data-testid="information-follow-similar-more">
              {k('similar_here_more', { total: similarTotal, shown: similarShown.length, count: similarTotal - similarShown.length })}
            </p>
          )}
        </div>
      )}
      {card.mode === 'reuse' && card.reuse_basis === 'chosen' && (
        <p className="rounded-md border border-border bg-muted px-2 py-1 text-foreground">{k('chosen_existing')}</p>
      )}
      {card.similar_elsewhere > 0 && <p className="text-muted-foreground">{k('elsewhere', { count: card.similar_elsewhere })}</p>}
      <div>
        <p className="text-muted-foreground">{k('request')}</p>
        <p className="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted px-2 py-1 text-foreground">{card.request}</p>
      </div>
      {pending && <p className="text-muted-foreground">{k('nothing_yet')}</p>}
    </div>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </>
  )
}

/** Sentences joined; those ending in full-width punctuation (Chinese) join without a space. */
const join = (first: string, second: string) => second ? `${first}${/[。！？]$/.test(first) ? '' : ' '}${second}` : first

/** The card's title, by what it does: a reuse card that starts nothing only keeps the topic. */
export function informationFollowTitle(card: InformationFollowCard, t: (key: string) => string): string {
  return t(`information_center.follow_card.title.${card.mode === 'reuse' && !informationFollowCardStarts(card) ? 'reuse_kept' : card.mode}`)
}

/** What accepting did, from the accept result (`result_type: information_follow`); null when it is not one. */
export function informationFollowOutcome(out: unknown, t: (key: string) => string): string | null {
  const value = out as { result_type?: unknown; result?: { mode?: unknown; paused?: unknown; frequency_unchanged?: unknown } } | null
  if (value?.result_type !== 'information_follow' || !value.result) return null
  const mode = value.result.mode
  const base = mode === 'created' ? 'created' : mode === 'adjusted' ? 'adjusted'
    : mode === 'already_following' ? (value.result.paused ? 'already_following_paused' : 'already_following') : value.result.paused ? 'reused_paused' : 'reused'
  const text = t(`information_center.follow_card.result.${base}`)
  return value.result.frequency_unchanged ? join(text, t('information_center.follow_card.result.frequency_unchanged')) : text
}

/** A refused acceptance's reason, localized; null for other refusals. */
export function informationFollowRefusal(code: string | null, t: (key: string) => string): string | null {
  if (code === 'information_follow_executor_unavailable') return t('information_center.follow_card.refused.executor_unavailable')
  if (code === 'information_follow_executor_changed') return t('information_center.follow_card.refused.executor_changed')
  if (code === 'information_follow_card_outdated') return t('information_center.follow_card.refused.outdated')
  return null
}
