import { phoneCompact } from '../../components/ui/phoneCompact'
import { ProjectPrivateChats } from "../personal_assistant/PrivateDirectory"
import { ProjectConversationsHeader } from './ProjectConversationsHeader'
import { ProjectHistoryImport } from './ProjectHistoryImport'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LimitedRoomDialog } from '../agent_groups/LimitedRoomDialog'
import { useParams, useSearchParams } from 'react-router-dom'
import { ChevronDown, History, MessageSquare, Plus, RefreshCw, Settings2, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { ambientSessionsApi, projectsApi } from '../../api/client'
import { errMsg } from '../../lib/utils'
import { SpaceLink as Link, useSpaceNavigate } from '../../core/spaceNav'
import type { ImportedSession, ProjectConversation, ProjectEmptyRoom } from '../../types/api'
import { Card } from '../../components/ui/card'
import { ImportedSessionBadges } from './ImportedSessionBadges'
import { Button } from '../../components/ui/button'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { audienceLabel, conversationAudienceLabel } from '../agent_groups/audience'
import { useAppTranslation } from '../../i18n'
import { formatDate, formatDateTime } from '../../i18n/format'
import { useSpace } from '../../contexts/SpaceContext'
import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh'
import { runFailureText } from '../conversation/runFailureText'
import { ConversationStatus } from '../conversation/ConversationStatus'

/**
 * Project conversations and imported CLI history, each in its own tab.
 *
 * The first of the Project's three conversation pages, beside its Rooms (the
 * explicit visibility boundary, ADR 0018 decision 2) and its Agents. The
 * default Room's conversations lead with no heading; a conversation of a
 * limited Room appears in a section titled by *who can see it*, whose ⚙
 * opens that Room's members. Rooms the viewer is not in are absent.
 */
export default function ProjectConversationsPage() {
  const { projectId = '', spaceId } = useParams()
  const scopeKey = JSON.stringify([spaceId, projectId])
  return <ProjectConversationLists key={scopeKey} projectId={projectId} scopeKey={scopeKey} />
}

function ProjectConversationLists({ projectId, scopeKey }: { projectId: string; scopeKey: string }) {
  const { t } = useAppTranslation()
  const [search, setSearch] = useSearchParams()
  const tab = search.get('tab') === 'imported' ? 'imported' : 'system'
  const [items, setItems] = useState<ProjectConversation[]>([])
  const [emptyRooms, setEmptyRooms] = useState<ProjectEmptyRoom[]>([])
  const [imported, setImported] = useState<ImportedSession[]>([])
  /** A failed read is said out loud; showing an empty section would claim there is no history. */
  const [importedLoading, setImportedLoading] = useState(true)
  const [importedAttempt, setImportedAttempt] = useState(0)
  const [importedFailed, setImportedFailed] = useState(false)
  const [pendingExtraction, setPendingExtraction] = useState<{ records: number; sessions: number } | null>(null)
  const [extracting, setExtracting] = useState(false)
  const [canWrite, setCanWrite] = useState(false)
  const [mainlineRoomId, setMainlineRoomId] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const showingRef = useRef(scopeKey)
  showingRef.current = scopeKey
  const navigate = useSpaceNavigate()

  const load = useCallback(async () => {
    void projectsApi.mainlineRoom(projectId).then(result => {
      if (showingRef.current === scopeKey) setMainlineRoomId(result.room.id)
    }, () => { if (showingRef.current === scopeKey) setMainlineRoomId(null) })
    setLoading(true)
    setFailed(false)
    try {
      const page = await projectsApi.conversations(projectId, { limit: 100 })
      if (showingRef.current !== scopeKey) return
      setItems(page.items)
      setEmptyRooms(page.empty_rooms ?? [])
      setCanWrite(page.viewer_can_write)
    } catch (error) {
      if (showingRef.current !== scopeKey) return
      setFailed(true)
      setItems([])
      setEmptyRooms([])
      setCanWrite(false)
      toast.error(errMsg(error))
    } finally {
      if (showingRef.current === scopeKey) setLoading(false)
    }
  }, [projectId, scopeKey])

  useEffect(() => {
    showingRef.current = scopeKey
    void load()
    return () => { showingRef.current = '' }
  }, [load, projectId, scopeKey])

  useEffect(() => {
    let active = true
    ambientSessionsApi.pendingExtraction(projectId).then(value => {
      if (active) setPendingExtraction(value)
    }, () => { if (active) setPendingExtraction(null) })
    return () => { active = false }
  }, [projectId, importedAttempt])

  useEffect(() => {
    if (tab !== 'imported') return
    let active = true
    setImportedLoading(true)
    ambientSessionsApi.listForProject(projectId).then(page => {
      if (active) { setImported(page.sessions); setImportedFailed(false) }
    }, () => {
      if (active) { setImported([]); setImportedFailed(true) }
    }).finally(() => { if (active) setImportedLoading(false) })
    return () => { active = false }
  }, [projectId, tab, importedAttempt])
  useProjectLiveRefresh(projectId, async () => {
    try {
      const page = await projectsApi.conversations(projectId, { limit: 100 })
      if (showingRef.current !== scopeKey) return
      setFailed(false)
      setItems(page.items)
      setEmptyRooms(page.empty_rooms ?? [])
      setCanWrite(page.viewer_can_write)
    } catch (error) {
      if (showingRef.current !== scopeKey || ![401, 403, 404, 409].includes((error as { status?: number })?.status ?? 0)) return
      setFailed(true)
      setItems([])
      setEmptyRooms([])
      setCanWrite(false)
    }
  }, tab === 'system' && !loading)

  async function extract() {
    setExtracting(true)
    try {
      const outcome = await ambientSessionsApi.extract(projectId)
      if (outcome.records_covered === 0) toast.info('Nothing new to read')
      else if (!outcome.brief_proposal_id && !outcome.memory_packet_proposal_id) {
        // Said plainly rather than as a success: reporting decisions "waiting
        // for review" when no proposal was made sends the person looking for
        // something that does not exist.
        toast.info(`Read ${outcome.records_covered} record${outcome.records_covered === 1 ? '' : 's'} and found nothing to propose`)
      } else {
        // Proposals, not writes: what was found is put to a person, and the
        // Brief changes only when they publish it.
        const parts = [
          // A Brief proposal can be constraints only, so counting decisions
          // unconditionally would announce "0 decisions" for real work.
          outcome.brief_proposal_id
            ? (outcome.decisions > 0
              ? `${outcome.decisions} decision${outcome.decisions === 1 ? '' : 's'} for the Brief`
              : 'an update for the Brief')
            : null,
          outcome.memory_packet_proposal_id ? `${outcome.facts} thing${outcome.facts === 1 ? '' : 's'} learned` : null,
        ].filter(Boolean)
        toast.success(`Read ${outcome.records_covered} record${outcome.records_covered === 1 ? '' : 's'} — ${parts.join(' and ')}, waiting for review`)
      }
      setImportedAttempt(attempt => attempt + 1)
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setExtracting(false)
    }
  }

  // Grouped by audience, in the order the server returned: the Project's own
  // conversations first, then each limited group by last activity. The server
  // has already excluded groups the viewer is not in, so this renders whatever
  // it was given and never has to decide visibility itself.
  const groups = useMemo(() => {
    const byRoom = new Map<string, { room: ProjectConversation; items: ProjectConversation[] }>()
    for (const item of items) {
      const existing = byRoom.get(item.room_id)
      if (existing) existing.items.push(item)
      else byRoom.set(item.room_id, { room: item, items: [item] })
    }
    return [...byRoom.values()]
  }, [items])
  const shared = groups.filter(group => group.room.room_is_mainline)
  const limited = groups.filter(group => !group.room.room_is_mainline)
  const emptyLimitedRooms = emptyRooms.filter(room => !room.room_is_mainline)

  return (
    <div className="space-y-4 p-4 md:p-6">
      <ProjectConversationsHeader current="conversations" title={t('personal_assistant.directory_title')} description={t('personal_assistant.directory_subtitle')}
        actions={<>
          <ProjectHistoryImport projectId={projectId!} showReminder={false} />
          {pendingExtraction && pendingExtraction.records > 0 && (
            <Button size="sm" variant="outline" disabled={extracting} onClick={() => void extract()}>
              <Sparkles className="size-4" />
              {t('project_ui.conversations.extract', { count: pendingExtraction.records })}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" className={phoneCompact}>
                <Plus className="size-4" />{t('personal_assistant.directory_new')}<ChevronDown className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            {/* Two entries, because there are exactly two answers to "who
                should see this": everyone in the Project, or a group you
                name. The boundary is chosen once, here, and never asked
                about again. */}
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={!mainlineRoomId}
                // `new=1` or the Room page opens whichever conversation was
                // most recently active — which is the opposite of what this
                // entry offers.
                onSelect={() => { if (mainlineRoomId) navigate(`/projects/${projectId}/rooms?room=${mainlineRoomId}&new=1`) }}
              >
                {t('personal_assistant.directory_main')}
              </DropdownMenuItem>
              {/* Opening a Room asserts writer authority on the Project;
                  speaking in the one that already exists does not. */}
              {canWrite && (
                <DropdownMenuItem onSelect={() => setPickerOpen(true)}>
                  {t('personal_assistant.directory_limited')}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </>} />

      <LimitedRoomDialog
        open={pickerOpen}
        projectId={projectId}
        onClose={() => setPickerOpen(false)}
        onOpened={room => { setPickerOpen(false); navigate(`/projects/${projectId}/rooms?room=${room.id}&new=1`) }}
      />

      <Tabs value={tab} onValueChange={value => setSearch(current => {
        const next = new URLSearchParams(current)
        if (value === 'imported') next.set('tab', 'imported')
        else next.delete('tab')
        return next
      }, { replace: true, preventScrollReset: true })}>
        <TabsList aria-label={t('conversation_ui.imported.conversation_tabs')} className="w-full max-md:h-[52px] sm:w-auto">
          <TabsTrigger value="system" className="flex-1 max-md:h-[44px]">{t('conversation_ui.imported.system_tab')}</TabsTrigger>
          <TabsTrigger value="imported" className="flex-1 max-md:h-[44px]">{t('conversation_ui.imported.imported_tab')}</TabsTrigger>
        </TabsList>
        <TabsContent value="system" className="space-y-5">
          <ProjectPrivateChats projectId={projectId} />
          {loading ? (
            <Skeleton className="h-40 w-full" />
          ) : failed ? (
            <Card className="flex items-center justify-between gap-3 p-4">
              <p className="text-sm text-muted-foreground">{t('project_ui.conversations.load_failed')}</p>
              <Button size="sm" variant="outline" onClick={() => void load()}><RefreshCw className="size-4" />{t('conversation_ui.imported.choose_retry')}</Button>
            </Card>
          ) : items.length === 0 && emptyLimitedRooms.length === 0 ? (
            <EmptyState
              title={t('personal_assistant.directory_empty')}
              description={t('personal_assistant.directory_start')}
            />
          ) : (
            <>
              {shared.map(group => (
                // No heading: these are the Project's conversations, and naming
                // the container would put a word in front of the only thing most
                // Projects have.
                <Section key={group.room.room_id} items={group.items} projectId={projectId} />
              ))}
              {limited.map(group => (
                <Section
                  key={group.room.room_id}
                  title={audienceLabel({
                    otherMemberNames: group.room.room_other_member_names,
                    agentCount: group.room.room_agent_count,
                  })}
                  rosterHref={`/projects/${projectId}/rooms?room=${group.room.room_id}&view=members`}
                  items={group.items}
                  projectId={projectId}
                />
              ))}
              {/* A limited group somebody opened and has not spoken in yet. It
                  would otherwise be invisible on the only page that lists it, and
                  a Room is reached through its conversations. */}
              {emptyLimitedRooms.map(room => (
                <section key={room.room_id} className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-muted-foreground">
                      {audienceLabel({
                        otherMemberNames: room.room_other_member_names,
                        agentCount: room.room_agent_count,
                      })}
                    </h2>
                    <Button size="sm" variant="ghost" asChild>
                      <Link to={`/projects/${projectId}/rooms?room=${room.room_id}&view=members`} aria-label={t('project_ui.conversations.manage_group')}>
                        <Settings2 className="size-4" />
                      </Link>
                    </Button>
                  </div>
                  <Link to={`/projects/${projectId}/rooms?room=${room.room_id}&new=1`} className="block">
                    <Card className="flex items-center gap-3 p-3 text-sm text-muted-foreground hover:bg-muted/40">
                      <MessageSquare className="size-4 shrink-0" />
                      {t('project_ui.conversations.nothing_said')}
                    </Card>
                  </Link>
                </section>
              ))}
            </>
          )}
        </TabsContent>
        <TabsContent value="imported">
          {importedLoading ? (
            <Skeleton className="h-40 w-full" />
          ) : importedFailed ? (
            <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
              <p className="text-sm text-muted-foreground">{t('conversation_ui.imported.tab_load_failed')}</p>
              <Button size="sm" variant="outline" onClick={() => setImportedAttempt(attempt => attempt + 1)}>
                <RefreshCw className="size-4" />{t('conversation_ui.imported.choose_retry')}
              </Button>
            </Card>
          ) : imported.length === 0 ? (
            <EmptyState title={t('conversation_ui.imported.tab_empty')} />
          ) : (
            <ImportedSection items={imported} projectId={projectId} />
          )}
        </TabsContent>
      </Tabs>
    </div>
  )
}

function Section({ title, rosterHref, items, projectId }: {
  title?: string
  rosterHref?: string
  items: ProjectConversation[]
  projectId: string
}) {
  const { activeSpaceId } = useSpace()
  const { t } = useAppTranslation()
  if (items.length === 0) return null
  return (
    <section className="space-y-2">
      {title && (
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-muted-foreground">{title}</h2>
          {rosterHref && (
            // Roster management is reached from the section it governs, which
            // is the only place the question "who is in this?" comes up.
            <Button size="sm" variant="ghost" asChild>
              <Link to={rosterHref} aria-label={t('project_ui.conversations.manage_named', { title })}>
                <Settings2 className="size-4" />
              </Link>
            </Button>
          )}
        </div>
      )}
      <div className="space-y-2">
        {items.map(item => (
          <Link
            key={item.id}
            to={`/projects/${projectId}/rooms?room=${item.room_id}&conversation=${item.id}`}
            className="block"
            data-testid={`conversation-${item.id}`}
          >
            <Card className="flex items-start gap-3 p-3 hover:bg-muted/40">
              <MessageSquare className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium" title={item.title ?? undefined}>{item.title ?? 'Untitled conversation'}</span>
                  <ConversationStatus spaceId={activeSpaceId} sessionId={item.id} />
                </div>
                {/* A conversation frozen when someone joined without its
                    history is read by fewer people than its section names. */}
                {item.audience?.restricted && (
                  <p className="mt-0.5 truncate text-[11px] text-muted-foreground" data-testid={`conversation-audience-${item.id}`}>
                    {conversationAudienceLabel({ isMainline: item.room_is_mainline, roomOtherMemberNames: item.room_other_member_names, audience: item.audience }, t)}
                  </p>
                )}
                <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <p className="min-w-0 flex-1 truncate">
                    {item.last_message_notice ? (item.last_message_notice.kind === 'review' ? t('conversation_ui.turn.review') : runFailureText(t, item.last_message_notice.error_code))
                      : item.last_message_preview ? <>
                      <span>{t(item.last_message_role === 'user' ? 'project_ui.conversations.from_you' : 'project_ui.conversations.from_agent')}</span>
                      {' · '}{item.last_message_preview}
                    </> : t('project_ui.conversations.no_messages')}
                  </p>
                  <time className="shrink-0 text-[11px]" dateTime={item.last_message_at ?? item.created_at}>
                    <span className="sm:hidden">{formatDate(item.last_message_at ?? item.created_at)}</span>
                    <span className="hidden sm:inline">{formatDateTime(item.last_message_at ?? item.created_at)}</span>
                  </time>
                  <span className="hidden shrink-0 text-[11px] lg:inline">
                    {t('project_ui.conversations.messages', { count: item.message_count })}
                  </span>
                </div>
              </div>
            </Card>
          </Link>
        ))}
      </div>
    </section>
  )
}

/**
 * Sessions imported from a paired machine's own CLI.
 *
 * Marked read-only in the row itself rather than only on the page it opens:
 * the whole risk of showing these beside real conversations is someone
 * expecting to be able to reply.
 */
function ImportedSection({ items, projectId }: { items: ImportedSession[]; projectId: string }) {
  const { t } = useAppTranslation()
  return (
    <div className="space-y-2">
      {items.map(session => (
        <Link
          key={session.id}
          to={`/projects/${projectId}/imported-sessions/${session.id}`}
          className="block"
          data-testid={`imported-session-${session.id}`}
        >
          <Card className="flex items-start gap-3 p-3 hover:bg-muted/40">
            <History className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{session.title ?? t('project_ui.conversations.imported_session')}</span>
                <ImportedSessionBadges session={session} readOnly compact />
              </div>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {t('project_ui.conversations.imported_from', { runtime: session.runtime_key })}
                {session.cwd && ` · ${session.cwd}`}
              </p>
            </div>
            <div className="shrink-0 text-right text-[11px] text-muted-foreground">
              {session.last_record_at && <time dateTime={session.last_record_at}>{formatDateTime(session.last_record_at, { timeStyle: 'medium' })}</time>}
              <div>{t('project_ui.conversations.records', { count: session.record_count })}</div>
            </div>
          </Card>
        </Link>
      ))}
    </div>
  )
}
