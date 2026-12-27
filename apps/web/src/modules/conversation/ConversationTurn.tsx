import { ConversationSubagents } from './ConversationSubagents'
import { ConversationFilePreview } from "./ConversationFilePreview"
import { MarkdownOutputScope } from "../../components/ai-elements/markdownFileContext"
import { RunModelLabel } from './RunModelLabel'
import { AlertTriangle, ChevronRight, Info, ListChecks } from 'lucide-react'
import { useRef } from 'react'
import type { RunTurn, TurnPart } from '../../types/api'
import { Message, MessageContent, MessageResponse } from '../../components/ai-elements/message'
import {
  Plan, PlanContent, PlanHeader, PlanTitle, PlanTrigger,
} from '../../components/ai-elements/plan'
import { Shimmer } from '../../components/ai-elements/shimmer'
import { cn } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { presentConversationParts, progressTextIndexes, conversationWorkItems, historicalRetryWaits } from './turnPresentation'
import { runFailureText } from './runFailureText'
import { ConversationToolGroup, ConversationToolStep } from './ConversationToolStep'
import { Button } from '../../components/ui/button'
import { useConversationDisclosure } from '../../components/ai-elements/conversation'

/**
 * One Agent turn, in whichever of its four states it is in.
 *
 * Every surface that shows a conversation with an Agent renders through this:
 * the Room page, the Project and Agent chat panels, the notebook panel. The
 * turn arrives as parts (see `@rainver/protocol`), so this does not know or
 * care whether the Agent ran on the server or on a paired machine.
 *
 * The four states are the same bubble, not four components:
 *
 * - **Working** — compact tool history as it happens, with text in order.
 * - **Blocked** — stopped, waiting on the person: an authorization to grant,
 *   a review somebody owes it. Said plainly, because a turn that looks busy
 *   while it is actually waiting on you is the worst of the four.
 * - **Done** — the reply is the bubble; the steps fold into one line above it.
 * - **Failed** — the same bubble carries the failure; failed and diagnostic
 *   steps stay open.
 *
 * A failure is told in words the reader can act on, never as the runtime's own
 * text. What a retry already got past is not told at all while the turn goes
 * on; once it is done, it is in the folded work.
 *
 * Nothing about a Run is shown in the conversation: a blocked turn is resolved
 * at the decision controls its surface shows with it, and the runtime's debug
 * output stays in the server's records.
 *
 * `action_preview` parts are deliberately not rendered. Both surfaces show a
 * Proposal from the assistant message's own record instead, which is what
 * survives a reload and what carries the live reconciliation against the
 * Proposal's real status. Rendering the part as well would put the same
 * decision on screen twice, with the copy that has no live status on top.
 */
export function ConversationTurn({
  turn,
  className,
  paused = false,
  segment,
  unread,
}: {
  turn: RunTurn
  className?: string
  /** The Room is already showing the dependency wait above this turn. */
  paused?: boolean
  /**
   * Shows only these of the turn's parts: the transcript places a turn's work
   * among the messages that arrived meanwhile (`turnTimeline.ts`). Everything
   * said once per turn — model, state, waiting — is left to its `own` segment.
   */
  segment?: { id: string; parts: TurnPart[]; own: boolean }
  /**
   * Only the saved reply stands here (`unreadTurn`): its turn is being read, and the line its work folds into is
   * kept for it, or is not going to be.
   */
  unread?: 'reading' | 'not_read'
}) {
  const { t } = useAppTranslation()
  const [disclosure, setDisclosure] = useConversationDisclosure(segment?.id ?? turn.run_id)
  const { work: showWork, tools: expanded } = disclosure
  const onExpand = (id: string, open: boolean) => {
    setDisclosure(current => ({ ...current, tools: { ...current.tools, [id]: open } }))
  }
  const own = segment?.own ?? true
  // The reply stays the element it is when its turn arrives, whichever part of the turn it then is.
  const stoodFirst = useRef(Boolean(unread)).current
  const shown = new Set(shownTurnParts(turn, t).map(part => part.index))
  const presentedParts = (segment?.parts ?? turn.parts).filter(part => shown.has(part.index))
  const subagents = presentedParts.filter(part => part.type === 'subagent')
  const childTools = new Map<string, Extract<TurnPart, { type: 'tool_call' }>[]>()
  for (const part of presentedParts) {
    if (part.type !== 'tool_call' || !part.details?.subagent_key) continue
    const key = part.details.subagent_key
    const tools = childTools.get(key) ?? []
    tools.push(part)
    childTools.set(key, tools)
  }
  const childKeys = new Set(subagents.map(part => part.key))
  const shownParts = presentedParts.filter(part => part.type !== 'tool_call'
    || !part.details?.subagent_key || !childKeys.has(part.details.subagent_key))
  const steps = shownParts.filter(isStep)
  const reply = stoodFirst ? shownParts.filter(part => part.type === 'text').at(-1) : undefined
  const progress = progressTextIndexes(turn.parts)
  const workCount = steps.length + shownParts.filter(part => progress.has(part.index)).length
  const working = turn.state === 'working'
  const blocked = turn.state === 'blocked'
  const stopped = turn.parts.some(part => part.type === 'diagnostic' && part.error_code === 'run_cancelled')
  // Finished work folds away; failed and blocked work does not, because it is
  // the explanation. A turn still running shows its steps because they are
  // what is happening.
  const stepsOpen = working || blocked || turn.state === 'failed' || showWork
  return (
    <ConversationFilePreview key={turn.run_id} runId={turn.run_id} outputs={turn.outputs ?? (working || blocked ? [] : undefined)} allowLegacyOutputs={!working && !blocked && !unread}><Message from="assistant" className={cn('gap-1.5', className)}>
      <MessageContent className="w-full gap-2">
        {own && <RunModelLabel model={turn.model_selection} />}
        {/*
          Offered whenever the work *can* be folded — which is once the turn
          is over and went well. While it runs, and when it failed, the steps
          are the point and there is nothing to fold.
        */}
        {workCount > 0 && !working && !blocked && turn.state !== 'failed' && (
          <Button
            variant="ghost" size="sm"
            data-conversation-disclosure
            aria-expanded={showWork}
            onClick={() => setDisclosure(current => ({ ...current, work: !current.work }))}
            className="flex w-fit items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <ChevronRight className={cn('size-3 transition-transform', showWork && 'rotate-90')} />
            <span>{showWork ? t('conversation_ui.turn.hide_work') : t('conversation_ui.turn.show_work', { count: workCount })}</span>
          </Button>
        )}

        {unread === 'reading' && (
          <Button variant="ghost" size="sm" disabled className="flex w-fit items-center gap-1 text-[11px] text-muted-foreground">
            <ChevronRight className="size-3" />
            <span>{t('conversation_ui.turn.reading_work')}</span>
          </Button>
        )}

        <div className="flex flex-col gap-0.5 empty:hidden">
          {conversationWorkItems(shownParts).map(item => {
            if (item.type === 'tools') return stepsOpen ? <ConversationToolGroup key={item.id} id={item.id} parts={item.parts} expanded={expanded} onExpand={onExpand} settled={turn.state === 'done' || turn.state === 'failed'} /> : null
            const { part } = item
            if (part.type === 'text') {
              if (progress.has(part.index)) {
                if (!stepsOpen) return null
                return <div key={part.index} className="my-1 border-l-2 border-border pl-3 text-sm text-muted-foreground">
                  <MarkdownOutputScope outputRef={part.output_ref}><MessageResponse>{part.text}</MessageResponse></MarkdownOutputScope>
                </div>
              }
              return <MarkdownOutputScope key={part === reply ? 'reply' : part.index} outputRef={part.output_ref}><MessageResponse>{part.text}</MessageResponse></MarkdownOutputScope>
            }
            if (part.type === 'action_preview' || part.type === 'reasoning') return null
            // The runtime's own titled notice is addressed to the reader; a recovered failure is work.
            const attention = part.type === 'diagnostic' && part.error_code === 'runtime_notice' && part.level !== 'info'
            if (!stepsOpen && !attention) return null
            if (part.type === 'subagent') {
              return part === subagents[0] && <ConversationSubagents key={part.index}
                parts={subagents} toolsByChild={childTools} expanded={expanded} onExpand={onExpand}
                settled={!working && !blocked} />
            }
            if (part.type === 'tool_call') return <ConversationToolStep key={part.index} part={part} expanded={expanded} onExpand={onExpand} settled={turn.state === 'done' || turn.state === 'failed'} />
            return <TurnStep key={part.index} part={part} />
          })}
        </div>

        {own && turn.state === 'failed' && !stopped && (
          <span className="flex w-fit items-center gap-1.5 text-xs text-destructive">
            <AlertTriangle className="size-3" /> {t('conversation_ui.turn.failed')}
          </span>
        )}

        {own && blocked && (
          <div className="flex items-center gap-2 rounded-md bg-warning/10 px-2 py-1.5 text-xs text-foreground">
            <AlertTriangle className="size-3 shrink-0" />
            <span>
              {turn.blocked_on === 'authorization'
                ? t('conversation_ui.turn.blocked_authorization')
                : turn.blocked_on === 'quota' ? t('conversation_ui.turn.blocked_quota')
                : turn.blocked_on === 'workspace'
                  ? t('conversation_ui.turn.blocked_workspace')
                  : t('conversation_ui.turn.blocked_decision')}
            </span>
          </div>
        )}

        {/*
          Shown for as long as the turn is running, not only before it has
          said anything: a reply that has stopped growing and a reply that is
          still arriving look identical without it.
        */}
        {own && working && !paused && <Shimmer className="text-sm">{t('conversation_ui.turn.working')}</Shimmer>}
      </MessageContent>
    </Message></ConversationFilePreview>
  )
}

/**
 * The turn's parts a reader is shown, judged over the whole turn: a wait that
 * ended or a failure told twice is one fact wherever its parts are placed.
 */
export function shownTurnParts(turn: RunTurn, t: Translate): TurnPart[] {
  const historicalWaits = historicalRetryWaits(turn.parts, turn.state === 'done' || turn.state === 'failed')
  const told = new Set<string>()
  return presentConversationParts(turn.parts, historicalWaits).filter(part => {
    if (part.type === 'text') return Boolean(part.text.trim())
    if (part.type !== 'diagnostic') return true
    const text = diagnosticText(part, t)
    if (!text || (turn.state === 'working' && part.level === 'error' && part.error_code !== 'runtime_notice')) return false
    if (part.level !== 'error') return true
    // Two records of one failure read the same once worded.
    if (told.has(text)) return false
    told.add(text)
    return true
  })
}

type Translate = (key: string, options?: Record<string, string>) => string

/** A part that is work rather than what the Agent said. */
type StepPart = Extract<TurnPart, { type: 'tool_call' | 'plan' | 'diagnostic' | 'subagent' }>

function isStep(part: TurnPart): part is StepPart {
  return part.type === 'tool_call' || part.type === 'plan' || part.type === 'diagnostic' || part.type === 'subagent'
}

function TurnStep({ part }: { part: Exclude<StepPart, { type: 'tool_call' | 'subagent' }> }) {
  const { t } = useAppTranslation()
  if (part.type === 'plan') {
    return (
      <Plan defaultOpen className="mb-0 rounded border-0 p-0">
        <PlanHeader className="mb-0 min-h-7 flex-row items-center gap-1.5 px-1.5">
          <ListChecks className="size-3.5 shrink-0 text-muted-foreground" />
          <PlanTitle className="text-xs font-normal normal-case tracking-normal">{t('conversation_ui.turn.plan')}</PlanTitle>
          <PlanTrigger className="ml-auto size-7 [&_svg]:size-3.5" />
        </PlanHeader>
        <PlanContent className="ml-5 space-y-1 px-1.5 pb-1 text-xs text-muted-foreground">
          {part.entries.map((entry, index) => (
            <div key={index} className={entry.status === 'completed' ? 'line-through opacity-60' : undefined}>
              {entry.content}
            </div>
          ))}
        </PlanContent>
      </Plan>
    )
  }

  if (part.type === 'diagnostic') {
    return (
      <div className={cn(
        'flex min-h-7 items-center gap-1.5 rounded px-1.5 py-1 text-xs',
        part.level === 'error'
          ? 'bg-destructive/10 text-destructive'
          : 'text-muted-foreground',
      )}>
        {part.level === 'error'
          ? <AlertTriangle className="size-3.5 shrink-0" />
          : <Info className="size-3.5 shrink-0" />}
        <span className="whitespace-pre-wrap break-words">{diagnosticText(part, t)}</span>
      </div>
    )
  }

  return null
}

/** Diagnostics the server reports as a code rather than prose, worded in the reader's language. */
const LOCALIZED_DIAGNOSTIC_KEYS: Record<string, string> = {
  run_cancelled: 'conversation_ui.turn.stopped',
  run_quiet: 'conversation_ui.turn.run_quiet',
  runtime_auth_none: 'conversation_ui.turn.runtime_auth_none',
  runtime_auth_available: 'conversation_ui.turn.runtime_auth_available',
  runtime_compacting: 'conversation_ui.turn.runtime_compacting',
  runtime_compacted: 'conversation_ui.turn.runtime_compacted',
  runtime_compaction_failed: 'conversation_ui.turn.runtime_compaction_failed',
  runtime_compaction_cancelled: 'conversation_ui.turn.runtime_compaction_cancelled',
  runtime_retry_waiting: 'conversation_ui.turn.runtime_retry_waiting',
  runtime_retry_finished: 'conversation_ui.turn.runtime_retry_finished',
  runtime_subagent_running: 'conversation_ui.turn.runtime_subagent_running',
  runtime_subagent_waiting: 'conversation_ui.turn.runtime_subagent_waiting',
  runtime_subagent_done: 'conversation_ui.turn.runtime_subagent_done',
}

/** The server retries these by itself; nothing is lost and nobody has to act. */
const SELF_RETRIED_WARNINGS = new Set(['chat_finalization_failed', 'task_run_settle_failed'])

/**
 * A diagnostic in the reader's language, or null when it has nothing to tell.
 * Only the runtime's own titled notice keeps its text: any other unrecognized
 * one is a raw record, which stays in the Run's log.
 */
function diagnosticText(part: Extract<TurnPart, { type: 'diagnostic' }>, t: Translate): string | null {
  if (part.error_code === 'runtime_notice') return part.text
  const key = part.error_code ? LOCALIZED_DIAGNOSTIC_KEYS[part.error_code] : undefined
  if (key) return t(key, { time: formatDateTime(part.text), name: part.text })
  if (part.level === 'error') return runFailureText(t, part.error_code, part.text)
  if (part.level !== 'warning' || SELF_RETRIED_WARNINGS.has(part.error_code ?? '')) return null
  return t(`conversation_ui.turn.warning.${part.error_code === 'managed_tool_degraded' ? 'managed_tool_degraded' : 'other'}`)
}
