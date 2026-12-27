import { lazy, Suspense, useContext } from 'react'
import { Check, Circle, Info, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { ToolCallTurnPart } from '../../types/api'
import { Tool, ToolContent, ToolHeader, ToolText, type ToolState } from '../../components/ai-elements/tool'
import { ConversationWorkOpen } from '../../components/ai-elements/conversation'
import { LocalMarkdownLink } from '../../components/ai-elements/markdownFileContext'
import { useTheme } from '../../contexts/ThemeContext'
import { useAppTranslation } from '../../i18n'
import { presentToolOutput } from './turnPresentation'

const CodeMirrorMerge = lazy(() => import('../project_files/CodeMirrorEditor').then(module => ({ default: module.CodeMirrorMerge })))

type Expansion = { expanded: Record<string, boolean>; onExpand: (id: string, open: boolean) => void; settled?: boolean }
const toolKey = (part: ToolCallTurnPart) => `tool:${part.index}`

type ToolOutcome = 'pending' | 'running' | 'succeeded' | 'failed' | 'recovered' | 'cancelled' | 'command_returned' | 'result_unreported'

function toolOutcome(part: ToolCallTurnPart, settled?: boolean): ToolOutcome {
  if (part.details?.cancelled) return 'cancelled'
  if (part.recovered) return 'recovered'
  if (part.status === 'failed') {
    const exitCode = toolExitCode(part)
    return exitCode !== null && exitCode !== 0 ? 'command_returned' : 'failed'
  }
  if (part.status === 'succeeded') return 'succeeded'
  return settled ? 'result_unreported' : part.status
}

function toolExitCode(part: ToolCallTurnPart, output = presentToolOutput(part.output)) {
  return part.details && Object.prototype.hasOwnProperty.call(part.details, 'exit_code') ? part.details.exit_code ?? null : output.exitCode
}

const outcomeIcons = {
  failed: TriangleAlert, cancelled: Info, command_returned: Info, result_unreported: Info,
  succeeded: Check, recovered: Check, running: LoaderCircle, pending: Circle,
}

const outcomeStates: Record<ToolOutcome, ToolState> = {
  failed: 'output-error', running: 'input-available', pending: 'input-streaming',
  succeeded: 'output-available', recovered: 'output-available', cancelled: 'output-available',
  command_returned: 'output-available', result_unreported: 'output-available',
}

export function ConversationToolGroup({ id, parts, expanded, onExpand, settled }: Expansion & { id: string; parts: ToolCallTurnPart[] }) {
  const { t } = useAppTranslation()
  const shownWhole = useContext(ConversationWorkOpen)
  const open = expanded[id] ?? (shownWhole || parts.some(part => expanded[toolKey(part)]))
  const counts = new Map<ToolOutcome, number>()
  for (const part of parts) {
    const outcome = toolOutcome(part, settled)
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1)
  }
  const order: readonly ToolOutcome[] = ['failed', 'running', 'pending', 'result_unreported', 'cancelled', 'command_returned', 'recovered', 'succeeded']
  const outcomes = order.filter(outcome => counts.has(outcome))
  const headline = outcomes[0]
  const Icon = outcomeIcons[headline]
  return <Tool open={open} onOpenChange={value => onExpand(id, value)}>
    <ToolHeader type="tool-group" title={t('conversation_ui.turn.tool_group')} state={outcomeStates[headline]}
      statusIndicator={<span className="flex min-w-0 flex-wrap items-center gap-x-1 text-[11px] text-muted-foreground">
        <Icon className="size-3 shrink-0" />
        {outcomes.map(outcome => <span key={outcome} className="whitespace-nowrap">{t(`conversation_ui.turn.group_${outcome}`, { count: counts.get(outcome) })}</span>)}
      </span>} />
    <ToolContent className="ml-2 w-auto space-y-0.5 rounded-none border-l border-border bg-transparent p-0 pl-2">
      {parts.map(part => <ConversationToolStep key={part.index} part={part} expanded={expanded} onExpand={onExpand} settled={settled} />)}
    </ToolContent>
  </Tool>
}

function ConversationToolHeader({ part, settled }: { part: ToolCallTurnPart; settled?: boolean }) {
  const { t } = useAppTranslation()
  const outcome = toolOutcome(part, settled)
  const read = part.kind === 'read' || part.kind === 'search'
  const labelKey = outcome === 'failed' ? (read ? 'read_unsuccessful' : 'step_failed')
    : outcome === 'command_returned' || outcome === 'result_unreported' ? outcome : `tool_${outcome}`
  const Icon = outcomeIcons[outcome]
  return <ToolHeader type={part.name} state={outcomeStates[outcome]} title={part.details?.title ?? part.name} kind={part.kind} expandable={isToolExpandable(part)}
      statusIndicator={<span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
        <Icon className={outcome === 'running' ? 'size-3 animate-spin' : 'size-3'} />{t(`conversation_ui.turn.${labelKey}`)}
      </span>} />
}

function isToolExpandable(part: ToolCallTurnPart): boolean {
  return part.input !== null || part.output !== null || part.status === 'failed' || Boolean(part.details?.locations?.length || part.details?.diffs?.length || part.details?.terminal_ids?.length)
}

export function ConversationToolStep({ part, expanded, onExpand, settled }: Expansion & { part: ToolCallTurnPart }) {
  const { t } = useAppTranslation()
  const result = presentToolOutput(part.output)
  const details = part.details
  const exitCode = toolExitCode(part, result)
  const failed = part.status === 'failed'
  const cancelled = details?.cancelled === true
  const outputText = result.text || details?.error
  const commandReturned = failed && exitCode !== null && exitCode !== 0
  const key = toolKey(part)
  const expandable = isToolExpandable(part)
  return <Tool open={expanded[key] ?? false} onOpenChange={open => onExpand(key, open)}>
    <ConversationToolHeader part={part} settled={settled} />
    {expandable && <ToolContent>
      {details?.name && details.name !== (details.title ?? part.name) && <p className="break-all text-xs text-muted-foreground">{details.name}</p>}
      {part.input !== null && <ToolText label={t('conversation_ui.turn.tool_input')} text={part.input} />}
      {details?.input_truncated && <p className="text-xs text-muted-foreground">{t('conversation_ui.turn.input_truncated')}</p>}
      {failed && !cancelled && <p className="text-xs text-muted-foreground">{t(part.recovered ? 'conversation_ui.turn.previous_tool_failure' : commandReturned ? 'conversation_ui.turn.nonzero_exit' : 'conversation_ui.turn.tool_failed')}</p>}
      {exitCode !== null && <p className="text-xs text-muted-foreground">{t('conversation_ui.turn.exit_code', { code: exitCode })}</p>}
      {details?.signal && <p className="text-xs text-muted-foreground">{t('conversation_ui.turn.signal', { signal: details.signal })}</p>}
      {details?.error && result.text && details.error !== result.text && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{details.error}</p>}
      {(result.truncated || details?.output_truncated) && <p className="text-xs text-muted-foreground">{t('conversation_ui.turn.output_truncated')}</p>}
      {(part.output !== null || failed || details?.error) && <ToolText label={t('conversation_ui.turn.tool_output')} text={outputText || t(failed && !commandReturned && !cancelled ? 'conversation_ui.turn.no_error_details' : 'conversation_ui.turn.no_output')} />}
      {details?.locations?.filter(location => !details.diffs?.some(diff => diff.path === location.path)).map(location => <div key={`${location.path}:${location.line}`} className="break-all text-xs">
        <LocalMarkdownLink href={location.path}>{location.path}{location.line != null ? `:${location.line}` : ''}</LocalMarkdownLink>
      </div>)}
      {details?.diffs?.map((diff, index) => <div key={`${diff.path}:${index}`} className="min-w-0 space-y-1">
        <div className="break-all text-xs"><LocalMarkdownLink href={diff.path}>{diff.path}</LocalMarkdownLink></div>
        <p className="text-xs text-muted-foreground">{t('conversation_ui.turn.reported_diff')}</p>
        {diff.truncated && <p className="text-xs text-muted-foreground">{t('conversation_ui.turn.diff_truncated')}</p>}
        <div className="max-h-64 min-h-20 min-w-0 overflow-auto rounded border border-border">
          <ReportedDiff original={diff.old_text ?? ''} current={diff.new_text} path={diff.path} />
        </div>
      </div>)}
      {details?.terminal_ids?.length && part.output === null ? <p className="text-xs text-muted-foreground">{t('conversation_ui.turn.terminal_output_unavailable')}</p> : null}
    </ToolContent>}
  </Tool>
}

function ReportedDiff({ original, current, path }: { original: string; current: string; path: string }) {
  const { theme } = useTheme()
  const { t } = useAppTranslation()
  return <Suspense fallback={<p className="p-2 text-xs text-muted-foreground">{t('conversation_ui.turn.loading_diff')}</p>}>
    <CodeMirrorMerge unified original={original} current={current} colorMode={theme} ariaLabel={t('conversation_ui.turn.file_changes', { path })} />
  </Suspense>
}
