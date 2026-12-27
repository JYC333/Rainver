import { useSpaceLabel } from '../../core/useSpaceLabel'
import { useRecentConversations } from './recentConversations'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, FolderKanban, Layers, MessagesSquare } from 'lucide-react'
import type { AgentWorkItem, ProjectConversation } from '@rainver/protocol'
import { projectsApi, sessionsApi } from '../../api/client'
import type { Project, Session } from '../../types/api'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { formatNumber, formatRelativeTime } from '../../i18n/format'
import { cn } from '../../lib/utils'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { NeedsActionBadge, StatusIndicator } from '../conversation/ConversationStatus'
import { conversationFacts } from './conversationFacts'
import { useConversationFacts } from './useConversationStatus'
import { useDirectoryAttention, usePagedNode, type NodeCounts, type PageRequest, type PagedNode, type SpaceAttention } from './conversationDirectory'
import type { ConversationTarget } from './conversationTarget'
import { LocalActivityStatus, RowHeading } from './AttentionIndicators'
import { rowActivity } from './localActivity'
import { useLocalActivities, useSettleLocalActivity } from './useLocalActivity'

const PAGE = 50
export const treeRowKey = (spaceId: string, sessionId: string) => `${spaceId}:${sessionId}`

type OpenHandlers = {
  /** A conversation without its own Agent Work entry: the original conversation alone. */
  onOpenConversation: (target: ConversationTarget, keyboard: boolean) => void
  /** A Session-owned work: the same detail as For me, with its reasons, reading and controls. */
  onOpenWork: (item: AgentWorkItem, keyboard: boolean) => void
}

/**
 * Every conversation the person can read, Space → Project → conversation,
 * plus each Space's direct chats. Levels load only when expanded, through the
 * existing per-Space list endpoints with an explicit source Space, so each read
 * is reauthorized there; nothing is aggregated across Spaces on the server.
 * Counts come from the Shell attention store (all_visible), mounted while the
 * directory is shown; each row's status is the one every list shows.
 */
export function ConversationTree({ active, refreshToken, selectedKey, spaceFilter, ...open }: OpenHandlers & {
  active: boolean; refreshToken: number; selectedKey?: string; spaceFilter?: string
}) {
  const { t } = useAppTranslation()
  const { spaces: memberships } = useSpace()
  const spaceLabel = useSpaceLabel()
  const spaces = spaceFilter ? memberships.filter(space => space.id === spaceFilter) : memberships
  const attention = useDirectoryAttention(active)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  // A single Space has nothing to choose between, so it opens once the membership list has it.
  const only = spaces.length === 1 ? spaces[0]!.id : null
  const autoOpened = useRef(false)
  useEffect(() => {
    if (!only || autoOpened.current) return
    autoOpened.current = true
    setExpanded(current => new Set([...current, `space:${only}`]))
  }, [only])
  const toggle = useCallback((key: string) => setExpanded(current => {
    const next = new Set(current)
    if (!next.delete(key)) next.add(key)
    return next
  }), [])
  if (!spaces.length) return <p className="p-3 text-sm text-muted-foreground">{t('agent_work.tree_empty')}</p>
  return <div>
    {attention.status && <p role="status" className="border-b border-border px-3 py-2 text-xs text-muted-foreground">{t(`agent_work.tree_status_${attention.status}`)}</p>}
    <ul aria-label={t('agent_work.all_conversations')}>
      {spaces.map(space => {
        const key = `space:${space.id}`
        const status = attention.bySpace(space.id)
        return <li key={space.id} className="border-b border-border last:border-b-0">
          <NodeToggle nodeKey={key} expanded={expanded.has(key)} onToggle={toggle} depth={0} icon={<Layers className="size-3.5" />} label={spaceLabel(space.id) ?? space.name}
            counts={status.counts()} />
          {expanded.has(key) && <SpaceChildren active={active} spaceId={space.id} status={status} expanded={expanded} onToggle={toggle} refreshToken={refreshToken} selectedKey={selectedKey} {...open} />}
        </li>
      })}
    </ul>
  </div>
}

function CountBadges({ counts }: { counts: NodeCounts }) {
  const { t } = useAppTranslation()
  if (!counts.needs && !counts.unread) return null
  return <span className="flex shrink-0 items-center gap-1">
    <span className="sr-only">{t('agent_work.node_counts', { needs: formatNumber(counts.needs), unread: formatNumber(counts.unread) })}</span>
    {counts.needs > 0 && <Badge variant="warning" aria-hidden="true" title={t('agent_work.needs_action')}>{formatNumber(counts.needs)}</Badge>}
    {counts.unread > 0 && <Badge aria-hidden="true" title={t('agent_work.unread')}>{formatNumber(counts.unread)}</Badge>}
  </span>
}

const INDENT = ['pl-2', 'pl-6', 'pl-10'] as const
function NodeToggle({ nodeKey, expanded, onToggle, depth, icon, label, counts }: {
  nodeKey: string; expanded: boolean; onToggle: (key: string) => void; depth: 0 | 1; icon: ReactNode; label: string; counts?: NodeCounts
}) {
  return <button type="button" data-tree-nav="" aria-expanded={expanded} onClick={() => onToggle(nodeKey)}
    className={cn('flex w-full min-w-0 items-center gap-1.5 py-2 pr-3 text-left text-sm transition-colors hover:bg-accent/30',
      'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring', INDENT[depth], depth === 0 ? 'font-semibold' : 'font-medium')}>
    <ChevronRight aria-hidden="true" className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-90')} />
    <span aria-hidden="true" className="shrink-0 text-muted-foreground">{icon}</span>
    <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
    {counts && <CountBadges counts={counts} />}
  </button>
}

/** Loading, failure, empty and Load more for one level, with distinct copy. */
function LevelState<T extends { id: string }>({ node, depth, empty }: { node: PagedNode<T>; depth: 1 | 2; empty: string }) {
  const { t } = useAppTranslation()
  const inset = INDENT[depth]
  return <>
    {node.loading && !node.items.length && <p role="status" className={cn('py-2 pr-3 text-xs text-muted-foreground', inset)}>{t('agent_work.loading')}</p>}
    {node.error && <p role="alert" className={cn('flex flex-wrap items-center gap-2 py-2 pr-3 text-xs', inset, node.error === 'denied' ? 'text-muted-foreground' : 'text-destructive')}>
      {t(node.error === 'denied' ? 'agent_work.tree_denied' : node.error === 'offline' ? 'agent_work.offline' : node.error === 'changed' ? 'agent_work.tree_changed' : 'agent_work.tree_failed')}
      {node.error !== 'denied' && <Button size="sm" variant="outline" onClick={node.retry}>{t('agent_work.retry')}</Button>}
    </p>}
    {!node.loading && !node.error && node.total === 0 && <p className={cn('py-2 pr-3 text-xs text-muted-foreground', inset)}>{empty}</p>}
    {node.total !== null && node.items.length < node.total && !node.error && <div className={cn('py-1.5 pr-3', inset)}>
      <Button size="sm" variant="ghost" disabled={node.loading} aria-busy={node.loading || undefined} onClick={node.loadMore}>
        {t('agent_work.tree_load_more', { shown: formatNumber(node.items.length), total: formatNumber(node.total) })}
      </Button>
    </div>}
  </>
}

type ChildProps = OpenHandlers & { active: boolean; spaceId: string; status: SpaceAttention; expanded: Set<string>; onToggle: (key: string) => void; refreshToken: number; selectedKey?: string }

function SpaceChildren({ active, spaceId, status, expanded, onToggle, refreshToken, selectedKey, ...open }: ChildProps) {
  const { t } = useAppTranslation()
  const load = useCallback(({ offset, limit }: PageRequest, signal: AbortSignal) =>
    projectsApi.list({ status: 'active', limit, offset }, { spaceId, signal }), [spaceId])
  const projects = usePagedNode<Project>(load, active, refreshToken, PAGE)
  const directKey = `direct:${spaceId}`
  return <ul>
    {projects.items.filter(project => project.space_id === spaceId).map(project => {
      const key = `project:${spaceId}:${project.id}`
      return <li key={project.id}>
        <NodeToggle nodeKey={key} expanded={expanded.has(key)} onToggle={onToggle} depth={1} icon={<FolderKanban className="size-3.5" />} label={project.name}
          counts={status.counts({ kind: 'project', projectId: project.id })} />
        {expanded.has(key) && <ProjectConversations active={active} spaceId={spaceId} project={project} status={status} refreshToken={refreshToken} selectedKey={selectedKey} {...open} />}
      </li>
    })}
    <li><LevelState node={projects} depth={1} empty={t('agent_work.tree_no_projects')} /></li>
    <li>
      <NodeToggle nodeKey={directKey} expanded={expanded.has(directKey)} onToggle={onToggle} depth={1} icon={<MessagesSquare className="size-3.5" />} label={t('agent_work.direct_chats')}
        counts={status.counts({ kind: 'direct' })} />
      {expanded.has(directKey) && <DirectConversations active={active} projects={projects.items} spaceId={spaceId} status={status} refreshToken={refreshToken} selectedKey={selectedKey} {...open} />}
    </li>
  </ul>
}

type RowProps = OpenHandlers & { active: boolean; spaceId: string; status: SpaceAttention; refreshToken: number; selectedKey?: string }

function ProjectConversations({ active, spaceId, project, status, refreshToken, selectedKey, ...open }: RowProps & { project: Project }) {
  const { t } = useAppTranslation()
  // A pure read: expanding, paging or refreshing a Project here never enrols the viewer or changes a roster.
  const load = useCallback(({ offset, limit }: PageRequest, signal: AbortSignal) =>
    projectsApi.conversations(project.id, { limit, offset, enrol: false }, { spaceId, signal }), [project.id, spaceId])
  const node = usePagedNode<ProjectConversation>(load, active, refreshToken, PAGE)
  return <ul>
    {node.items.map(conversation => <li key={conversation.id}>
      <ConversationRow spaceId={spaceId} sessionId={conversation.id} title={conversation.title ?? t('agent_work.untitled_conversation')}
        detail={conversation.last_message_at ? t('agent_work.updated', { time: formatRelativeTime(conversation.last_message_at) }) : t('agent_work.no_messages')}
        status={status} selectedKey={selectedKey} {...open}
        target={{ space_id: spaceId, session_id: conversation.id, room_id: conversation.room_id, agent_id: null, project_id: project.id, projectName: project.name, title: conversation.title ?? t('agent_work.untitled_conversation') }} />
    </li>)}
    <li><LevelState node={node} depth={2} empty={t('agent_work.tree_no_conversations')} /></li>
  </ul>
}

function DirectConversations({ active, projects, spaceId, status, refreshToken, selectedKey, ...open }: RowProps & { projects: Project[] }) {
  const { t } = useAppTranslation()
  const { userId } = useSpace()
  const load = useCallback(({ offset, limit }: PageRequest, signal: AbortSignal) =>
    sessionsApi.list({ limit: String(limit), offset: String(offset) }, { spaceId, signal }), [spaceId])
  const node = usePagedNode<Session>(load, active, refreshToken, PAGE)
  return <ul>
    {node.items.filter(session => session.space_id === spaceId && session.user_id === userId && session.status === 'active').map(session => <li key={session.id}>
      <ConversationRow spaceId={spaceId} sessionId={session.id} title={session.title ?? t('agent_work.untitled_conversation')}
        detail={session.notebook_chat ? t('agent_work.notebook_chat') : t('agent_work.updated', { time: formatRelativeTime(session.updated_at) })}
        status={status} selectedKey={selectedKey} {...open}
        target={{ space_id: spaceId, notebook_chat: session.notebook_chat, session_id: session.id, room_id: null, agent_id: session.agent_id ?? null, project_id: session.project_id, projectName: projects.find(p => p.space_id === spaceId && p.id === session.project_id)?.name, title: session.title ?? t('agent_work.untitled_conversation') }} />
    </li>)}
    <li><LevelState node={node} depth={2} empty={t('agent_work.tree_no_direct')} /></li>
  </ul>
}

function ConversationRow({ spaceId, sessionId, title, detail, status, target, selectedKey, onOpenConversation, onOpenWork }: OpenHandlers & {
  spaceId: string; sessionId: string; title: string; detail: string; status: SpaceAttention
  target: ConversationTarget; selectedKey?: string
}) {
  const facts = useConversationFacts(spaceId, sessionId) ?? conversationFacts(null)
  const work: AgentWorkItem | undefined = status.sessionWork.get(sessionId)
  // This tab's in-flight send, decision or stop for exactly this Space and conversation.
  const local = rowActivity(useLocalActivities(), {
    spaceId, sessionIds: [sessionId], runs: status.sessionRuns.get(sessionId) ?? [], reasons: status.sessionReasons.get(sessionId) ?? [],
    listed: status.listsRun,
  }, 'directory')
  useSettleLocalActivity('directory', local.converged)
  const key = treeRowKey(spaceId, sessionId)
  const selected = selectedKey === key
  // A Session-owned work opens with its reasons and reading; anything else opens the conversation itself.
  const asWork = !target.notebook_chat && work?.access_level === 'full' && work.operations.some(operation => operation.kind === 'open_session') ? work : undefined
  return <button type="button" data-tree-nav="" data-tree-row={key} aria-current={selected ? 'true' : undefined}
    onClick={event => asWork ? onOpenWork(asWork, event.detail === 0) : onOpenConversation(target, event.detail === 0)}
    className={cn('flex w-full min-w-0 flex-col gap-0.5 py-2 pr-3 text-left transition-colors hover:bg-accent/30', INDENT[2],
      'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring', selected && 'bg-accent/40')}>
    <RowHeading title={title} className="text-sm text-foreground"
      trailing={<StatusIndicator facts={facts} />}>
      <LocalActivityStatus kind={local.pending} spinner={!facts.activity} />
      {facts.needsYou && <NeedsActionBadge facts={facts} />}
    </RowHeading>
    <span className="max-w-full truncate text-xs text-muted-foreground">{detail}</span>
  </button>
}

type RecentProps = OpenHandlers & { active: boolean; refreshToken: number; selectedKey?: string }

/** The person's newest conversations across their Spaces, or of the one they chose. */
export function RecentConversations({ spaceFilter, ...props }: RecentProps & { spaceFilter?: string }) {
  const { spaces, userId } = useSpace()
  const attention = useDirectoryAttention(props.active)
  const spaceIds = spaces.filter(space => !spaceFilter || space.id === spaceFilter).map(space => space.id).sort()
  // Nothing of a Space the person has left, or of another account, stays for even one render.
  return <RecentRows key={JSON.stringify([userId, ...spaceIds])} whose={{ userId, spaceIds }} bySpace={attention.bySpace} {...props} />
}

function RecentRows({ whose, bySpace, active, refreshToken, selectedKey, ...open }: RecentProps & {
  whose: { userId: string; spaceIds: readonly string[] }; bySpace: (spaceId: string) => SpaceAttention
}) {
  const { t } = useAppTranslation()
  const label = useSpaceLabel()
  const recent = useRecentConversations(whose, active, refreshToken)
  const names = (spaceIds: readonly string[]) => spaceIds.map(id => label(id) ?? t('agent_work.source_space')).join(t('space.list_separator'))
  return <>
    {recent.failed.length > 0 && <div className="p-2">
      <PartialSpacesNotice sources={recent.failed.map(space_id => ({ space_id, status: 'failed' }))} message="space.conversations_partial" onRetry={recent.retry} />
    </div>}
    {recent.denied.length > 0 && <p role="status" className="p-3 text-sm text-muted-foreground">{t('agent_work.recent_denied', { names: names(recent.denied) })}</p>}
    <div className="flex items-baseline justify-between gap-2 px-3 pt-2 text-xs text-muted-foreground">
      <h2 className="font-medium">{t('agent_work.recent_title')}</h2>
      {/* In the heading's line, so that rows do not move when it goes. */}
      {recent.loading && <span role="status">{t('agent_work.loading')}</span>}
    </div>
    {!recent.rows.length && !recent.loading && !recent.failed.length && !recent.denied.length
      && <p className="p-3 text-sm text-muted-foreground">{t('agent_work.tree_no_conversations')}</p>}
    <ul>{recent.rows.map(row => {
      const title = row.title || t('agent_work.untitled_conversation')
      return <li key={treeRowKey(row.space_id, row.session_id)} className="border-b border-border">
        <ConversationRow spaceId={row.space_id} sessionId={row.session_id} title={title} target={{ ...row, title }}
          detail={[label(row.space_id), row.projectName, row.notebook_chat ? t('agent_work.notebook_chat') : !row.room_id && t('agent_work.direct_chats'), formatRelativeTime(row.activity)].filter(Boolean).join(' · ')}
          status={bySpace(row.space_id)} selectedKey={selectedKey} {...open} />
      </li>
    })}</ul>
    {recent.more && <Button size="sm" variant="ghost" disabled={recent.readingOn} aria-busy={recent.readingOn || undefined} onClick={recent.loadMore}>{t('agent_work.load_more')}</Button>}
  </>
}
