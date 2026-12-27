import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { ObjectNoteReferences } from '../knowledge/ObjectNoteReferences'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { takeReferences } from './pendingReferences'
import { useLocation, useOutletContext, useParams, useSearchParams } from 'react-router-dom'
import { Archive, ArchiveRestore, Trash2, ArrowLeft, Info, Loader2, MessageSquare, MessageSquarePlus, RefreshCw, Users } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi, projectFoldersApi, projectsApi, roomsApi, spacesApi } from '../../api/client'
import { SpaceLink as Link } from '../../core/spaceNav'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { cn, errMsg } from '../../lib/utils'
import { sessionEpoch } from '../../lib/sessionResidue'
import { isConversationAccessRefusal } from '../../lib/conversationPageCache'
import type {
  ThreadReferencePick,
  AgentOut,
  ConversationExecutionSummary,
  Project,
  ProjectFolder,
  ProjectOverview,
  ProjectReader,
  Room,
  RoomConversation as RoomConversationRecord,
  RoomDetail,
  RoomPendingApproval,
  RoomPendingApprovalListResponse,
  SpaceMember,
} from '../../types/api'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardTitle } from '../../components/ui/card'
import { ConfirmDialog } from '../../components/ui/dialog'
import { EmptyState } from '../../components/ui/empty-state'
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { RoomRosterPanel } from './RoomRosterPanel'
import { RoomsIndex } from './RoomsIndex'
import { RoomConversationTrash } from './RoomConversationTrash'
import { LIST_PAGE_SIZE, loadAllPages } from '../../lib/loadAllPages'
import { audienceLabel, conversationAudienceLabel, rosterCountsLabel, roomVisibilityLabel } from './audience'
import { displayRoomTitle as roomTitle } from './roomTitle'
import { CREATED_AGENT_PARAM } from '../projects/agentCreationReturn'
import { ROOM_RECIPIENT_PARAM, atRecipientTarget, roomRecipientTarget, type RoomRecipientTarget } from './roomRecipient'
import { ConversationSurface } from '../conversation/ConversationSurface'
import { openingRoom } from '../conversation/openingHistory'
import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh'
import { readRoomConversations, sortRoomConversations, useRoomConversationRefresh, type RoomConversationRefresh } from '../conversation/useRoomConversationRefresh'
import { ConversationStatus } from '../conversation/ConversationStatus'
import { ConversationExecutionPreflight } from '../conversation/ConversationExecutionPreflight'
import { conversationInputSourcesFromExecutionSummary } from '../conversation/ConversationInputComposer'

import { useMobileBreakpoint, useMobileConversation } from '../conversation/mobile/useMobileConversation'
import { ConversationResults } from '../agent_work/ConversationResults'
import { MobileConversationNavigation } from '../conversation/mobile/MobileConversationNavigation'
import type { ProjectAreaOutletContext } from '../projects/ProjectAreaLayout'

/**
 * A Project's Rooms, one Room, and one Room conversation.
 *
 * Three levels, each with its own URL so a link opens exactly what it names:
 *
 * - no `room` — the Rooms index: every Room the viewer is a member of, with
 *   who can see it and who is in it.
 * - `room` — that Room's conversation list, or its members with
 *   `view=members`. Entering a Room never jumps into its newest conversation.
 * - `room` + `conversation` (or `new=1`) — one conversation, naming its Room,
 *   with the way back to that Room's list. An existing deep link to a
 *   conversation keeps opening it directly.
 *
 * A Room is a visibility boundary (ADR 0018): its members are who can see; the
 * recipients a message names are who is asked, chosen in the composer.
 */
export default function AgentGroupsPage() {
  const { t } = useAppTranslation()
  const { activeSpaceId, userId, spaces } = useSpace()
  const { projectId: projectRouteId } = useParams()
  const [search, setSearch] = useSearchParams()
  const location = useLocation()
  /**
   * The new-conversation draft this entry of the browser's history holds, or
   * the draft the conversation it shows became; null for any other entry.
   * Every draft of a Room has the same address (`new=1`), but each entry is
   * its own draft: going back or forward to another entry is another draft,
   * even at the same address. The identity is kept in the entry's history
   * state, so the page's own in-place address changes (taking up a handoff,
   * the draft becoming its conversation) keep it, and a reload or a return
   * to the entry finds the same draft. What is handed to a draft — a
   * recipient, picked content, a setup — and what is written in it belong to
   * it alone.
   */
  const entryState = location.state !== null && typeof location.state === 'object' ? location.state as Record<string, unknown> : {}
  const entryDraft = typeof entryState[ROOM_DRAFT_STATE] === 'string' ? entryState[ROOM_DRAFT_STATE] as string : null
  // The first entry of a page load has no key of its own ("default").
  const [unkeyedDraft] = useState(() => crypto.randomUUID())
  const draftInstance = search.get('new') === '1'
    ? entryDraft ?? (location.key === 'default' ? unkeyedDraft : location.key)
    : entryDraft
  const draftInstanceRef = useRef(draftInstance)
  draftInstanceRef.current = draftInstance
  const entryStateRef = useRef(entryState)
  entryStateRef.current = entryState
  /**
   * References handed over by another page — an imported session's "Continue
   * in Rainver" — for the Conversation draft the user will explicitly open.
   *
   * Passed through session storage rather than the URL because it is a list,
   * not an id, and read once so a reload does not resurrect a pick the person
   * abandoned. Keyed by **Room** and by the draft it was made for; keying it
   * at all is what stops this state — which outlives every conversation
   * switch on the page — from attaching to the next Room or draft someone
   * opens.
   */
  const [pendingReferences, setPendingReferences] = useState<{ roomId: string; draft: string | null; picks: ThreadReferencePick[] } | null>(() => {
    const referencedRoomId = search.get('room')
    if (search.get('reference') !== '1' || !referencedRoomId) return null
    const picks = takeReferences(referencedRoomId)
    return picks ? { roomId: referencedRoomId, draft: draftInstance, picks } : null
  })
  const roomId = search.get('room')
  const conversationId = search.get('conversation')
  /**
   * The named conversation's first page, asked for beside the Room instead of
   * after it. The transcript takes it over once the Room and its list have
   * authorized the conversation, and reads for itself if anything it depends on
   * changed meanwhile. The identity is the one ConversationSurface reads under.
   */
  const actionRole = spaces?.find(space => space.id === activeSpaceId)?.role ?? 'member'
  const opening = useMemo(() => roomId && conversationId && activeSpaceId
    ? openingRoom({ spaceId: activeSpaceId, actionUserId: userId, actionRole }, roomId, conversationId) : undefined,
  [activeSpaceId, userId, actionRole, roomId, conversationId])
  const openingRef = useRef(opening)
  openingRef.current = opening
  useProjectLiveRefresh(projectRouteId ?? '', () => {}, Boolean(projectRouteId && opening), version => {
    // Inside a Room already on screen the transcript mounts at once and reads for itself.
    if (detail?.room.id !== roomId) opening?.start(version)
  }, opening)
  useEffect(() => () => opening?.discard(), [opening])
  /**
   * The Agent the person chose elsewhere (the personal Assistant's Room
   * handoff) to receive their next messages, read once from the address with
   * the destination it was chosen for: this Room and one of its
   * conversations, or the new conversation (`conversationId: null`, then the
   * conversation that draft becomes). The shared conversation shows it,
   * refuses the send while it is not a participant, and its send is the
   * Room's own. Leaving that destination drops it; it never follows the
   * person to another conversation, draft or Room. `choice` counts the
   * handoffs, so choosing the same Agent again is still a new choice;
   * `handoffs` is the latest count, which a verdict on the destination is
   * bound to. A new conversation's recipient belongs to the draft its address
   * opened (`draft`), and to the conversation that draft becomes.
   */
  const [recipient, setRecipient] = useState<(RoomRecipientTarget & { choice: number; draft: string | null }) | null>(null)
  const [handoffs, setHandoffs] = useState(0)
  /**
   * When the page began asking about the conversation the address names: the
   * handoff to it, or the latest of its own reads (`performance.now()`). A
   * whole list asked for before then does not answer for it — see
   * `listJudgesTarget`. Retrying keeps it, since the earlier read was asked
   * all the same; leaving the conversation drops it.
   */
  const [targetAsked, setTargetAsked] = useState<{ roomId: string; conversationId: string; at: number } | null>(null)
  const requestedRecipient = search.get(ROOM_RECIPIENT_PARAM)
  // When this address was first rendered: a handoff it carries was made by then.
  const addressAt = useMemo(() => performance.now(), [search])
  /**
   * The address whose handoff has been taken up. It is taken up while that
   * address renders, in one update with everything it binds — the recipient,
   * the handoff count and when the page began asking about its conversation —
   * so nothing rendered or run for the address sees the page without it: a
   * whole list asked for before the handoff never judges its conversation
   * first, and a refusal can only come after it. On a page that was already
   * open, `searchRef` still holds the previous address; this render's
   * `search` is the one the handoff navigated to, and Room, conversation or
   * `new=1`, and the Agent are taken together from it.
   */
  const [handoffAddress, setHandoffAddress] = useState<URLSearchParams | null>(null)
  if (requestedRecipient && handoffAddress !== search) {
    const target = roomRecipientTarget(search)
    const choice = handoffs + 1
    setHandoffAddress(search)
    setHandoffs(choice)
    setRecipient(target && { ...target, choice, draft: target.conversationId === null ? draftInstance : null })
    if (target?.conversationId) setTargetAsked({ roomId: target.roomId, conversationId: target.conversationId, at: addressAt })
  }
  useEffect(() => {
    // Only the request itself leaves the address, and the entry keeps the
    // draft it holds: the same draft before and after.
    const keepDraft = draftInstance !== null && entryDraft !== draftInstance
    if (!requestedRecipient && !keepDraft) return
    setSearch(current => { const next = new URLSearchParams(current); next.delete(ROOM_RECIPIENT_PARAM); return next },
      { replace: true, state: draftInstance === null ? location.state : { ...entryStateRef.current, [ROOM_DRAFT_STATE]: draftInstance } })
  }, [requestedRecipient, search, setSearch, draftInstance, entryDraft, location.state])
  /**
   * A refusal of a Room's reads drops every handoff made for that Room up to
   * it — the one on screen and a new conversation's that has no conversation
   * yet — so a later successful read does not bring it back. A handoff made
   * after it (the person choosing again) is a new one.
   */
  const dropRoomHandoffs = useCallback((refusedRoomId: string) => {
    setRecipient(current => current?.roomId === refusedRoomId ? null : current)
  }, [])
  const membersView = search.get('view') === 'members'
  const archivedView = search.get('view') === 'archived'
  const trashView = search.get('view') === 'trash'
  const createdAgentId = search.get(CREATED_AGENT_PARAM)
  /**
   * Deliberately composing a new conversation rather than simply having none
   * selected. "Nothing selected" is the Room's conversation list.
   */
  const startingNew = search.get('new') === '1'
  const inConversation = Boolean(roomId && (conversationId || startingNew))
  const mobile = useMobileBreakpoint()
  useMobileConversation(inConversation)
  // Read inside callbacks that must not depend on the current query string.
  const searchRef = useRef(search)
  useEffect(() => { searchRef.current = search }, [search])
  const projectFilter = projectRouteId || search.get('project') || undefined
  const [projects, setProjects] = useState<Project[]>([])
  const [agents, setAgents] = useState<AgentOut[]>([])
  const [spaceMembers, setSpaceMembers] = useState<SpaceMember[]>([])
  /**
   * Who may be invited into a Room here. Project-scoped, so it is loaded with
   * the Project rather than the Space catalog, and empty until then — the
   * roster panel simply offers nobody rather than offering the wrong people.
   */
  const [projectReaders, setProjectReaders] = useState<ProjectReader[]>([])
  const [pendingApprovals, setPendingApprovals] = useState<RoomPendingApproval[]>([])
  const [detail, setDetail] = useState<RoomDetail | null>(null)
  // Inside a Project its layout already reads, and keeps current, the overview shown beside the Room.
  const layout = useOutletContext<Partial<ProjectAreaOutletContext> | null>()?.snapshot
  const layoutProjectId = layout && projectRouteId
  const [ownOverview, setOverview] = useState<ProjectOverview | null>(null)
  const overview = layout && detail?.room.project_id === layoutProjectId ? layout.overview : ownOverview
  const [boundFolderName, setBoundFolderName] = useState<string | null>(null)
  const [conversationToDelete, setConversationToDelete] = useState<RoomConversationRecord | null>(null)
  const [archivedConversations, setArchivedConversations] = useState<RoomConversationRecord[]>([])
  const [archiveLoading, setArchiveLoading] = useState(false)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [changingArchive, setChangingArchive] = useState<string | null>(null)
  const [conversations, setConversations] = useState<RoomConversationRecord[]>([])
  useEffect(() => {
    if (!recipient || requestedRecipient) return
    if (recipient.roomId === roomId && recipient.conversationId === null && conversationId && recipient.draft === draftInstance) {
      // The draft it was chosen for has become this conversation.
      setRecipient({ ...recipient, conversationId })
    } else if (!atRecipientTarget(recipient, roomId, conversationId, draftInstance)) {
      setRecipient(null)
    }
  }, [recipient, requestedRecipient, roomId, conversationId, draftInstance])
  /**
   * Conversations the page knows exist as of a moment (`performance.now()`)
   * that no whole list asked for since has answered: one it created, sent
   * into or read (a send, a setup, the open conversation's read-back) as of
   * when it learned of it, and one a partial read held (a target's own read,
   * a first page) as of when that read was asked for.
   */
  const locallyCommittedConversations = useRef(new Map<string, { conversation: RoomConversationRecord; at: number }>())
  /**
   * When the newest whole list of a Room the page applied was asked for. Every
   * list read is ordered against it: one asked for earlier — whole, partial or
   * incomplete — has been answered by it and changes nothing.
   */
  const wholeListAt = useRef<{ roomId: string; at: number } | null>(null)
  const [executionReady, setExecutionReady] = useState(false)
  const [delegatedPane, setDelegatedPane] = useState(false)
  const [executionSummary, setExecutionSummary] = useState<ConversationExecutionSummary | null>(null)
  const catalogRequestSequence = useRef(0)
  const roomRequestSequence = useRef(0)
  const [roomLoading, setRoomLoading] = useState(false)
  const [roomLoadError, setRoomLoadError] = useState<string | null>(null)
  /**
   * Whether the conversation list the page holds is whole — the one fact every
   * list read (the Room's load, the background refresh, a target's own read)
   * reports through `applyConversationList` or `listIncomplete`. `loading`: a
   * whole list is still to come — none has been read of this Room yet, a
   * conversation the address named was shown once the Room and its first page
   * were authorized while the older pages are read, or the background
   * refresh's pages kept disagreeing and it reads again. `failed`:
   * the older pages could not be read this time (a 503 or a dropped
   * connection, not a refusal); what was read stays and only the remainder is
   * retried. Only a `complete` list can say a conversation is not there, and
   * only of a conversation the page was not yet asking about when that list
   * was asked for (`requestedAt`): see `listJudgesTarget`.
   */
  const [conversationList, setConversationList] = useState<ConversationListFact>(LIST_LOADING)
  /**
   * Puts one read of `listRoomId`'s conversations, asked for at `read.at`, on
   * the page. The newest request is the answer: a read asked for before the
   * whole list already applied changes nothing. A whole list replaces what is
   * held and settles the list as complete; a partial one only adds to it,
   * since what it did not reach says nothing, and vouches for what it holds as
   * of when it was asked for. Neither takes back a conversation the page knows
   * of as of a later moment — one it created, sent into or read, or one a
   * later partial read (a target's own read) held — nor a held copy newer than
   * the read's. A whole list asked for later than that is the answer,
   * including that a conversation is gone.
   */
  const applyConversationList = useCallback((listRoomId: string, items: RoomConversationRecord[], read: { at: number; whole: boolean }) => {
    if (answeredSince(wholeListAt.current, listRoomId, read.at)) return
    const known = locallyCommittedConversations.current
    if (read.whole) wholeListAt.current = { roomId: listRoomId, at: read.at }
    const observed = new Set(items.map(conversation => conversation.id))
    const pending: RoomConversationRecord[] = []
    for (const [id, local] of known) {
      if (read.whole && local.at < read.at) known.delete(id)
      else if (!observed.has(id) && local.conversation.room_id === listRoomId) pending.push(local.conversation)
    }
    if (!read.whole) {
      for (const conversation of items) {
        if ((known.get(conversation.id)?.at ?? -Infinity) < read.at) known.set(conversation.id, { conversation, at: read.at })
      }
    }
    const listed = [...items, ...pending]
    const listedIds = new Set(listed.map(conversation => conversation.id))
    setConversations(current => {
      const held = new Map(current.map(item => [item.id, item]))
      const kept = read.whole ? [] : current.filter(item => item.room_id === listRoomId && !listedIds.has(item.id))
      return sortConversationsNewestFirst([...listed, ...kept].map(conversation => {
        const local = held.get(conversation.id)
        return local && Date.parse(local.updated_at) > Date.parse(conversation.updated_at) ? local : conversation
      }))
    })
    if (read.whole) setConversationList({ state: 'complete', requestedAt: read.at })
  }, [])
  /**
   * A read asked for at `at` found the list incomplete: still being read
   * (`loading`) or its older pages not read this time (`failed`). A whole list
   * asked for after it has already answered, and stands.
   */
  const listIncomplete = useCallback((listRoomId: string, at: number, state: 'loading' | 'failed') => {
    if (answeredSince(wholeListAt.current, listRoomId, at)) return
    setConversationList(current => state === 'failed' ? LIST_FAILED : current.state === 'complete' ? LIST_LOADING : current)
  }, [])
  const loadCatalog = useCallback(async () => {
    if (!activeSpaceId) return
    const requestSequence = ++catalogRequestSequence.current
    const pendingApprovalsRequest: Promise<RoomPendingApprovalListResponse> = typeof roomsApi.pendingApprovals === 'function'
      ? roomsApi.pendingApprovals({ limit: 100 })
      : Promise.resolve({ items: [], total: 0, limit: 100, offset: 0 })
    const [projectPage, agentList, members, approvalPage, readerPage] = await Promise.all([
      projectsApi.list({ status: 'active', limit: 100 }),
      agentsApi.list({ status: 'active' }),
      spacesApi.members(activeSpaceId),
      pendingApprovalsRequest,
      // Only meaningful inside a Project. Failure is not fatal: an empty
      // candidate list hides the invite control, which is the safe direction.
      projectFilter ? projectsApi.readers(projectFilter).catch(() => ({ readers: [] })) : Promise.resolve({ readers: [] }),
    ])
    if (requestSequence !== catalogRequestSequence.current) return
    const selectableAgents = agentList.filter(agent => agent.agent_kind !== 'system_assistant')
    setProjects(projectPage.items)
    setAgents(selectableAgents)
    setSpaceMembers(members)
    setProjectReaders(readerPage.readers)
    setPendingApprovals(approvalPage.items)
  }, [activeSpaceId, projectFilter])

  async function decidePendingApproval(item: RoomPendingApproval, decision: 'approved' | 'rejected') {
    try {
      await roomsApi.decideInvitation(item.room_id, item.invitation_id, {
        agent_id: item.agent_id,
        decision,
      })
      await loadCatalog()
      toast.success(decision === 'approved' ? t('collab_ui.room.approved') : t('collab_ui.room.rejected'))
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  const loadRoom = useCallback(async () => {
    // A callback kept from an earlier Room (a roster change finishing after a
    // switch) must not load that Room over the one now selected.
    if (roomId !== searchRef.current.get('room')) return
    const requestSequence = ++roomRequestSequence.current
    if (!roomId) {
      setDetail(null)
      setConversations([])
      locallyCommittedConversations.current.clear()
      wholeListAt.current = null
      setBoundFolderName(null)
      setOverview(null)
      setExecutionReady(false)
      setConversationList(LIST_LOADING)
      return
    }
    // A refusal of this Room's reads drops everything read of it under the
    // earlier access, including a recipient handed over for it: reading the
    // Room again later is a new visit, not the old handoff coming back.
    // The page then says so with a retry, whichever caller started the read.
    const dropRoom = (error: unknown) => {
      openingRef.current?.discard()
      setRoomLoadError(errMsg(error))
      setDetail(null)
      setConversations([])
      locallyCommittedConversations.current.clear()
      wholeListAt.current = null
      setConversationList(LIST_LOADING)
      dropRoomHandoffs(roomId)
    }
    const current = () => requestSequence === roomRequestSequence.current
    // The Room and its conversation list are read together, and each one's
    // refusal is acted on when it arrives: the other failing first for the
    // moment (a 503) or not having answered yet does not hide it. Only this
    // Room's current read can drop anything.
    const refusalDrops = <T,>(read: Promise<T>) => {
      read.catch(error => {
        if (current() && isConversationAccessRefusal(error)) dropRoom(error)
      })
      return read
    }
    const detailRead = refusalDrops(roomsApi.get(roomId))
    // What stands beside the conversation needs only the Room, not its list,
    // however many pages that has.
    const contextRead = detailRead.then(({ room }) => Promise.all([
      room.project_folder_id
        ? projectFoldersApi.listExecutionReady(room.project_id, {
            status: 'active',
            limit: String(LIST_PAGE_SIZE),
          })
        : Promise.resolve({ items: [] as ProjectFolder[] }),
      // Ambient Project state beside the conversation: the
      // same Overview contract the Project Overview page renders, never a
      // Room-specific read. A failure here should not block the Room from
      // loading.
      room.project_id === layoutProjectId ? null : projectsApi.getOverview(room.project_id).catch(() => null),
    ]))
    // Awaited below, after the Room itself; its failure is reported there.
    contextRead.catch(() => {})
    // The list is read as the background refresh reads it: every page at one
    // visible revision, or no whole list this time. `first` is the latest
    // attempt's first page, which says what it holds as of when it was asked for.
    const first: { page?: { items: RoomConversationRecord[]; at: number }; openedEarly?: boolean } = {}
    const listRead = refusalDrops(readRoomConversations(roomId, {
      onFirstPage: async (items, at, more) => {
        first.page = { items, at }
        // Entering the Room at a conversation (or a new one), it is shown as
        // soon as the Room and its first page are authorized: from that page,
        // or — older than it — by its own read, which neither the older pages'
        // failure for the moment nor their not having answered yet holds back.
        if (!more || roomHeld.current || !(searchRef.current.get('conversation') || searchRef.current.get('new') === '1')) return
        const nextDetail = await detailRead.catch(() => null)
        if (!nextDetail || !current()) return
        first.openedEarly = true
        setDetail(nextDetail)
        applyConversationList(roomId, items, { at, whole: false })
        listIncomplete(roomId, at, 'loading')
      },
    })).catch(error => {
      // A read a newer one replaced, or one for a Room since left, changes
      // nothing. A refusal is about the whole Room's list, and the first page
      // failing is the Room's load failing.
      if (!current()) return { state: 'superseded' as const }
      if (isConversationAccessRefusal(error) || !first.page) throw error
      // Anything else is the moment, not the access: a conversation opened
      // early stays open with what was read, and only the rest is retried.
      listIncomplete(roomId, first.page.at, 'failed')
      if (!first.openedEarly) throw error
      return { state: 'failed' as const }
    })
    const [nextDetail, list] = await Promise.all([detailRead, listRead])
    if (!current() || list.state === 'superseded') return
    setDetail(nextDetail)
    if (list.state === 'complete') {
      // A whole list the background refresh asked for after this load stands.
      applyConversationList(roomId, list.snapshot.items, { at: list.requestedAt, whole: true })
    } else {
      // An incomplete list says nothing of what it did not reach: a
      // conversation held beyond it (one the target's own read joined) stays.
      // Pages that kept disagreeing end this read; the background refresh
      // reads the whole list again.
      if (first.page) applyConversationList(roomId, first.page.items, { at: first.page.at, whole: false })
      if (list.state === 'incomplete') listIncomplete(roomId, list.requestedAt, 'loading')
    }

    const [folderPage, nextOverview] = await contextRead
    if (requestSequence !== roomRequestSequence.current) return
    setOverview(nextOverview)
    setBoundFolderName(
      nextDetail.room.project_folder_id
        ? folderPage.items.find(folder =>
            folder.id === nextDetail.room.project_folder_id)?.name
          ?? t('collab_ui.conversation.folder_unavailable')
        : null,
    )
  }, [applyConversationList, dropRoomHandoffs, layoutProjectId, listIncomplete, roomId, t])

  useEffect(() => {
    loadCatalog().catch(error => toast.error(errMsg(error)))
  }, [loadCatalog])

  /**
   * Loads the Room, reporting a failure on the page and as a toast; a retry goes through here too.
   *
   * Only the newest load reports. One a refusal started reads the Room that was
   * refused; when the person has moved to another Room since (or the refused one
   * is being read again), its late failure, toast and spinner belong to a page
   * that is no longer on screen. `loadRoom` already discards its late success.
   */
  const reportSequence = useRef(0)
  const loadRoomReporting = useCallback(async (isWanted: () => boolean = () => true) => {
    const report = ++reportSequence.current
    const isCurrent = () => isWanted() && report === reportSequence.current
    setRoomLoading(true)
    setRoomLoadError(null)
    try {
      await loadRoom()
    } catch (error) {
      if (!isCurrent()) return
      const message = errMsg(error)
      setRoomLoadError(message)
      toast.error(message)
    } finally {
      if (isCurrent()) setRoomLoading(false)
    }
  }, [loadRoom])

  useEffect(() => {
    let cancelled = false
    setDetail(null)
    setConversations([])
    setBoundFolderName(null)
    setOverview(null)
    setExecutionReady(false)
    setConversationList(LIST_LOADING)
    void loadRoomReporting(() => !cancelled)
    return () => { cancelled = true }
  }, [loadRoomReporting])
  // Leaving the page disowns every load still out, including one a refusal or
  // the retry button started: its late failure belongs to a page no longer shown.
  useEffect(() => {
    const sequence = reportSequence
    return () => { sequence.current += 1 }
  }, [])

  /**
   * The Room, or the conversation open in it, was refused to this viewer
   * (401/403/404) after the page had read it. Nothing read under the earlier
   * access stays: the page drops what it holds, leaves the conversation, and
   * reads the Room again — which shows the Room without that conversation,
   * or the Room's own refusal with a way to retry.
   */
  const roomHeld = useRef(false)
  useEffect(() => { roomHeld.current = detail !== null }, [detail])
  const roomUnreadable = useCallback((error: unknown) => {
    // The conversation and the Room's list are both polled, so one loss of
    // access is usually reported twice. It is handled once: after the first,
    // the page holds nothing of the Room for a second report to be about.
    if (!roomId || !isConversationAccessRefusal(error) || !roomHeld.current) return
    roomHeld.current = false
    openingRef.current?.discard()
    // Its handoffs go with it, a new conversation's too: reading the Room
    // again is a new visit, not the old handoff coming back.
    dropRoomHandoffs(roomId)
    setDetail(null)
    setConversations([])
    locallyCommittedConversations.current.clear()
    wholeListAt.current = null
    setBoundFolderName(null)
    setOverview(null)
    setExecutionReady(false)
    setConversationList(LIST_LOADING)
    if (searchRef.current.get('conversation')) setSearch({ room: roomId })
    void loadRoomReporting()
  }, [dropRoomHandoffs, loadRoomReporting, roomId, setSearch])
  /**
   * The background refresh's reads, through the same list fact as the Room's
   * load. A whole list settles whether the list is complete, so a target it
   * does not hold is unavailable at once, and one that pages kept
   * disagreeing about is not an empty list: nothing is dropped, and a target
   * not held is judged by its own read until a whole list arrives. The
   * server saying the list is unchanged is that list again, as of when this
   * read was asked for: the list the server returned for that revision, not
   * the one on the page, which may hold what other reads added.
   */
  const refreshConversations = useCallback((refresh: RoomConversationRefresh) => {
    if (!roomId) return
    if (refresh.state === 'incomplete') listIncomplete(roomId, refresh.requestedAt, 'loading')
    else applyConversationList(roomId, refresh.items, { at: refresh.requestedAt, whole: true })
  }, [applyConversationList, listIncomplete, roomId])
  // Only while the Room is held: a refused Room is not listed again until it loads.
  useRoomConversationRefresh(detail ? roomId : null, refreshConversations, undefined, roomUnreadable)

  useEffect(() => {
    if (!archivedView || !roomId) return
    let cancelled = false
    setArchivedConversations([])
    setArchiveError(null)
    setArchiveLoading(true)
    void loadAllPages((limit, offset) => roomsApi.conversations(roomId, { limit, offset, status: 'archived' }))
      .then(items => { if (!cancelled) setArchivedConversations(items) })
      .catch(error => { if (!cancelled) setArchiveError(errMsg(error)) })
      .finally(() => { if (!cancelled) setArchiveLoading(false) })
    return () => { cancelled = true }
  }, [archivedView, roomId])

  async function setConversationArchived(conversation: RoomConversationRecord, archive: boolean) {
    setChangingArchive(conversation.id)
    try {
      await roomsApi.setConversationArchived(conversation.room_id, conversation.id, archive, { spaceId: conversation.space_id })
      locallyCommittedConversations.current.delete(conversation.id)
      if (archive) setConversations(current => current.filter(item => item.id !== conversation.id))
      else setArchivedConversations(current => current.filter(item => item.id !== conversation.id))
      await loadRoom()
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setChangingArchive(null)
    }
  }

  /**
   * Start a thread, optionally carrying picked content into it.
   *
   * Deselect, rather than create: the explicit preflight opens a draft only
   * after the user asks for it, so this opens a new draft — an entry of its
   * own in the browser's history — and clears the setup state; its setup
   * later makes it a conversation (`promoteDraft`).
   *
   * Starting one *without* picks drops any that were held — they were made
   * for a thread the person then abandoned, and re-arming them later would
   * attach content to a thread nobody chose it for. Pressing "New" on the
   * unstarted draft already open is a no-op: it keeps that draft, with what
   * is written and picked in it.
   */
  function startConversation(picks?: ThreadReferencePick[]) {
    if (!roomId) return
    if (startingNew && !conversationId && !picks?.length) return
    const draft = crypto.randomUUID()
    setPendingReferences(picks?.length ? { roomId, draft, picks } : null)
    setSearch({ room: roomId, new: '1' }, { state: { [ROOM_DRAFT_STATE]: draft } })
    setExecutionReady(false)
  }

  async function deleteConversation(conversation: RoomConversationRecord) {
    try {
      await roomsApi.deleteConversation(conversation.room_id, conversation.id, { spaceId: conversation.space_id })
      locallyCommittedConversations.current.delete(conversation.id)
      setConversations(current => current.filter(item => item.id !== conversation.id))
      setArchivedConversations(current => current.filter(item => item.id !== conversation.id))
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  function deleteConversationButton(conversation: RoomConversationRecord) {
    const label = t('collab_ui.room.delete_conversation')
    return (
      <Button size="icon" variant="ghost" className="text-destructive" aria-label={label} title={label}
        disabled={conversation.is_running || changingArchive !== null} onClick={() => setConversationToDelete(conversation)}>
        <Trash2 className="size-4" />
      </Button>
    )
  }

  function openConversation(id: string) {
    if (!roomId) return
    setExecutionReady(false)
    setSearch({ room: roomId, conversation: id })
  }

  const currentConversation = conversations.find(item => item.id === conversationId) ?? null
  // Not in what was read of the Room: its own read or the whole list decides,
  // and the page asked for earlier may be a refusal that no longer holds.
  useEffect(() => {
    if (detail && !currentConversation) openingRef.current?.discard()
  }, [detail, currentConversation])
  /**
   * A conversation the address names that the Room's list does not hold
   * while the list is incomplete — its older pages are still being read or
   * failed for the moment, or the refresh's pages disagreed — may simply not
   * be loaded yet, so that alone never calls it unavailable. Its own read
   * decides: readable and active, it joins the list and opens; refused
   * (401/403/404) or no longer active, it is unavailable; otherwise it is not
   * loaded this time, with a retry.
   *
   * A verdict belongs to one read: of this target, at this retry, for the
   * handoffs made up to it. Leaving the target, retrying, or a new handoff
   * (even of the same target) asks again, and a verdict for anything else —
   * a late answer, or one from an earlier visit — is not this target's.
   *
   * The whole list answers only for a target the page was not yet asking
   * about when that list was asked for (`targetAsked`): one handed over since,
   * or whose own read was sent since — on any retry — is judged by its own
   * read (or a whole list asked for after it). A retry ends the earlier
   * read's verdict, not that it was asked. A refusal is never held back by this.
   */
  type TargetRead = { roomId: string; conversationId: string; attempt: number; handoff: number }
  const [unlistedTarget, setUnlistedTarget] = useState<TargetRead & { state: 'checking' | 'failed' | 'unavailable' } | null>(null)
  const [unlistedAttempt, setUnlistedAttempt] = useState(0)
  useEffect(() => {
    setTargetAsked(current => current?.roomId === roomId && current.conversationId === conversationId ? current : null)
  }, [roomId, conversationId])
  const targetVerdict = unlistedTarget && unlistedTarget.roomId === roomId && unlistedTarget.conversationId === conversationId
    && unlistedTarget.attempt === unlistedAttempt && unlistedTarget.handoff === handoffs ? unlistedTarget : null
  const targetAskedAt = targetAsked && targetAsked.roomId === roomId && targetAsked.conversationId === conversationId
    ? targetAsked.at : -Infinity
  const listJudgesTarget = conversationList.state === 'complete' && conversationList.requestedAt > targetAskedAt
  const unlistedTargetNeedsRead = Boolean(roomId && conversationId && detail?.room.id === roomId && !currentConversation && !listJudgesTarget)
  useEffect(() => {
    if (!unlistedTargetNeedsRead || !roomId || !conversationId) {
      setUnlistedTarget(null)
      return
    }
    let cancelled = false
    const requestedAt = performance.now()
    const read: TargetRead = { roomId, conversationId, attempt: unlistedAttempt, handoff: handoffs }
    setUnlistedTarget({ ...read, state: 'checking' })
    setTargetAsked({ roomId, conversationId, at: requestedAt })
    roomsApi.messages(roomId, conversationId, { limit: 1, offset: 0 }).then(page => {
      if (cancelled) return
      const found = page.conversation
      if (found?.id === conversationId && found.room_id === roomId && found.status === 'active') {
        // It exists as of this read: a whole list asked for before it does
        // not take it back, one asked for after it is the answer.
        applyConversationList(roomId, [found], { at: requestedAt, whole: false })
        setUnlistedTarget(null)
      } else {
        setUnlistedTarget({ ...read, state: 'unavailable' })
      }
    }, error => {
      if (cancelled) return
      setUnlistedTarget({ ...read, state: isConversationAccessRefusal(error) ? 'unavailable' : 'failed' })
    })
    return () => { cancelled = true }
  }, [unlistedTargetNeedsRead, roomId, conversationId, unlistedAttempt, handoffs, applyConversationList])
  // What the page says of a named conversation it does not hold: unavailable
  // (its own read, or the whole list, says so), not loaded this time, or
  // still loading (no whole list yet, or its own read is out). A whole list
  // that answers for it is the answer however many other reads of the Room
  // are still out.
  const missingConversation: null | 'loading' | 'failed' | 'unavailable' = !conversationId || currentConversation ? null
    : targetVerdict?.state === 'unavailable' ? 'unavailable'
    : !listJudgesTarget && targetVerdict?.state === 'failed' ? 'failed'
    : !listJudgesTarget ? 'loading'
    : 'unavailable'
  /**
   * A recipient handed over for a conversation found unavailable here is
   * dropped with it — whether its own read refused it or the Room's whole
   * list does not hold it. A later read that lists it again (a focus refresh)
   * is not that handoff coming back; the person chooses again. A failure for
   * the moment keeps it. Its own read judges only the handoffs made up to it:
   * a newer handoff of the same conversation is asked about again, never
   * dropped by an earlier answer. A whole list that answers for the target
   * judges every handoff of it; one asked for before this page created or
   * read the conversation, or before the handoff, keeps it.
   */
  const unavailableThrough = missingConversation !== 'unavailable' ? null
    : !listJudgesTarget ? targetVerdict?.handoff ?? null
    : Number.POSITIVE_INFINITY
  useEffect(() => {
    if (unavailableThrough === null || !roomId || !conversationId || detail?.room.id !== roomId) return
    setRecipient(current => current?.roomId === roomId && current.conversationId === conversationId
      && current.choice <= unavailableThrough ? null : current)
  }, [unavailableThrough, roomId, conversationId, detail])
  /**
   * The picks this render hands to the composer, if any.
   *
   * Only into the unstarted conversation they were made for; never onto a
   * thread that already exists. One binding rather than two copies of the
   * condition, because the send handler has to know whether this render was
   * the one that used them before it may clear them.
   */
  const referencesForThisThread = detail && pendingReferences
    && pendingReferences.roomId === detail.room.id
    && pendingReferences.draft !== null && pendingReferences.draft === draftInstance
    ? pendingReferences.picks
    : undefined
  /** Records a conversation the page created, sent into or read, without opening it. */
  const listConversation = useCallback((conversation: RoomConversationRecord) => {
    locallyCommittedConversations.current.set(conversation.id, { conversation, at: performance.now() })
    // A send or draft that finishes after a switch belongs to the Room it was
    // made in: loadRoom restores it there, and it must not bind to this one.
    if (conversation.room_id !== searchRef.current.get('room')) return false
    setConversations(current => sortConversationsNewestFirst(current.some(item => item.id === conversation.id)
      ? current.map(item => item.id === conversation.id ? { ...item, ...conversation } : item)
      : [...current, conversation]))
    return true
  }, [])
  const upsertConversation = useCallback((conversation: RoomConversationRecord) => {
    if (!listConversation(conversation)) return
    // Bind the server-returned Conversation so subsequent sends continue the
    // selected thread rather than changing the URL on every refresh.
    //
    // Guarded outside the updater: `setSearchParams` navigates unconditionally,
    // so returning `current` unchanged would still re-render every consumer of
    // the location — on every poll tick, for as long as a conversation is open.
    if (searchRef.current.get('conversation') === conversation.id) return
    setSearch(current => {
      const next = new URLSearchParams(current)
      next.set('conversation', conversation.id)
      next.delete('new')
      return next
    }, { replace: true })
  }, [listConversation, setSearch])
  /**
   * The one place a new-conversation draft becomes a conversation: its own
   * setup answered with `conversation`, and `draft` — the draft that setup
   * was started in — is still the one shown. Its entry of the history is
   * rewritten in place and keeps the draft's identity, so what was handed to
   * the draft and what was written in it go with it. A setup that answers
   * after the person left that draft — back or forward in the history, to
   * another conversation or a new draft — only lists the conversation: it
   * never rewrites the address now shown, nor what is shown there.
   */
  const promoteDraft = useCallback((conversation: RoomConversationRecord, draft: string | null) => {
    if (draft === null || draft !== draftInstanceRef.current || searchRef.current.get('new') !== '1') {
      listConversation(conversation)
      return
    }
    if (!listConversation(conversation)) return
    setSearch(current => {
      const next = new URLSearchParams(current)
      next.set('conversation', conversation.id)
      next.delete('new')
      return next
    }, { replace: true, state: { ...entryStateRef.current, [ROOM_DRAFT_STATE]: draft } })
    setExecutionReady(false)
  }, [listConversation, setSearch])

  const projectName = projects.find(project => project.id === (detail?.room.project_id ?? projectFilter))?.name
  const titleOf = (target: Pick<Room, 'title'>) => roomTitle(target, projectName)
  const rosterLine = detail
    ? rosterCountsLabel({ people: detail.user_members.filter(member => member.status === 'active').length, agents: detail.agent_members.length }, t)
    : ''
  const visibility = detail
    ? roomVisibilityLabel({ isMainline: detail.room.is_mainline, otherMemberNames: detail.other_member_names }, t)
    : ''
  const projectBase = `/projects/${detail?.room.project_id ?? projectFilter ?? ''}/rooms`
  const roomListHref = (view?: 'members') =>
    `${projectBase}?${new URLSearchParams({ room: roomId ?? '', ...(view ? { view } : {}) }).toString()}`

  const approvalsCard = pendingApprovals.length > 0 && (
    <Card className="border-warning/40 bg-warning/5 p-4">
      <CardTitle className="text-sm">{t('collab_ui.room.approvals')}</CardTitle>
      <div className="mt-2 space-y-2">
        {pendingApprovals.map(item => (
          <div key={`${item.invitation_id}:${item.agent_id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2 text-sm">
            <div>
              <p>{t('collab_ui.room.approval_line', { agent: item.agent_name, room: item.room_title })}</p>
              <p className="text-xs text-muted-foreground">{t('collab_ui.room.approval_detail', { project: item.project_name, person: item.invitee_display_name || item.invitee_email || item.invitee_user_id })}</p>
              <p className="text-xs text-muted-foreground">{t(item.share_history ? 'collab_ui.room.approval_history_shared' : 'collab_ui.room.approval_history_kept')}</p>
            </div>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => void decidePendingApproval(item, 'approved')}>{t('collab_ui.room.approve')}</Button>
              <Button size="sm" variant="outline" onClick={() => void decidePendingApproval(item, 'rejected')}>{t('collab_ui.room.reject')}</Button>
            </div>
          </div>
        ))}
      </div>
    </Card>
  )

  // ── Rooms index ─────────────────────────────────────────────────────────
  if (!roomId) {
    return (
      <div className="mx-auto max-w-[1600px] space-y-5 p-4 md:p-6">
        {approvalsCard}
        {projectFilter ? (
          <RoomsIndex
            projectId={projectFilter}
            projectName={projectName}
            onRoomOpened={room => setSearch({ room: room.id })}
          />
        ) : (
          <p className="text-sm text-muted-foreground">{t('collab_ui.rooms.load_failed')}</p>
        )}
      </div>
    )
  }

  if (!detail) {
    if (roomLoadError) {
      return (
        <div className="mx-auto max-w-[1600px] space-y-3 p-4 md:p-6">
          <BackToRooms href={projectBase} label={t('collab_ui.room.back')} />
          <p className="text-sm text-destructive">{t('collab_ui.room.load_failed', { error: roomLoadError })}</p>
          <Button variant="outline" size="sm" onClick={() => void loadRoomReporting()}>{t('collab_ui.common.retry')}</Button>
        </div>
      )
    }
    return <div className="flex items-center gap-2 p-6 text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t('collab_ui.room.loading')}</div>
  }

  const roomHeader = (
    <header className="space-y-3 border-b border-border pb-4">
      <BackToRooms href={projectBase} label={t('collab_ui.room.back')} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold">
            <Users className="size-5 shrink-0" />
            <span className="min-w-0 break-words">{titleOf(detail.room)}</span>
            {detail.room.is_mainline
              ? <Badge variant="secondary">{t('collab_ui.rooms.default_badge')}</Badge>
              : <Badge variant="outline">{t('collab_ui.rooms.limited_badge')}</Badge>}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('collab_ui.rooms.visible_to', { who: visibility })}
            {' · '}{rosterLine}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void Promise.all([loadCatalog(), loadRoom()]).catch(error => toast.error(errMsg(error)))}>
          <RefreshCw className="size-3.5" />{t('collab_ui.room.refresh')}
        </Button>
      </div>
    </header>
  )

  // The list is incomplete, said beside it, with a retry of the list alone.
  const olderConversationsNotice = conversationList.state === 'failed' && (
    <div role="alert" className="flex flex-wrap items-center gap-2 px-2 py-1 text-xs">
      <span className="min-w-0 flex-1 text-destructive">{t('collab_ui.room.older_conversations_failed')}</span>
      <Button variant="outline" size="sm" className="max-md:min-h-[44px]" disabled={roomLoading} onClick={() => void loadRoomReporting()}>
        {t('collab_ui.common.retry')}
      </Button>
    </div>
  )

  // ── One Room: its conversations, or its members ─────────────────────────
  if (!inConversation) {
    // Only someone who can delete here sees the bin; the server refuses others too.
    const showTrash = trashView && detail.viewer_can_write
    return (
      <div className="mx-auto max-w-[1600px] space-y-4 p-4 md:p-6">
        {approvalsCard}
        {roomHeader}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs value={membersView ? 'members' : archivedView ? 'archived' : showTrash ? 'trash' : 'conversations'} onValueChange={value => setSearch({ room: detail.room.id, ...(value === 'conversations' ? {} : { view: value }) })}>
            <TabsList
              aria-label={t('collab_ui.room.tabs')}
              className={detail.viewer_can_write ? 'max-sm:grid max-sm:h-auto max-sm:grid-cols-2 max-sm:gap-1' : undefined}
            >
              <TabsTrigger value="conversations">{t('collab_ui.room.tab_conversations')}</TabsTrigger>
              <TabsTrigger value="archived">{t('collab_ui.room.tab_archived')}</TabsTrigger>
              {detail.viewer_can_write && <TabsTrigger value="trash">{t('collab_ui.room.tab_trash')}</TabsTrigger>}
              <TabsTrigger value="members">{t('collab_ui.room.tab_members')}</TabsTrigger>
            </TabsList>
          </Tabs>
          {!membersView && !archivedView && !showTrash && (
            <Button size="sm" onClick={() => startConversation()}><MessageSquarePlus className="size-4" />{t('collab_ui.room.new_conversation')}</Button>
          )}
        </div>
        {membersView ? (
          userId && (
            <RoomRosterPanel
              detail={detail}
              spaceMembers={spaceMembers}
              projectReaders={projectReaders}
              userId={userId}
              createdAgentId={createdAgentId}
              onCreatedAgentHandled={() => setSearch({ room: detail.room.id, view: 'members' }, { replace: true })}
              onChanged={async () => { await Promise.all([loadCatalog(), loadRoom()]) }}
            />
          )
        ) : showTrash ? (
          <RoomConversationTrash roomId={detail.room.id} onRestored={loadRoom} />
        ) : archivedView ? (
          archiveLoading ? <p className="text-sm text-muted-foreground">{t('collab_ui.common.loading')}</p>
          : archiveError ? <p role="alert" className="text-sm text-destructive">{archiveError}</p>
          : archivedConversations.length === 0 ? <p className="text-sm text-muted-foreground">{t('collab_ui.room.no_archived_conversations')}</p>
          : <ul className="space-y-2">
            {archivedConversations.filter(item => item.room_id === detail.room.id).map(conversation => (
              <li key={conversation.id}>
                <Card className="mb-0 flex items-center justify-between gap-2 px-3 py-1.5">
                  <span className="truncate text-sm">{conversation.title || t('collab_ui.room.untitled')}</span>
                  {detail.viewer_can_write && (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button size="icon" variant="ghost" aria-label={t('collab_ui.room.restore_conversation')} title={t('collab_ui.room.restore_conversation')} disabled={changingArchive !== null} onClick={() => void setConversationArchived(conversation, false)}>
                        <ArchiveRestore className="size-4" />
                      </Button>
                      {deleteConversationButton(conversation)}
                    </div>
                  )}
                </Card>
              </li>
            ))}
          </ul>
        ) : roomLoading && conversations.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t('collab_ui.common.loading')}</div>
        ) : conversations.length === 0 ? (
          <Card>
            <EmptyState
              title={t('collab_ui.room.empty_title')}
              description={t('collab_ui.room.empty_text')}
              action={<Button size="sm" onClick={() => startConversation()}><MessageSquarePlus className="size-4" />{t('collab_ui.room.new_conversation')}</Button>}
            />
          </Card>
        ) : (
          <>
          <nav aria-label={t('collab_ui.room.tab_conversations')} className="flex flex-col gap-3">
            {conversations.map(conversation => (
              <Card key={conversation.id} className="mb-0 flex items-center gap-1 py-0 pl-0 pr-2">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-3 text-left hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => openConversation(conversation.id)}
                >
                  <MessageSquare className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{conversation.title || t('collab_ui.room.untitled')}</p>
                    <p className="text-xs text-muted-foreground">{t(conversation.last_message_at ? 'collab_ui.room.last_message' : 'collab_ui.room.started', { when: formatDateTime(conversation.last_message_at ?? conversation.created_at) })}</p>
                  </div>
                  <ConversationStatus spaceId={detail.room.space_id} sessionId={conversation.id} />
                </button>
                {detail.viewer_can_write && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button size="icon" variant="ghost" aria-label={t('collab_ui.room.archive_conversation')} title={t('collab_ui.room.archive_conversation')} disabled={conversation.is_running || changingArchive !== null} onClick={() => void setConversationArchived(conversation, true)}>
                      <Archive className="size-4" />
                    </Button>
                    {deleteConversationButton(conversation)}
                  </div>
                )}
              </Card>
            ))}
          </nav>
          {olderConversationsNotice}
          </>
        )}
        <ConfirmDialog
          open={conversationToDelete?.room_id === detail.room.id}
          onOpenChange={open => { if (!open) setConversationToDelete(null) }}
          title={t('collab_ui.room.delete_conversation')}
          description={t('collab_ui.room.delete_conversation_confirm')}
          confirmLabel={t('collab_ui.room.delete_conversation')}
          onConfirm={() => { if (conversationToDelete) void deleteConversation(conversationToDelete) }}
        />
      </div>
    )
  }

  // ── One conversation ─────────────────────────────────────────────────────
  // The server computes the audience once, with the definition the Project's
  // conversation list uses; this only words it.
  const roomAudience = audienceLabel({ otherMemberNames: detail.other_member_names, agentCount: detail.agent_count }, t)
  // Who reads the open conversation — narrower than the Room when it was
  // frozen — said the same way in the mobile header and the desktop heading.
  const conversationAudience = currentConversation?.audience?.restricted
    ? conversationAudienceLabel({ isMainline: detail.room.is_mainline, roomOtherMemberNames: detail.other_member_names, audience: currentConversation.audience }, t)
    : detail.room.is_mainline ? visibility : roomAudience
  const conversationTitle = currentConversation?.title || t(missingConversation === 'unavailable' ? 'collab_ui.conversation.unavailable_title'
    : missingConversation === 'failed' ? 'collab_ui.conversation.target_not_loaded_title'
    : missingConversation ? 'collab_ui.common.loading' : 'collab_ui.conversation.new')
  const scopeLabel = t('collab_ui.conversation.in_room', { room: titleOf(detail.room) }) + ' · ' + conversationAudience
  const conversationDetails = !missingConversation && (
    <div className="space-y-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p className="text-sm font-medium text-foreground">{conversationTitle}</p>
      <p>{scopeLabel}</p>
      <p>{t('collab_ui.conversation.recipients_hint')}</p>
      {currentConversation?.status === 'active' && (
        <ObjectNoteReferences kind="conversation" id={currentConversation.id}
          path={`/projects/${encodeURIComponent(detail.room.project_id)}/rooms?room=${encodeURIComponent(detail.room.id)}&conversation=${encodeURIComponent(currentConversation.id)}`} />
      )}
    </div>
  )
  return (
    <div data-conversation-shortcut-context className="project-room-conversation flex min-w-0 flex-col gap-4 p-4 md:p-6 lg:h-full lg:min-h-0 lg:overflow-hidden">
      {mobile && <MobileConversationNavigation
        title={conversationTitle}
        room={titleOf(detail.room)} audience={visibility} conversationAudience={conversationAudience}
        conversations={conversations} selected={conversationId} spaceId={detail.room.space_id}
        onSelect={openConversation} onNew={() => startConversation()}
        onCarry={currentConversation ? () => startConversation([{ kind: 'thread', id: currentConversation.id }]) : undefined}
        carryLabel={t('collab_ui.conversation.carry')}
        action={currentConversation && <ConversationResults iconOnly className="min-h-11 min-w-11" spaceId={detail.room.space_id} sessionId={currentConversation.id} title={currentConversation.title || t('collab_ui.room.untitled')} />}
        back={<Button asChild size="sm" variant="ghost" className="min-h-11 min-w-11"><Link to={projectBase}><ArrowLeft className="size-5" /><span className="sr-only">{t('collab_ui.room.back')}</span></Link></Button>}
      >
        {conversationDetails}
        <Button asChild size="sm" variant="ghost"><Link to={roomListHref()}>{t('collab_ui.room.tab_conversations')}</Link></Button>
        <Button asChild size="sm" variant="ghost"><Link to={roomListHref('members')}><Users className="size-4" />{t('collab_ui.conversation.members_link')}</Link></Button>
        {olderConversationsNotice}
        <RoomProjectStatePanel overview={overview} />
      </MobileConversationNavigation>}
      {(overview?.attention.length ?? 0) > 0 && <div className="conversation-mobile-attention max-h-[20dvh] shrink-0 overflow-y-auto px-2 lg:hidden"><RoomProjectStatePanel overview={overview} /></div>}
      {approvalsCard && <div className="conversation-approvals">{approvalsCard}</div>}
      <section className={cn('grid min-w-0 grid-cols-1 items-start gap-4 lg:min-h-0 lg:flex-1 lg:grid-rows-[minmax(0,1fr)] lg:items-stretch lg:grid-cols-[220px_minmax(0,1fr)]',
        delegatedPane ? 'xl:grid-cols-[230px_minmax(0,1fr)]' : 'xl:grid-cols-[230px_minmax(0,1fr)_240px]')}>
        <aside aria-label={t('collab_ui.conversation.navigation')} className="conversation-desktop-navigation flex min-w-0 flex-col gap-3 lg:min-h-0 lg:overflow-hidden">
          <Card className="mb-0 shrink-0 space-y-3 p-3">
            <div className="space-y-1">
              <Link to={roomListHref()} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline">
                <ArrowLeft className="size-3.5" />{t('collab_ui.conversation.back', { room: titleOf(detail.room) })}
              </Link>
              <CardTitle>{titleOf(detail.room)}</CardTitle>
              <p className="text-xs text-muted-foreground">{visibility}</p>
              <p className="text-xs text-muted-foreground">{rosterLine}</p>
              <p className="truncate text-xs text-muted-foreground">{boundFolderName ?? t('collab_ui.conversation.no_folder')}</p>
              <Button asChild size="sm" variant="ghost" className="-ml-2">
                <Link to={roomListHref('members')}><Users className="size-3.5" />{t('collab_ui.conversation.members_link')}</Link>
              </Button>
            </div>
          </Card>

          <Card className="mb-0 flex min-h-0 flex-col p-2 lg:flex-1 lg:overflow-hidden">
            <div className="flex shrink-0 items-center justify-between gap-2 px-2 py-1">
              <CardTitle className="text-xs uppercase tracking-wide text-muted-foreground">{t('collab_ui.room.tab_conversations')}</CardTitle>
              <Button variant="ghost" size="sm" className="px-2" onClick={() => startConversation()} aria-label={t('collab_ui.room.new_conversation')}>
                <MessageSquarePlus className="size-3.5" />{t('collab_ui.conversation.new_short')}
              </Button>
            </div>
            <nav aria-label="Conversations" className="mt-1 min-h-0 max-h-[40dvh] space-y-1 overflow-y-auto overscroll-y-contain lg:max-h-none lg:flex-1">
              {conversations.map(conversation => (
                <button
                  type="button"
                  key={conversation.id}
                  className={`w-full rounded-md px-2.5 py-2 text-left text-sm leading-snug ${conversation.id === conversationId ? 'bg-primary/10 font-medium text-foreground' : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'}`}
                  onClick={() => openConversation(conversation.id)}
                >
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate">{conversation.title || t('collab_ui.room.untitled')}</span>
                    <ConversationStatus spaceId={detail.room.space_id} sessionId={conversation.id} />
                  </span>
                </button>
              ))}
            </nav>
            {!mobile && olderConversationsNotice}
          </Card>
          <aside aria-label={t('collab_ui.conversation.project_state')} className="hidden max-h-[20dvh] shrink-0 overflow-y-auto overscroll-y-contain lg:block xl:hidden">
            <RoomProjectStatePanel overview={overview} />
          </aside>
        </aside>

        <main aria-label="Conversation" className="conversation-main min-w-0 lg:min-h-0 lg:overflow-hidden">
          <Card className="conversation-card mb-0 flex h-[calc(100dvh-12rem)] min-h-[280px] flex-col overflow-hidden p-0 lg:h-full lg:min-h-0">
            {missingConversation === 'loading' ? (
              <div role="status" className="m-auto flex items-center gap-2 p-4 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />{t('collab_ui.conversation.target_loading')}
              </div>
            ) : missingConversation === 'failed' ? (
              // Not read this time, which says nothing about access: no editor
              // until its own read succeeds, and a retry of that read.
              <div role="alert" className="m-auto max-w-sm space-y-3 p-4 text-center text-sm">
                <p>{t('collab_ui.conversation.target_not_loaded')}</p>
                <Button size="sm" variant="outline" className="max-md:min-h-[44px]" onClick={() => setUnlistedAttempt(attempt => attempt + 1)}>
                  {t('collab_ui.common.retry')}
                </Button>
              </div>
            ) : missingConversation === 'unavailable' ? (
              // A conversation the address names but this person cannot see
              // here — archived, deleted, refused or never theirs. Never a new
              // draft in its place: what they write would go somewhere they
              // did not choose. They go back and choose again.
              <div role="alert" className="m-auto max-w-sm space-y-3 p-4 text-center text-sm">
                <p>{t('collab_ui.conversation.unavailable')}</p>
                <Button asChild size="sm" variant="outline"><Link to={roomListHref()}>{t('collab_ui.conversation.unavailable_back')}</Link></Button>
              </div>
            ) : !currentConversation && conversations.length > 0 && !startingNew ? (
              <div className="m-auto text-sm text-muted-foreground">{t('collab_ui.conversation.choose')}</div>
            ) : (
              <>
                {!mobile && <div className="conversation-desktop-heading flex shrink-0 items-center gap-1 border-b border-border px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <CardTitle title={conversationTitle} className="truncate text-sm normal-case tracking-normal text-foreground">{conversationTitle}</CardTitle>
                    <p className="truncate text-xs text-muted-foreground" title={scopeLabel}>{scopeLabel}</p>
                  </div>
                  {currentConversation && <>
                    <ConversationResults iconOnly spaceId={detail.room.space_id} sessionId={currentConversation.id} title={currentConversation.title || t('collab_ui.room.untitled')} />
                    <Button size="sm" variant="ghost" aria-label={t('collab_ui.conversation.carry')} title={t('collab_ui.conversation.carry')}
                      onClick={() => startConversation([{ kind: 'thread', id: currentConversation.id }])}>
                      <MessageSquarePlus className="size-4" />
                    </Button>
                  </>}
                  <Popover key={currentConversation?.id}>
                    <PopoverTrigger asChild>
                      <Button size="sm" variant="ghost" aria-label={t('collab_ui.conversation.details')} title={t('collab_ui.conversation.details')}>
                        <Info className="size-4" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" aria-label={t('collab_ui.conversation.details')}>{conversationDetails}</PopoverContent>
                  </Popover>
                </div>}
                {/* The conversation itself is the shared module the Project
                    chat panel also renders; this page adds only what is the
                    page's — run settings and per-agent backends. Where a
                    message goes is shown and chosen in the composer. */}
                <ConversationSurface
                  openingHistory={opening?.take}
                  // Each draft is its own: another draft, or a conversation
                  // this draft did not become, starts with nothing written,
                  // chosen or set up in it.
                  draftId={draftInstance ?? undefined}
                  spaceId={detail?.room.space_id}
                  roomId={detail.room.id}
                  // Null while the user is choosing the execution context
                  // for a new Conversation. The explicit setup action binds
                  // the draft before the first message is allowed to run.
                  conversationId={currentConversation?.id ?? null}
                  executionReady={executionReady}
                  participantAgentIds={executionSummary?.state==='initialized'?(executionSummary.runtimes?.length?executionSummary.runtimes:(executionSummary.runtime?[executionSummary.runtime]:[])).map(pin=>pin.agent_id):executionSummary?.participant_agent_ids}
                  inputFileSources={conversationInputSourcesFromExecutionSummary(executionSummary)}
                  executionPreflight={(
                    <ConversationExecutionPreflight
                      projectId={detail.room.project_id}
                      roomId={detail.room.id}
                      sessionId={currentConversation?.id ?? null}
                      detail={detail}
                      // `draftInstance` is this render's: the draft the setup
                      // was started in.
                      onConversationCreated={conversation => promoteDraft(conversation, draftInstance)}
                      onNewConversation={() => startConversation()}
                      onReadyChange={setExecutionReady}
                      onSummaryChange={setExecutionSummary}
                    />
                  )}
                  detail={detail}
                  variant="full"
                  agents={agents}
                  humans={spaceMembers}
                  isOwner={detail.user_members.some(member => member.user_id === userId && member.role === 'owner')}
                  references={referencesForThisThread}
                  onReferencesRejected={() => setPendingReferences(null)}
                  onConversationUpdated={upsertConversation}
                  onReadError={roomUnreadable}
                  // A delegated Agent's process takes the Project state column's room while it is open.
                  onDelegatedPaneChange={setDelegatedPane}
                  siblingConversations={conversations}
                  recipientAgentId={recipient && recipient.roomId === detail.room.id
                    && atRecipientTarget(recipient, roomId, currentConversation?.id ?? null, draftInstance)
                    ? recipient.agentId : undefined}
                  recipientChoice={recipient?.choice}
                  onClearRecipient={() => setRecipient(null)}
                  // The same handoff import continuation uses: the picks
                  // remain in the Room-keyed draft until the user sends or
                  // discards them. Abandoning an unstarted draft leaves no
                  // message or execution run behind.
                  onUseInNewThread={startConversation}
                  onSent={() => {
                    // Consumed. Do not leave the pick on the draft. Pressing "New" puts
                    // `currentConversation` back to null and the same reference
                    // silently attaches to a second thread nobody picked it for.
                    if (referencesForThisThread) setPendingReferences(null)
                  }}
                  onBeforeContinue={async () => {
                    if (layout && detail.room.project_id === layoutProjectId) return layout.refreshOverview()
                    const load = roomRequestSequence.current, session = sessionEpoch()
                    const refreshed = await projectsApi.getOverview(detail.room.project_id).catch(() => null)
                    // Another Room, or this one read anew, has its own overview by now.
                    if (refreshed && load === roomRequestSequence.current && session === sessionEpoch()) setOverview(refreshed)
                  }}
                />
              </>
            )}
          </Card>
        </main>

        <aside aria-label={t('collab_ui.conversation.project_state')} className={cn('conversation-desktop-state lg:hidden xl:col-start-auto xl:min-h-0 xl:overflow-y-auto xl:overscroll-y-contain', !delegatedPane && 'xl:block')}>
          <RoomProjectStatePanel overview={overview} />
        </aside>
      </section>
    </div>
  )
}

/**
 * Whether the page's conversation list is whole: still to come (`loading`),
 * its older pages not read this time (`failed`), or every conversation the
 * viewer may see as of when it was asked for (`complete`).
 */
type ConversationListFact = { state: 'loading' | 'failed' } | { state: 'complete'; requestedAt: number }
const LIST_LOADING: ConversationListFact = { state: 'loading' }
const LIST_FAILED: ConversationListFact = { state: 'failed' }

/** Whether `whole`, the newest whole list applied, is of `roomId` and was asked for after `at`. */
function answeredSince(whole: { roomId: string; at: number } | null, roomId: string, at: number) {
  return whole?.roomId === roomId && whole.at > at
}

/** The entry's history state naming the new-conversation draft it holds (see `draftInstance`). */
const ROOM_DRAFT_STATE = 'roomDraft'

function BackToRooms({ href, label }: { href: string; label: string }) {
  return (
    <Link to={href} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline">
      <ArrowLeft className="size-3.5" />{label}
    </Link>
  )
}

/**
 * Ambient "what's going on in this Project right now" beside the Room
 * conversation: whether the Project has a goal, and what needs attention —
 * the same list Pulse and the shell show, so it cannot disagree with them.
 * Every row deep-links into the Area that owns it; this panel is awareness,
 * not a second command surface.
 */
function RoomProjectStatePanel({ overview }: { overview: ProjectOverview | null }) {
  const { t } = useAppTranslation()
  if (!overview) {
    return <Card className="p-3 text-xs text-muted-foreground">{t('collab_ui.conversation.project_state_unavailable')}</Card>
  }
  const attention = overview.attention
  const initialized = overview.definition_status?.status === 'initialized'
    || (!overview.definition_status && Boolean(overview.brief?.goal))

  return (
    <Card className="max-h-[620px] space-y-4 overflow-auto p-3">
      <div>
        <CardTitle className="text-xs uppercase tracking-wide text-muted-foreground">{t('collab_ui.conversation.project_state')}</CardTitle>
        <p className="mt-1 text-sm font-medium">
          {initialized ? t('collab_ui.conversation.initialized') : t('collab_ui.conversation.needs_goal')}
        </p>
      </div>
      {attention.length > 0 && (
        <div>
          <CardTitle className="text-xs uppercase tracking-wide text-muted-foreground">{t('collab_ui.nav.needs_attention')}</CardTitle>
          <ul className="mt-1 space-y-1">
            {attention.map(item => (
              <li key={item.id}>
                <Link to={item.href} className="text-sm hover:underline">{item.title}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {attention.length === 0 && (
        <p className="text-xs text-muted-foreground">{t('collab_ui.conversation.nothing_pending')}</p>
      )}
    </Card>
  )
}

function sortConversationsNewestFirst(conversations: RoomConversationRecord[]): RoomConversationRecord[] {
  return sortRoomConversations(conversations)
}
